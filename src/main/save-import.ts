import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { openPromise, type Entry } from 'yauzl'
import { directory, fileInfo, identity, same, stamp } from './dedup-files'
import { meter, portablePath, type Progress } from './personal-backup-files'
import { dictionaryReader, isDictionaryDump } from './save-dictionary'
import type { Inventory } from './save-center'

const limit = 64 * 1024 ** 3
const blocked = /\.(?:exe|dll|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|mjs|cjs|wsf|hta|msi|msp|scr|pif|reg|sh|so|dylib|jar|class|lnk|url|sys|node|asar|zip|7z|rar|tar|gz|iso|appx|py|wasm|lua|luac|chm|scf|cpl|html?|svg)$/i
const canonical = (name: string) => name.normalize('NFC').toUpperCase()
const changed = () => new Error('导入期间 ZIP 或临时目录发生变化，请重新预览。')

function worldSegment(part: string) {
  if (!part || part.length > 255 || /[\x00-\x1f<>:"/\\|?*\u202a-\u202e\u2066-\u2069\ufffd]|[. ]$/.test(part) ||
      /^(?:desktop\.ini|(?:con|nul|prn|aux|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\..*)?)$/i.test(part)) {
    throw new Error('世界 ZIP 文件名无效或使用系统保留名称：' + JSON.stringify(part.slice(0, 255)))
  }
}

export async function zipSource(file: string) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || /^\\\\/.test(file) || !/\.zip$/i.test(file)) {
    throw new Error('请选择本地磁盘上的单世界 ZIP。')
  }
  worldSegment(path.basename(file))
  await directory(path.dirname(file))
  const info = await fileInfo(file)
  if (info.links !== 1 || !info.bytes || info.bytes > limit || !same(file, await fs.realpath(file))) {
    throw new Error('ZIP 为空、超过 64 GiB 或存在链接。')
  }
  return { ...info, ctime: (await fs.lstat(file, { bigint: true })).ctimeNs.toString() }
}

function validatePath(name: string, folder: boolean) {
  const parts = name.split('/')
  if (parts[0] !== 'Saves' || (!folder && parts.length < 4) || parts.length > 36 || name.length > 768) {
    throw new Error('仅支持 Saves/模式/世界名/ 下的单世界 ZIP，最多 36 层、768 个字符。')
  }
  const dump = !folder && parts.length === 4 && isDictionaryDump(parts[3])
  for (const [index, part] of parts.entries()) {
    worldSegment(part)
    if (blocked.test(part) && !(dump && index === 3)) {
      throw new Error('世界 ZIP 含有不安全的脚本、可执行内容或嵌套压缩包：' + name)
    }
  }
  return { name, parts, folder, dump }
}

function worldEntry(entry: Entry) {
  const folder = entry.fileName.endsWith('/')
  const kind = (entry.externalFileAttributes >>> 16) & 0xf000
  if ((kind && kind !== (folder ? 0x4000 : 0x8000)) || (entry.externalFileAttributes & 0x400) ||
      (!folder && (entry.externalFileAttributes & 0x10)) || (folder && entry.uncompressedSize)) {
    throw new Error('ZIP 含有链接、重解析点或非普通文件。')
  }
  if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) throw new Error('不支持加密或特殊压缩格式。')
  return validatePath(folder ? entry.fileName.slice(0, -1) : entry.fileName, folder)
}

const hasWorld = (files: Inventory['files']) =>
  files.some(row => /^(players\.db|map_ver\.bin|map_p\.bin)$/i.test(row.name) && row.bytes)
const hasDictionary = (files: Inventory['files']) =>
  files.some(row => row.name === 'WorldDictionary.bin' && row.bytes)

export type ExportChoice = (detail: string, compatible: boolean) => Promise<'full' | 'portable' | null>

// Check the same relative names on export. An archive can always be retained
// in full, but we never silently remove arbitrary unrecognised content.
export async function planZip(world: { mode: string; name: string; folder: string }, tree: Inventory) {
  const warnings = new Set<string>()
  const prefix = 'Saves/' + world.mode + '/' + world.name + '/'
  const dumps = tree.files.filter(file => isDictionaryDump(file.name))
  let length = 0
  const check = (name: string, folder: boolean) => {
    const full = prefix + portablePath(name)
    length += full.length
    try { validatePath(full, folder) }
    catch (error) {
      if (warnings.size < 5) warnings.add((error as Error).message)
    }
  }
  for (const item of tree.directories) check(item, true)
  for (const item of tree.files) check(item.name, false)
  if (/^multiplayer/i.test(world.mode)) warnings.add('仅支持导入单人世界。')
  if (!hasWorld(tree.files)) warnings.add('未找到可识别的单人世界数据。')
  if (tree.files.length + tree.directories.length > 500_000 || tree.bytes > limit || length > 64 * 1024 ** 2) {
    warnings.add('超过单世界 ZIP 的数量或容量限制。')
  }
  if (dumps.length && !hasDictionary(tree.files)) warnings.add('缺少 WorldDictionary.bin。')
  for (const item of dumps) {
    const file = path.join(world.folder, item.name)
    try {
      const reader = dictionaryReader(item.name, item.bytes)
      const before = await fileInfo(file)
      if (before.bytes !== item.bytes || before.links !== 1) throw changed()
      const handle = await fs.open(file, 'r')
      try {
        if (identity(await handle.stat({ bigint: true })) !== before.id) throw changed()
        const hash = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false, end: item.bytes - 1 })) {
          reader.write(chunk)
          hash.update(chunk)
        }
        reader.finish()
        if (hash.digest('hex') !== item.sha256) throw changed()
      } finally { await handle.close() }
    } catch { warnings.add(item.name + ' 未通过 B42 字典辅助文件格式核验。') }
  }
  if (warnings.size) return { compatible: false, detail: '此 ZIP 仅供完整留存，无法通过当前导入检查。请勿自行运行包中脚本。\n' + [...warnings].join('\n') }
  if (!dumps.length) return { compatible: true, detail: '' }
  return { compatible: true, detail: '检测到 B42 字典辅助文件：' + dumps.map(item => item.name).join('、') +
    '。\n完整留存保留所有文件，回导时须确认跳过这些文件。回导副本在导出时即排除它们，不含旧字典日志。两种方式均保留 WorldDictionary.bin，不改动原存档。' }
}

