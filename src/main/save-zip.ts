import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { Readable, type PassThrough } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { openPromise } from 'yauzl'
import { ZipFile } from 'yazl'
import { batches, fileInfo, identity, same, stamp, type FileInfo } from './dedup-files'
import { meter, portablePath, type Progress } from './personal-backup-files'
import type { Inventory } from './save-center'

type World = { mode: string; name: string; folder: string }
type RecordFile = Inventory['files'][number]
const changed = () => new Error('导出期间源存档或目标位置发生变化，请检查后重试。')
const damaged = () => new Error('ZIP 内容或文件摘要校验失败，未提交。')

async function space(dir: string, needed: number) {
  const volume = await fs.statfs(dir)
  if (volume.bavail * volume.bsize < needed) throw new Error('导出 ZIP 空间不足，请按未压缩大小预留空间。')
}

async function* readFile(root: string, record: RecordFile, report: (bytes: number) => void, sources: FileInfo[]) {
  const file = path.join(root, record.name)
  const before = await fileInfo(file)
  if (before.links !== 1 || before.bytes !== record.bytes || !same(file, await fs.realpath(file))) throw changed()
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat({ bigint: true })
    if (identity(stat) !== before.id || stat.nlink !== 1n || Number(stat.size) !== record.bytes) throw changed()
    sources.push(before)
    if (!record.bytes) return
    for await (const data of handle.createReadStream({ autoClose: false, end: record.bytes - 1, highWaterMark: 256 * 1024 })) {
      report(data.length)
      yield data
    }
  } finally { await handle.close() }
}

async function compress(handle: FileHandle, world: World, tree: Inventory, prefix: string, progress?: Progress) {
  const zip = new ZipFile()
  const output = zip.outputStream as PassThrough
  const report = meter(progress, '压缩世界存档', tree.bytes)
  const sources: FileInfo[] = []
  let source: Readable | undefined
  zip.on('error', error => output.destroy(error))
  // Lazy input means only the current map chunk is open, even with thousands of files.
  const writing = pipeline(output, handle.createWriteStream({ autoClose: true, flush: true }))
  try {
    report(0)
    for (const name of tree.directories) zip.addEmptyDirectory(prefix + portablePath(name))
    for (const file of tree.files) {
      zip.addReadStreamLazy(prefix + portablePath(file.name), { size: file.bytes, compressionLevel: 3 }, ready => {
        if (output.destroyed) return ready(changed(), Readable.from([]))
        source = Readable.from(readFile(world.folder, file, report, sources), { objectMode: false })
        source.once('error', error => output.destroy(error))
        ready(null, source)
      })
    }
    zip.end()
    await writing
    return sources
  } catch (error) {
    output.destroy()
    if (source) {
      const closed = finished(source, { cleanup: true }).catch(() => undefined)
      source.destroy()
      await closed
    }
    await writing.catch(() => undefined)
    throw error
  }
}

async function verify(file: string, tree: Inventory, prefix: string, progress?: Progress) {
  const before = await fileInfo(file)
  if (before.links !== 1) throw changed()
  const report = meter(progress, '回读 ZIP 并核对存档摘要', tree.bytes)
  const zip = await openPromise(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount !== tree.files.length + tree.directories.length) throw damaged()
    let i = 0
    report(0)
    for await (const entry of zip.eachEntry()) {
      const n = i++
      if (n < tree.directories.length) {
        if (entry.fileName !== prefix + portablePath(tree.directories[n]) + '/' || entry.uncompressedSize) throw damaged()
        continue
      }
      const expected = tree.files[n - tree.directories.length]
      if (!expected || entry.fileName !== prefix + portablePath(expected.name) || entry.uncompressedSize !== expected.bytes) throw damaged()
      const hash = createHash('sha256')
      let crc = 0
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        hash.update(chunk)
        crc = crc32(chunk, crc)
        report(chunk.length)
      }
      if (crc !== entry.crc32 || hash.digest('hex') !== expected.sha256) throw damaged()
    }
    if (i !== zip.entryCount) throw damaged()
  } finally { zip.close() }
  if (stamp(before) !== stamp(await fileInfo(file))) throw changed()
  return before
}

