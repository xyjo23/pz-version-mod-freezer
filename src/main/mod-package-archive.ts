import { createReadStream, promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { openPromise, type Entry } from 'yauzl'
import { assertSegment, checkedDirectory, inspectPath } from './incremental-files'

const maxEntries = 25_000
const maxTotal = 1024 ** 3
const prohibited = /\.(?:exe|dll|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|mjs|cjs|wsf|hta|msi|msp|scr|pif|reg|sh|so|dylib|jar|class|lnk|url|sys|node|asar|zip|7z|rar|tar|gz|iso|appx|py|wasm|luac|chm|scf)$/i
const canonical = (name: string) => name.normalize('NFC').toUpperCase()

// Validate the entire central directory before creating any payload file.
// Assign fresh local root names instead of trusting Workshop-looking prefixes.
function validate(entry: Entry, seen: Set<string>, folders: Map<string, string>) {
  if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) throw new Error('不支持加密或特殊压缩格式。')
  const kind = (entry.externalFileAttributes >>> 16) & 0xf000
  const directory = entry.fileName.endsWith('/')
  if ((kind && kind !== (directory ? 0x4000 : 0x8000)) || (entry.externalFileAttributes & 0x400)) {
    throw new Error('压缩包包含链接、重解析点或特殊文件。')
  }
  const file = directory ? entry.fileName.slice(0, -1) : entry.fileName
  const parts = file.split('/')
  if (parts.length > 32 || file.length > 620) throw new Error('压缩包目录过深或文件名过长。')
  for (const part of parts) {
    assertSegment(part)
    if (part.length > 200 || /[\u202a-\u202e\u2066-\u2069]/.test(part) || prohibited.test(part)) {
      throw new Error('压缩包含可执行内容、嵌套包或不支持的文件名，请改用普通 MOD ZIP。')
    }
  }
  const key = canonical(file)
  if (seen.has(key) || (!directory && folders.has(key))) throw new Error('压缩包中存在重名文件。')
  for (let i = 1; i <= parts.length - (directory ? 0 : 1); i++) {
    const dir = parts.slice(0, i).join('/')
    const alias = canonical(dir)
    if ((seen.has(alias) || folders.has(alias)) && folders.get(alias) !== dir) throw new Error('文件与目录重名或大小写不一致。')
    folders.set(alias, dir)
  }
  seen.add(key)
  if (directory) {
    if (entry.uncompressedSize) throw new Error('压缩包目录含有异常数据。')
    return
  }
  if (entry.uncompressedSize > 256 * 1024 ** 2 || (entry.uncompressedSize > 4 * 1024 ** 2 && entry.uncompressedSize > entry.compressedSize * 300)) {
    throw new Error('压缩包单文件过大或压缩率异常。')
  }
  if (/^mod\.info$/i.test(parts.at(-1)!) && entry.uncompressedSize > 1024 ** 2) throw new Error('mod.info 过大。')
}

async function zipDigest(file: string) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('hex').toUpperCase()
}

export async function withPackage<T>(base: string, archive: string, expected: string, work: (directory: string, luaFiles: number) => Promise<T>,
  scope: 'full' | 'metadata' = 'full'): Promise<T> {
  base = path.resolve(base)
  await checkedDirectory(base)
  await checkedDirectory(path.dirname(archive))
  const info = await inspectPath(archive)
  if (!info?.isFile() || info.nlink !== 1n || info.size > 512n * 1024n ** 2n || await zipDigest(archive) !== expected) {
    throw new Error('下载包不存在、超出大小限制或已被替换。')
  }
  const zip = await openPromise(archive, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true })
  let staging: string | undefined
  try {
    const seen = new Set<string>()
    const folders = new Map<string, string>()
    const roots = new Set<string>()
    const files: Entry[] = []
    let bytes = 0
    let luaFiles = 0
    if (zip.entryCount > maxEntries) throw new Error('压缩包包含过多文件。')
    for await (const entry of zip.eachEntry()) {
      validate(entry, seen, folders)
      if (entry.fileName.endsWith('/')) continue
      bytes += entry.uncompressedSize
      if (bytes > maxTotal || !Number.isSafeInteger(bytes)) throw new Error('解压后的文件总量超过 1 GiB。')
      files.push(entry)
      const parts = entry.fileName.split('/')
      if (parts.pop()!.toLowerCase() !== 'mod.info') continue
      if (/^(?:common|\d{2}(?:\.\d+){0,2})$/i.test(parts.at(-1) ?? '')) parts.pop()
      roots.add(parts.length ? parts.join('/') + '/' : '')
    }
    if (!roots.size || roots.size > 100) throw new Error('未找到 mod.info，或 MOD 数量超过限制。')
    const ordered = [...roots].sort()
    if (ordered.some((r, i) => ordered[i + 1]?.startsWith(r))) throw new Error('压缩包中有嵌套的 MOD 根目录。')
    const space = await fs.statfs(base)
    const needed = scope === 'full' ? bytes : files.reduce((sum, file) =>
      /(?:^|\/)mod\.info$/i.test(file.fileName) ? sum + file.uncompressedSize : sum, 0)
    if (scope === 'metadata' && needed > 16 * 1024 ** 2) throw new Error('包内元数据超出预览范围。')
    if (space.bavail * space.bsize < needed + files.length * space.bsize) throw new Error('解压空间不足。')
    staging = await fs.mkdtemp(path.join(base, 'inspect-'))
    for (const entry of files) {
      const rootIndex = ordered.findIndex(r => entry.fileName.startsWith(r))
      if (rootIndex < 0) continue // Repository readme and license outside a MOD tree.
      if (/\.lua$/i.test(entry.fileName)) luaFiles++
      const relative = entry.fileName.slice(ordered[rootIndex].length)
      const output = path.join(staging, 'mod-' + rootIndex, relative)
      if (!output.startsWith(staging + path.sep)) throw new Error('压缩包路径越界。')
      if (scope === 'metadata' && !/(?:^|\/)mod\.info$/i.test(relative)) {
        // Keep version layers visible to the resolver even if their own
        // mod.info is missing. Never extract code while finding candidates.
        const layer = /^(common|\d{2}(?:\.\d+){0,2})\//i.exec(relative)
        if (layer) {
          const folder = path.join(staging, 'mod-' + rootIndex, layer[1])
          await checkedDirectory(folder, true)
          await fs.mkdir(folder, { recursive: true })
        }
        continue
      }
      await checkedDirectory(path.dirname(output), true)
      await fs.mkdir(path.dirname(output), { recursive: true })
      const stream = await zip.openReadStreamPromise(entry)
      const handle = await fs.open(output, 'wx')
      try {
        let length = 0
        let crc = 0
        for await (const chunk of stream) {
          length += chunk.length
          if (length > entry.uncompressedSize) throw new Error('文件超出声明长度。')
          crc = crc32(chunk, crc)
          await handle.writeFile(chunk)
        }
        if (length !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('压缩包数据校验失败。')
      } finally { stream.destroy(); await handle.close() }
    }
    if ((await inspectPath(archive))?.ino !== info.ino || await zipDigest(archive) !== expected) throw new Error('解压期间文件发生变化。')
    return await work(staging, luaFiles)
  } finally {
    zip.close()
    if (staging && path.dirname(staging) === base && path.basename(staging).startsWith('inspect-')) {
      await checkedDirectory(staging)
      await fs.rm(staging, { recursive: true, force: true })
    }
  }
}
