import { promises as fs } from 'node:fs'
import path from 'node:path'

import { fromBuffer, type Entry, type ZipFile } from 'yauzl'

import { assertSegment, checkedDirectory, inspectPath, sha, verifyLayout } from './incremental-files'
import { parseJavaClass } from './java-archive-analysis'
import { discoverLocalMods } from './mod-resolver'

const maximumJar = 128 * 1024 * 1024
const manifestName = 'META-INF/MANIFEST.MF'
export const zombiePremain = 'me.zed_0xff.zombie_buddy.Agent'
export const classPattern = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/

// Only a bounded, independent snapshot is ever checked or imported. Reject
// redirected paths, hard links and files that changed during the read.
export async function snapshotFile(file: string, max = maximumJar) {
  if (!path.isAbsolute(file)) throw new Error('文件路径必须为绝对路径。')
  assertSegment(path.basename(file))
  await checkedDirectory(path.dirname(file))
  const stat = await inspectPath(file)
  if (!stat?.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(max)) {
    throw new Error('文件缺失、并非独立普通文件或超过读取限制。')
  }
  const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join('-')
  const handle = await fs.open(file, 'r')
  try {
    const bytes = Buffer.alloc(Number(stat.size))
    let read = 0
    while (read < bytes.length) {
      const n = (await handle.read(bytes, read, bytes.length - read, read)).bytesRead
      if (!n) throw new Error('文件读取不完整。')
      read += n
    }
    for (const s of [await handle.stat({ bigint: true }), await inspectPath(file)]) {
      if (!s || s.nlink !== 1n || [s.dev, s.ino, s.size, s.mtimeNs, s.birthtimeNs].join('-') !== identity) {
        throw new Error('文件已变化，请重新检查。')
      }
    }
    return { bytes, identity, digest: sha(bytes) }
  } finally { await handle.close() }
}

async function entriesOf(bytes: Buffer) {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
      (error, file) => error || !file ? reject(error ?? new Error('无法打开 JAR。')) : resolve(file))
  })
  const entries = new Map<string, Entry>()
  const manifestEntries: Entry[] = []
  let total = 0
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject)
      zip.on('end', resolve)
      zip.on('entry', (entry: Entry) => {
        const name = entry.fileName
        total += entry.uncompressedSize
        if (entries.size >= 75000 || total > 1024 ** 3 || entry.isEncrypted() || name.length > 1024 ||
          name.includes('\0') || entries.has(name)) {
          reject(new Error('JAR 含重复、加密或超限条目。'))
          return
        }
        if (name.toUpperCase() === manifestName) manifestEntries.push(entry)
        entries.set(name, entry)
        zip.readEntry()
      })
      zip.readEntry()
    })
    if (manifestEntries.length !== 1) throw new Error('JAR 缺少唯一的 MANIFEST.MF。')
    return { zip, entries, manifest: manifestEntries[0] }
  } catch (error) {
    zip.close()
    throw error
  }
}

async function readEntry(zip: ZipFile, entry: Entry, max: number) {
  if (entry.uncompressedSize < 1 || entry.uncompressedSize > max) throw new Error('JAR 元数据或入口类体积异常。')
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
    zip.openReadStream(entry, (e, s) => e || !s ? reject(e ?? new Error('无法读取 JAR 条目。')) : resolve(s)))
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.length
    if (total > max) throw new Error('JAR 条目解压后超过限制。')
    chunks.push(Buffer.from(chunk))
  }
  if (total !== entry.uncompressedSize) throw new Error('JAR 条目长度不符。')
  return Buffer.concat(chunks)
}

function mainAttributes(raw: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw).replace(/\r\n?/g, '\n')
  const attributes = new Map<string, string>()
  for (const line of text.split('\n\n', 1)[0].replace(/\n /g, '').split('\n')) {
    if (!line) continue
    const match = /^([a-zA-Z0-9_-]+): ([^\0\r\n]*)$/.exec(line)
    if (!match || attributes.has(match[1].toLowerCase())) throw new Error('JAR 主清单存在歧义。')
    attributes.set(match[1].toLowerCase(), match[2].trim())
  }
  if (attributes.get('class-path') || attributes.get('boot-class-path')) {
    throw new Error('此插件需要额外的类路径，仅支持自包含 Java Agent。')
  }
  const premain = attributes.get('premain-class')
  if (!premain || premain.length > 256 || !classPattern.test(premain)) throw new Error('缺少有效的 Premain-Class，不能作为启动插件。')
  return premain
}

// Metadata evidence only. We never instantiate a class, start a JVM, unpack
// the archive on disk, or rely on the supplied file name for its entry point.
export async function readPremain(data: Buffer) {
  const { zip, entries, manifest } = await entriesOf(data)
  try {
    // Signed JARs include a separate digest section for every class. The
    // official ZombieBuddy 2.3.4 manifest is 1,140,461 bytes before compression.
    const premain = mainAttributes(await readEntry(zip, manifest, 4 * 1024 * 1024))
    const cls = premain.replaceAll('.', '/')
    const entry = entries.get(cls + '.class')
    if (!entry) throw new Error('找不到声明的 Java Agent 入口类。')
    for (const name of entries.keys()) {
      if (name.startsWith('META-INF/versions/') && name.endsWith('/' + cls + '.class')) {
        throw new Error('该插件含多个运行时入口版本，无法静态确认。')
      }
    }
    const parsed = parseJavaClass(await readEntry(zip, entry, 8 * 1024 * 1024))
    if (parsed.name !== cls || !parsed.utf8Values.includes('premain') ||
        !parsed.utf8Values.some(v => ['(Ljava/lang/String;)V', '(Ljava/lang/String;Ljava/lang/instrument/Instrumentation;)V'].includes(v))) {
      throw new Error('入口类或 premain 方法声明不符合 Java Agent 格式。')
    }
    return { premain, classMajor: parsed.majorVersion }
  } finally { zip.close() }
}

export async function discoverZombieBuddy(mods: string, version: string) {
  if (!await checkedDirectory(mods, true)) throw new Error('此冻结版没有本地 MOD 缓存。')
  await verifyLayout(mods)
  const all = await discoverLocalMods(mods, version)
  const matches = all.filter(m => m.record.modId?.toLowerCase() === 'zombiebuddy' && !m.record.sourceIssue)
  if (matches.length !== 1) throw new Error('未找到适用且唯一的 ZombieBuddy，请先在 MOD 中心核对来源与版本层。')
  const mod = matches[0]
  if (mod.record.sourceUncertainty) throw new Error(mod.record.sourceUncertainty)
  const paths = new Set<string>()
  for (const root of new Set([mod.record.rootPath, ...mod.layers])) {
    const file = path.join(root, 'libs', 'ZombieBuddy.jar')
    if (await inspectPath(file)) paths.add(file)
  }
  if (paths.size !== 1) throw new Error('当前 ZombieBuddy 缺少唯一的 libs/ZombieBuddy.jar，请核对本机 MOD 包。')
  return [...paths][0]
}