// Only remove files we created. If another program replaced a path, leave it alone.
async function removeOwned(file: string, owner: string) {
  const info = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info?.isFile() && identity(info) === owner) await fs.unlink(file)
}

async function directoryState(world: World, tree: Inventory) {
  const keys = await batches(['', ...tree.directories], async name => {
    const dir = path.join(world.folder, name)
    const info = await fs.lstat(dir, { bigint: true })
    if (!info.isDirectory() || !same(dir, await fs.realpath(dir))) throw changed()
    return [identity(info), info.mtimeNs.toString(), info.ctimeNs.toString()]
  })
  return stamp(keys)
}

// A removable volume may lack hard links. Pin ownership from the exclusive
// handle before writing. An lstat after a path-based copy can identify a
// completely different file and must never authorize its deletion.
async function copyExclusive(temp: string, expected: FileInfo, file: string, verifyCopy: () => Promise<FileInfo>) {
  const input = await fs.open(temp, 'r')
  try {
    const source = await input.stat({ bigint: true })
    if (identity(source) !== expected.id || source.nlink !== 1n || Number(source.size) !== expected.bytes) throw changed()
    const output = await fs.open(file, 'wx', 0o600)
    let owner: string | undefined
    try {
      try {
        owner = identity(await output.stat({ bigint: true }))
        await pipeline(input.createReadStream(), output.createWriteStream({ autoClose: true, flush: true }))
      } finally { await output.close() }
      if ((await fileInfo(file)).id !== owner || (await verifyCopy()).id !== owner) throw changed()
    } catch (error) {
      if (owner) await removeOwned(file, owner)
      throw error
    }
  } finally { await input.close() }
}

export async function writeSaveZip(world: World, tree: Inventory, file: string, destination: () => Promise<void>,
  recheck: () => Promise<void>, progress?: Progress) {
  const dir = path.dirname(file)
  const prefix = 'Saves/' + world.mode + '/' + world.name + '/'
  const names = new Set<string>()
  let bytes = tree.bytes + Math.ceil(tree.bytes / 1000) + 1048576
  for (const item of [...tree.directories, ...tree.files.map(f => f.name)]) {
    const key = item.normalize('NFC').toUpperCase()
    const length = Buffer.byteLength(prefix + portablePath(item))
    if (names.has(key) || length >= 65535) throw new Error('存档含有重复或过长的 ZIP 路径。')
    names.add(key)
    bytes += 256 + length * 2
  }
  await destination()
  const directories = await directoryState(world, tree)
  await space(dir, bytes)
  await destination()
  const temp = path.join(dir, '.pz-world-' + randomUUID() + '.partial')
  const handle = await fs.open(temp, 'wx', 0o600)
  let owner: string | undefined
  try {
    let sources: FileInfo[]
    try {
      owner = identity(await handle.stat({ bigint: true }))
      sources = await compress(handle, world, tree, prefix, progress)
    } finally { await handle.close() }
    if ((await fileInfo(temp)).id !== owner) throw changed()
    const verified = await verify(temp, tree, prefix, progress)
    const checkSource = async () => {
      await recheck()
      // Content rehashing precedes the game-idle probe. Detect files swapped
      // or directories changed while this last asynchronous probe was running.
      await batches(tree.files, async (record, index) => {
        if (stamp(await fileInfo(path.join(world.folder, record.name))) !== stamp(sources[index])) throw changed()
      })
      if (await directoryState(world, tree) !== directories) throw changed()
    }
    await checkSource()
    await destination()
    if (stamp(verified) !== stamp(await fileInfo(temp))) throw changed()
    try {
      // A rename could silently replace an existing file after the final check.
      await fs.link(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('ZIP 目标已存在，拒绝覆盖。')
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await space(dir, verified.bytes)
      await destination()
      return await copyExclusive(temp, verified, file, async () => {
        const copy = await verify(file, tree, prefix, progress)
        await checkSource()
        if (stamp(copy) !== stamp(await fileInfo(file))) throw changed()
        return copy
      })
    }
    try {
      if (stamp(await fileInfo(file)) !== stamp({ ...verified, links: 2 })) throw changed()
    } catch (error) {
      await removeOwned(file, owner)
      throw error
    }
  } finally { if (owner) await removeOwned(temp, owner) }
}
