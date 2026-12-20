import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { batches, directory, eligible, fileInfo, identity, type FileInfo } from './dedup-files'
import { assertSegment, inspectPath } from './incremental-files'
import { atomicWriteFileIfChanged } from './safe-write'

export type MigrationSnapshot = {
  phase: string
  completedBytes: number
  totalBytes: number | null
  bytesPerSecond: number | null
  etaSeconds: number | null
  canControl: boolean
}
export type MigrationControl = {
  /** Resolve true only after a suspended operation resumes. Throw to cancel. */
  checkpoint: () => Promise<boolean | void>
  progress: (data: MigrationSnapshot) => void
}

type Entry = { file: string; relative: string; info: FileInfo }
const chunkSize = 1024 * 1024
const bytes = (files: Entry[]) => files.reduce((sum, row) => sum + row.info.bytes, 0)
const signature = (info: FileInfo) => [info.id, info.bytes, info.mode, info.mtime].join(':')

async function verify(file: string, expected: FileInfo) {
  const current = await fileInfo(file)
  if (signature(current) !== signature(expected)) throw new Error('文件已变化，请重新预览迁移。' + file)
  return current
}

// Bytes and speed describe the current phase only. A reference created with
// fs.link contributes zero physical bytes. No ETA is guessed for discovery.
export class MigrationProgress {
  private phase = ''
  private total: number | null = null
  private done = 0
  private started = 0
  private last = 0
  private readonly files = new Map<string, string>()
  private readonly dirs = new Map<string, string>()
  private readonly sourceTimes = new Map<string, bigint>()
  private readonly destinations = new Set<string>()
  reusedFiles = 0
  reusedBytes = 0

  constructor(private readonly control?: MigrationControl, private readonly onResume?: () => Promise<void>) {}

  private emit(canControl = true) {
    const now = performance.now()
    const seconds = (now - this.started) / 1000
    const rate = seconds > 0 && this.done ? Math.max(1, Math.round(this.done / seconds)) : null
    this.control?.progress({
      phase: this.phase, canControl, completedBytes: this.done, totalBytes: this.total, bytesPerSecond: rate,
      etaSeconds: rate && this.total !== null ? Math.ceil(Math.max(0, this.total - this.done) / rate) : null
    })
    this.last = now
  }

  advance(amount: number) {
    if (!amount) return
    this.done += amount
    if (this.done === amount || this.done === this.total || performance.now() - this.last >= 150) this.emit()
  }

  async begin(phase: string, total: number | null = null) {
    this.phase = phase
    this.started = performance.now()
    this.done = 0
    this.total = total
    this.emit()
    await this.checkpoint()
  }

  /** The caller must invoke this synchronously after its last checkpoint. */
  seal(phase: string) {
    this.phase = phase
    this.done = 0
    this.total = null
    this.emit(false)
  }

  async watchDirectory(dir: string, source = false, destination = false) {
    await directory(dir)
    if (!this.control) return
    const stat = await fs.lstat(dir, { bigint: true })
    this.dirs.set(dir, identity(stat))
    if (source) this.sourceTimes.set(dir, stat.mtimeNs)
    if (destination) this.destinations.add(dir)
  }

  // The completed backup is published by a directory rename. It no longer
  // belongs to this transfer, so only its source needs watching after this.
  releaseBackup(root: string) {
    const prefix = root + path.sep
    for (const dir of this.dirs.keys()) if (dir === root || dir.startsWith(prefix)) {
      this.dirs.delete(dir)
      this.destinations.delete(dir)
    }
    for (const file of this.files.keys()) if (file.startsWith(prefix)) this.files.delete(file)
  }

  async watchFile(file: string) {
    if (this.control) this.files.set(file, signature(await fileInfo(file)))
  }

