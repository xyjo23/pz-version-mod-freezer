import { createHash } from 'node:crypto'
import { promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { JobProgress } from '../shared/task-center'
import { batches, directory, identity, verify } from './dedup-files'
import { baselineRoots, inspectPath, sha } from './incremental-files'
import { readBlocks, type BackupIndex } from './personal-backup-format'
import { manifest, type Layout } from './world-snapshot-files'

type Item = Layout['items'][number]
export const portablePath = (name: string) => name.split(path.sep).join('/')
const revision = (info: BigIntStats) => [identity(info), info.mtimeNs, info.ctimeNs, info.nlink].join('/')
const small = 512 * 1024
const changed = () => new Error('备份期间文件发生变化，请关闭写入文件的程序后重新预览。')
export type Progress = (update: JobProgress) => void

export function meter(progress: Progress | undefined, phase: string, totalBytes: number) {
  const start = Date.now()
  let last = 0
  let completedBytes = 0
  return (delta: number, detail = '') => {
    completedBytes += delta
    const now = Date.now()
    if (!progress || (now - last < 400 && completedBytes < totalBytes)) return
    last = now
    const rate = now > start ? Math.round(completedBytes * 1000 / (now - start)) : 0
    progress({
      phase: phase + detail, totalBytes, completedBytes, canControl: false, bytesPerSecond: rate || null,
      etaSeconds: rate ? Math.ceil(Math.max(0, totalBytes - completedBytes) / rate) : null
    })
  }
}

async function openSource(item: Item) {
  const stat = await inspectPath(item.source)
  if (!stat?.isFile() || revision(stat) !== item.revision || item.bytes !== Number(stat.size)) throw changed()
  const handle = await fs.open(item.source, 'r')
  try {
    if (revision(await handle.stat({ bigint: true })) !== item.revision) throw changed()
    return handle
  } catch (error) { await handle.close(); throw error }
}

async function readSmall(item: Item) {
  const handle = await openSource(item)
  try {
    const data = Buffer.allocUnsafe(item.bytes)
    let offset = 0
    while (offset < item.bytes) {
      const { bytesRead } = await handle.read(data, offset, item.bytes - offset, offset)
      if (!bytesRead) throw changed()
      offset += bytesRead
    }
    return data
  } finally { await handle.close() }
}

export async function* sourceBytes(index: BackupIndex, items: Item[], baselines: (Buffer | null)[], progress?: Progress) {
  const report = meter(progress, '压缩并计算文件摘要', items.reduce((n, i) => n + i.bytes, 0))
  report(0)
  for (let i = 0; i < items.length; ) {
    const item = items[i]
    if (item.bytes <= small) {
      const from = i
      while (i < items.length && items[i].bytes <= small && i - from < 8) i++
      const batch = await batches(items.slice(from, i), readSmall)
      for (const [offset, data] of batch.entries()) {
        const name = portablePath(items[from + offset].relative)
        index.files.push([name, data.length, sha(data)])
        index.bytes += data.length
        report(data.length, ' · ' + i + ' / ' + items.length)
        yield data
      }
    } else {
      const file = await openSource(item)
      const hash = createHash('sha256')
      let bytes = 0
      try {
        for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, end: item.bytes - 1 })) {
          hash.update(chunk)
          bytes += chunk.length
          report(chunk.length)
          yield chunk as Buffer
        }
        if (bytes !== item.bytes || revision(await file.stat({ bigint: true })) !== item.revision) throw changed()
      } finally { await file.close() }
      index.files.push([portablePath(item.relative), bytes, hash.digest('hex').toUpperCase()])
      index.bytes += bytes
      i++
    }
  }
  const local = baselines.includes(null)
    ? index.files.map(([name, bytes, hash]) => ({ relative: name.split('/').join(path.sep), bytes, hash })) : []
  for (const [i, kind] of (['game', 'mods'] as const).entries()) {
    const data = baselines[i] ?? manifest(local, kind)
    baselineRoots(data)
    index.files.push(['manifests/' + kind + '.sha256.csv', data.length, sha(data)])
    index.bytes += data.length
    yield data
  }
}

export async function unpack(h: FileHandle, index: BackupIndex, root: string, progress?: Progress) {
  await directory(root)
  const report = meter(progress, '解压到独立暂存目录', index.bytes)
  report(0)
  let lastDir = root
  for (const name of index.dirs) {
    const dir = path.join(root, name)
    const parent = path.dirname(dir)
    if (parent !== lastDir) {
      await directory(parent)
      lastDir = parent
    }
    await fs.mkdir(dir)
  }
  const stream = readBlocks(h, index)
  let buffer: Buffer = Buffer.alloc(0)
  async function portion(max: number) {
    if (!buffer.length) {
      const next = await stream.next()
      if (next.done) throw new Error('备份包意外结束。')
      buffer = next.value
    }
    const bytes = buffer.subarray(0, max)
    buffer = buffer.subarray(bytes.length)
    return bytes
  }

  // Verify the private staging directories before using them. Never merge into
  // an existing version, overwrite a file or restore links from the archive.
  lastDir = ''
  const queue: { file: string; bytes: Buffer }[] = []
  async function drain() {
    await batches(queue, async row => fs.writeFile(row.file, row.bytes, { flag: 'wx' }))
    queue.length = 0
  }
  for (const [name, length] of index.files) {
    const file = path.join(root, name)
    const parent = path.dirname(file)
    if (parent !== lastDir) {
      await directory(parent)
      lastDir = parent
    }
    if (length <= small) {
      let data: Buffer = length ? await portion(length) : Buffer.alloc(0)
      if (data.length < length) data = Buffer.concat([data, await portion(length - data.length)])
      queue.push({ file, bytes: data })
      if (queue.length === 8) await drain()
    } else {
      const target = await fs.open(file, 'wx')
      try {
        let left = length
        while (left) {
          const part = await portion(left)
          await target.writeFile(part)
          left -= part.length
        }
      } finally { await target.close() }
    }
    report(length)
  }
  await drain()
  if (buffer.length || !(await stream.next()).done) throw new Error('备份包包含多余数据。')
  const check = meter(progress, '复核已恢复文件的 SHA-256', index.bytes)
  check(0)
  await batches(index.files, async ([name, bytes, hash]) => {
    const target = path.join(root, name)
    if (bytes <= small) {
      const stat = await inspectPath(target)
      if (!stat?.isFile() || stat.nlink !== 1n || Number(stat.size) !== bytes || sha(await fs.readFile(target)) !== hash) {
        throw new Error('恢复文件校验不符。' + name)
      }
    } else if ((await verify(target, { bytes, hash })).links !== 1) throw new Error('恢复文件存在链接。')
    check(bytes)
  })
}