// Read every member on preview, without extracting anything. Confirmation runs
// the same checks, streams to a fresh private tree and compares its inventory.
export async function inspectWorldZip(file: string, manager: string, progress?: Progress, stage?: string) {
  const source = await zipSource(file)
  const report = meter(progress, stage ? '解压并核对世界 ZIP' : '核对世界 ZIP', source.bytes)
  const space = await fs.statfs(manager)
  const max = space.bavail * space.bsize - 16 * 1024 ** 2
  const stageId = stage && identity(await fs.lstat(stage, { bigint: true }))
  const zip = await openPromise(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount > 500_000) throw new Error('ZIP 条目超过 50 万个。')
    const seen = new Set<string>()
    const dirs = new Map<string, string>()
    const files: Inventory['files'] = []
    const skipped: Inventory['files'] = []
    let mode = '', name = '', bytes = 0, read = 0, names = 0
    report(0)
    for await (const entry of zip.eachEntry()) {
      const parsed = worldEntry(entry)
      const { parts, folder } = parsed
      if (parts[1]) mode ||= parts[1]
      if (parts[2]) name ||= parts[2]
      if ((parts[1] && parts[1] !== mode) || (parts[2] && parts[2] !== name) || /^multiplayer/i.test(mode)) {
        throw new Error('只可导入一个单人世界，不能混用模式或世界。')
      }
      names += parsed.name.length
      const alias = canonical(parsed.name)
      if (seen.has(alias) || (!folder && dirs.has(alias))) throw new Error('ZIP 中存在重名条目。')
      if (names > 64 * 1024 ** 2) throw new Error('ZIP 条目路径总量过大。')
      const relative = parts.slice(3).join(path.sep)
      if (!folder) {
        bytes += entry.uncompressedSize
        if (!Number.isSafeInteger(bytes) || bytes > limit || (bytes > 256 * 1024 ** 2 && bytes > source.bytes * 300)) {
          throw new Error('ZIP 展开后超过 64 GiB 或压缩率异常。')
        }
      }
      seen.add(alias)
      for (let i = 4; i <= parts.length - (folder ? 0 : 1); i++) {
        const dir = parts.slice(0, i).join('/')
        const key = canonical(dir)
        const dirName = parts.slice(3, i).join(path.sep)
        if (dirs.has(key)) {
          if (dirs.get(key) !== dirName) throw new Error('ZIP 目录大小写或 Unicode 编码不一致。')
          continue
        }
        if (seen.has(key) && key !== alias) throw new Error('ZIP 文件与目录重名。')
        if (dirs.size >= 500_000) throw new Error('ZIP 目录数量过多。')
        dirs.set(key, dirName)
        if (stage) {
          const dirPath = path.join(stage, dirName)
          await directory(path.dirname(dirPath))
          await fs.mkdir(dirPath)
        }
      }
      if (bytes + (files.length + dirs.size + 1) * space.bsize > max) throw new Error('解压单世界 ZIP 的可用空间不足。')
      if (folder) continue
      const hash = createHash('sha256')
      let crc = 0, size = 0
      const dump = parsed.dump && dictionaryReader(relative, entry.uncompressedSize)
      const target = stage && !dump && path.join(stage, relative)
      if (target) {
        await directory(path.dirname(target))
        if (identity(await fs.lstat(stage!, { bigint: true })) !== stageId) throw changed()
      }
      const handle = target ? await fs.open(target, 'wx', 0o600) : undefined
      try {
        for await (const chunk of await zip.openReadStreamPromise(entry)) {
          size += chunk.length
          if (size > entry.uncompressedSize) throw new Error('ZIP 数据超出声明长度。')
          crc = crc32(chunk, crc)
          hash.update(chunk)
          if (dump) dump.write(chunk)
          if (handle) await handle.writeFile(chunk)
        }
        if (size !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('ZIP 数据校验失败。')
      } finally { await handle?.close() }
      if (dump) dump.finish()
      const records = dump ? skipped : files
      records.push({ name: relative, bytes: size, sha256: hash.digest('hex') })
      read += entry.compressedSize
      if (read > source.bytes) throw new Error('ZIP 压缩数据范围异常。')
      report(entry.compressedSize)
    }
    report(source.bytes - read)
    if (seen.size !== zip.entryCount || !hasWorld(files)) {
      throw new Error('ZIP 未包含可识别的单人世界数据。')
    }
    if (skipped.length && !hasDictionary(files)) throw new Error('ZIP 有字典辅助文件，但缺少 WorldDictionary.bin，已停止导入。')
    if (stamp(await zipSource(file)) !== stamp(source) || (stage && identity(await fs.lstat(stage, { bigint: true })) !== stageId)) {
      throw changed()
    }
    files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    const directories = [...dirs.values()].sort()
    const digest = createHash('sha256').update(JSON.stringify({ directories, files })).digest('hex')
    return { mode, name, bytes: bytes - skipped.reduce((n, row) => n + row.bytes, 0), files: files.length, digest, source, skipped }
  } finally { zip.close() }
}