  async checkpoint() {
    if (!this.control) return
    const before = performance.now()
    while (await this.control.checkpoint()) {
      // The user could have opened the game, switched the library or changed
      // files while this process was suspended. Revalidate before any writes.
      await this.onResume?.()
      await batches([...this.dirs], async ([dir, id]) => {
        await directory(dir)
        const stat = await fs.lstat(dir, { bigint: true })
        if (identity(stat) !== id || (this.sourceTimes.has(dir) && this.sourceTimes.get(dir) !== stat.mtimeNs)) {
          throw new Error('暂停期间目录发生变化，请重新预览。' + dir)
        }
        if (this.destinations.has(dir)) {
          for (const entry of await fs.readdir(dir)) {
            const child = path.join(dir, entry)
            if (!this.files.has(child) && !this.dirs.has(child)) {
              throw new Error('暂停期间暂存目录出现未登记文件，请重新预览。' + child)
            }
          }
        }
      })
      await batches([...this.files], async ([file, expected]) => {
        if (signature(await fileInfo(file)) !== expected) throw new Error('暂停期间文件发生变化，请重新预览。' + file)
      })
      // Check once more after the asynchronous validations, including the
      // final gate immediately before committing the version.
    }
    this.started += performance.now() - before
  }

  private async inventory(root: string, ignore: string[] = []) {
    const rows: Entry[] = []
    const dirs = ['']
    for (const parent of dirs) {
      await this.checkpoint()
      const dir = path.join(root, parent)
      await this.watchDirectory(dir, true)
      const entries = await fs.readdir(dir, { withFileTypes: true })
      for (let start = 0; start < entries.length; start += 64) {
        await this.checkpoint()
        const group = await batches(entries.slice(start, start + 64), async entry => {
          assertSegment(entry.name)
          const relative = path.join(parent, entry.name)
          if (entry.isDirectory()) dirs.push(relative)
          else if (!entry.isFile()) throw new Error('迁移来源包含链接或特殊文件。' + relative)
          else if (!ignore.includes(entry.name.toLowerCase())) {
            const file = path.join(root, relative)
            const info = await fileInfo(file)
            if (this.control) this.files.set(file, signature(info))
            return { file, relative, info }
          }
        })
        for (const row of group) if (row) rows.push(row)
      }
    }
    return { rows, dirs }
  }

