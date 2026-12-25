import path from 'node:path'
import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { FileVersion, ScanDigests } from './scan-digests'
import { assertScanActive, bindScanProgress, trackScanDrain } from './scan-activity'

type Result = 'missing' | 'unreadable' | { version: FileVersion; sha256: string | null }
const workerFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/main/scan-worker.cjs')
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs', 'nlink', 'mode'] as const

// Keep space for the desktop and the main process. On smaller machines
// keep the original bound, even when the system reports few logical CPUs.
export const scanConcurrency = (logical: number) => Math.min(12, Math.max(4, Math.floor(logical * 0.75)))

export function batchEnd(start: number, count: number, sizes?: readonly number[], workers = 1) {
  // Tail batches and smaller MODs should not leave most workers idle.
  const limit = Math.min(32, Math.max(4, Math.ceil((count - start) / workers)))
  const end = Math.min(start + limit, count)
  if (!sizes) return end
  let bytes = 0
  for (let i = start; i < end; i++) {
    bytes += sizes[i]
    if (bytes > 8 * 1024 * 1024) return Math.max(start + 1, i)
  }
  return end
}

function validResult(row: Result, hashBytes: boolean) {
  if (row === 'missing' || row === 'unreadable') return true
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 2) return false
  const { version, sha256 } = row
  if (!version || typeof version !== 'object' || Array.isArray(version) || Object.keys(version).length !== fields.length) return false
  for (const key of fields) if (typeof version[key] !== 'bigint') return false
  return hashBytes ? typeof sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(sha256) : sha256 === null
}

// A single request can be outstanding per thread. Keep listening even between
// requests, e.g. if a worker exits during selection of the next MOD layer.
class Reader {
  readonly stats = { openMs: 0, readMs: 0, hashMs: 0, bytesRead: 0 }
  private readonly touch = bindScanProgress()
  // Multiple catalog entries can be ready while another is waiting on I/O.
  // Admit one batch at a time per reader and give other entries a turn
  // before claiming the next batch. Never start two reads on a worker.
  private tail: Promise<void> = Promise.resolve()
  enqueue(batch: () => Promise<void>) {
    const work = this.tail.then(batch)
    this.tail = work.catch(() => undefined)
    return work
  }
  private readonly thread: Worker
  private failure?: Error
  private pending?: { resolve: (rows: Result[]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; progress: number }

  private fail = (e: Error) => {
    this.failure = e
    this.pending?.reject(e)
    this.pending = undefined
  }

  constructor(file: string, private readonly idleMs: number) {
    this.thread = new Worker(file, { execArgv: [] })
    this.thread.on('error', this.fail)
    this.thread.on('messageerror', this.fail)
    this.thread.on('exit', code => this.fail(new Error('文件校验线程已退出 ' + code)))
    this.thread.on('message', rows => {
      if (!this.pending) return this.fail(new Error('收到意外的文件校验结果。'))
      // A worker reports cumulative bytes read plus files completed. Only
      // forward progress on a real batch may postpone the deadline.
      if (Number.isSafeInteger(rows) && rows > this.pending.progress) {
        this.pending.progress = rows
        this.pending.timer.refresh()
        this.touch()
        return
      }
      if (rows && !Array.isArray(rows) && Array.isArray(rows.rows)) {
        for (const field of Object.keys(this.stats) as (keyof typeof this.stats)[]) {
          const value = rows[field]
          if (!Number.isFinite(value) || value < 0 || (field === 'bytesRead' && !Number.isSafeInteger(value))) {
            return this.fail(new Error('文件校验计时结果格式错误。'))
          }
          this.stats[field] += value
        }
        rows = rows.rows
      }
      this.pending.resolve(rows)
      this.touch()
      this.pending = undefined
    })
  }

  async read(files: string[], hashBytes: boolean) {
    if (this.failure) throw this.failure
    const timer = setTimeout(() => this.fail(new Error(files.length ? '文件校验长时间无进展。' : '校验线程启动超时。')), files.length ? this.idleMs : 8000)
    try {
      const rows = await new Promise<Result[]>((resolve, reject) => {
        this.pending = { resolve, reject, timer, progress: files.length ? 0 : Infinity }
        this.thread.postMessage({ files, hashBytes })
      })
      if (!Array.isArray(rows) || rows.length !== files.length) throw new Error('文件校验批次不完整。')
      for (const row of rows) if (!validResult(row, hashBytes)) throw new Error('文件校验结果格式错误。')
      return rows
    } finally { clearTimeout(timer) }
  }

  async close() {
    this.fail(new Error('文件校验线程已关闭。'))
    // A native filesystem call can outlast terminate(). Do not hold the
    // application open or assume the operating system has cancelled I/O.
    const stopped = this.thread.terminate()
    this.thread.unref()
    await stopped
  }
}

export class ScanPool {
  private readonly readers: Reader[] = []

  timing() {
    const sum = (key: keyof Reader['stats']) => Math.round(this.readers.reduce((total, reader) => total + reader.stats[key], 0))
    return this.readers.length + ' 个线程共读取 ' + sum('bytesRead') + ' 字节，线程累计打开与路径核对 ' + sum('openMs') +
      ' ms，读取 ' + sum('readMs') + ' ms，摘要更新 ' + sum('hashMs') + ' ms。并行累计耗时不等于实际等待时间。'
  }

  // Fallback is allowed only before dispatching the first real file.
  static async open(scan: ScanDigests, file = workerFile, idleMs = 120_000): Promise<ScanPool | undefined> {
    if (scan.threaded.fallbacks) return
    const pool = new ScanPool()
    try {
      const count = process.versions.electron ? scanConcurrency(availableParallelism()) : 4
      for (let i = 0; i < count; i++) pool.readers.push(new Reader(file, idleMs))
      await Promise.all(pool.readers.map(reader => reader.read([], true)))
      return pool
    } catch {
      await pool.close()
      scan.threaded.fallbacks++
      return undefined
    }
  }

  async run(files: string[], hashBytes: boolean, accept: (index: number, row: Result) => void, sizes?: readonly number[]) {
    if (sizes && files.length !== sizes.length) throw new Error('文件校验长度列表不完整。')
    let next = 0, ended = false
    const consume = async (reader: Reader) => {
      while (!ended && next < files.length) {
        assertScanActive()
        await reader.enqueue(async () => {
          if (ended || next >= files.length) return
          assertScanActive()
          const start = next
          next = batchEnd(start, files.length, sizes, this.readers.length)
          const rows = await reader.read(files.slice(start, next), hashBytes)
          if (ended) return
          assertScanActive()
          for (let i = 0; i < rows.length; i++) accept(start + i, rows[i])
        })
      }
    }
    // On rejection outstanding native reads can finish after the caller has
    // discarded this run. Never deliver late rows to that caller.
    try { await Promise.all(this.readers.map(consume)) }
    finally { ended = true }
  }

  async close() {
    let timer: NodeJS.Timeout | undefined
    const stopped = Promise.allSettled(this.readers.map(reader => reader.close()))
    try {
      const completed = await Promise.race([
        stopped.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 500) })
      ])
      if (!completed) trackScanDrain(stopped)
    } finally { clearTimeout(timer) }
  }
}