  // All open files are closed before an error can reach the staging archive.
  // The caller schedules at most one large streaming file at a time.
  private async stream(entry: Entry, destination?: string): Promise<string> {
    const { file, info } = entry
    const input = await fs.open(file, 'r')
    try {
      const stat = await input.stat({ bigint: true })
      if (identity(stat) !== info.id) throw new Error('来源文件发生替换。' + file)
      const output = destination ? await fs.open(destination, 'wx') : undefined
      try {
        const hash = output ? null : createHash('sha256')
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, info.bytes))
        let offset = 0
        while (offset < info.bytes) {
          if (destination && this.control) await this.watchFile(destination)
          await this.checkpoint()
          const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, info.bytes - offset), offset)
          if (!bytesRead) throw new Error('文件在读取时缩短。' + file)
          if (output) {
            let written = 0
            while (written < bytesRead) {
              const result = await output.write(buf, written, bytesRead - written, offset + written)
              if (!result.bytesWritten) throw new Error('无法继续写入暂存文件。')
              written += result.bytesWritten
            }
          } else hash!.update(buf.subarray(0, bytesRead))
          offset += bytesRead
          this.advance(bytesRead)
        }
        await verify(file, info)
        if (output) {
          const current = await output.stat({ bigint: true })
          if (current.size !== stat.size || current.nlink !== 1n) throw new Error('暂存文件长度或链接异常。')
          await output.utimes(stat.atime, stat.mtime)
          await output.chmod(info.mode)
        }
        return hash?.digest('hex').toUpperCase() ?? ''
      } finally { await output?.close() }
    } finally { await input.close() }
  }

  async transfer(source: string, destination: string, expectedSize?: number, expected?: FileInfo) {
    const info = expected ?? await fileInfo(source)
    if (expectedSize !== undefined && info.bytes !== expectedSize) throw new Error('文件大小已变化。' + source)
    if (info.bytes > chunkSize) {
      await this.stream({ file: source, relative: '', info }, destination)
    } else {
      await fs.copyFile(source, destination, constants.COPYFILE_EXCL)
      await verify(source, info)
      this.advance(info.bytes)
    }
    const copied = await fileInfo(destination)
    if (copied.id === info.id || copied.links !== 1 || copied.bytes !== info.bytes) throw new Error('迁移副本校验失败。' + destination)
    if (this.control) {
      this.files.set(source, signature(info))
      this.files.set(destination, signature(copied))
    }
  }

  private async recoverGame(rows: Entry[], oldGame: string, target: string) {
    // Only an interrupted migration with the same source and target can offer
    // candidates. Mutable data and user MODs always come from the live source.
    const candidates: { entry: Entry; old: Entry }[] = []
    await this.begin('查找中断前复制的游戏资源')
    for (const entry of rows) {
      if (!eligible(entry.relative) || !entry.info.bytes) continue
      await this.checkpoint()
      const file = path.join(oldGame, entry.relative)
      if (!await directory(path.dirname(file), true)) continue
      const stat = await inspectPath(file)
      if (!stat?.isFile() || stat.nlink !== 1n || stat.size !== BigInt(entry.info.bytes)) continue
      const info = await fileInfo(file)
      if (info.mode === entry.info.mode && info.id !== entry.info.id) candidates.push({ entry, old: { ...entry, file, info } })
    }
    if (!candidates.length) return rows
    const reused = new Set<string>()
    await this.begin('核验中断前的游戏资源', candidates.reduce((sum, pair) => sum + pair.entry.info.bytes * 2, 0))
    for (const { entry, old } of candidates) {
      await this.checkpoint()
      if (await this.stream(old) !== await this.stream(entry)) continue
      const dest = path.join(target, entry.relative)
      await directory(path.dirname(dest))
      await directory(path.dirname(old.file))
      if ((await verify(old.file, old.info)).links !== 1 || await inspectPath(dest)) throw new Error('待复用文件或目标已变化。')
      await fs.rename(old.file, dest)
      await verify(dest, old.info)
      await this.watchFile(dest)
      reused.add(entry.file)
      this.reusedFiles++
      this.reusedBytes += entry.info.bytes
    }
    return rows.filter(row => !reused.has(row.file))
  }

  async copyTree(source: string, target: string, label: string, options?: { ignore?: string[]; oldGame?: string }) {
    await this.begin('扫描' + label)
    const { rows, dirs } = await this.inventory(source, options?.ignore)
    for (const relative of dirs) {
      await this.checkpoint()
      const dir = path.join(target, relative)
      if (!relative) {
        const parent = path.dirname(dir)
        if (!await directory(parent, true)) await fs.mkdir(parent, { recursive: true })
        await this.watchDirectory(parent)
      }
      await fs.mkdir(dir)
      await this.watchDirectory(dir, false, true)
    }
    const needed = options?.oldGame ? await this.recoverGame(rows, options.oldGame, target) : rows
    await this.begin('复制' + label, bytes(needed))
    for (let i = 0; i < needed.length; i += 8) {
      await this.checkpoint()
      const group = needed.slice(i, i + 8)
      const copy = (entry: Entry) => this.transfer(entry.file, path.join(target, entry.relative), entry.info.bytes, entry.info)
      await batches(group.filter(row => row.info.bytes <= chunkSize), copy)
      for (const entry of group) if (entry.info.bytes > chunkSize) await copy(entry)
    }
    await this.checkpoint()
  }

  async hashManifest(root: string, destination: string, label: string) {
    await this.begin('扫描' + label + '校验清单')
    const { rows } = await directory(root, true) ? await this.inventory(root) : { rows: [] }
    await this.begin('计算' + label + ' SHA-256', bytes(rows))
    const lines = ['"RelativePath","Length","SHA256"']
    for (let i = 0; i < rows.length; i += 8) {
      await this.checkpoint()
      const group = rows.slice(i, i + 8)
      const digests = await batches(group, async entry => {
        if (entry.info.bytes > chunkSize) return null
        const contents = await fs.readFile(entry.file)
        await verify(entry.file, entry.info)
        this.advance(contents.length)
        return createHash('sha256').update(contents).digest('hex').toUpperCase()
      })
      for (const [index, entry] of group.entries()) {
        const digest = digests[index] ?? await this.stream(entry)
        lines.push('"' + entry.relative.replace(/"/g, '""') + '","' + entry.info.bytes + '","' + digest + '"')
      }
    }
    await this.checkpoint()
    await atomicWriteFileIfChanged(destination, '\uFEFF' + lines.join('\r\n') + '\r\n')
    return rows.length
  }
}
