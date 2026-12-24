import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { FileVersion, ScanDigests } from './scan-digests'

type Result = 'missing' | 'unreadable' | { version: FileVersion; sha256: string | null }
const workerFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/main/scan-worker.cjs')
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs', 'nlink', 'mode'] as const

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
        return
      }
      this.pending.resolve(rows)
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

  // Fallback is allowed only before dispatching the first real file.
  static async open(scan: ScanDigests, file = workerFile, idleMs = 120_000): Promise<ScanPool | undefined> {
    if (scan.threaded.fallbacks) return
    const pool = new ScanPool()
    try {
      for (let i = 0; i < 4; i++) pool.readers.push(new Reader(file, idleMs))
      await Promise.all(pool.readers.map(reader => reader.read([], true)))
      return pool
    } catch {
      await pool.close()
      scan.threaded.fallbacks++
      return undefined
    }
  }

  async run(files: string[], hashBytes: boolean, accept: (index: number, row: Result) => void) {
    let next = 0
    await Promise.all(this.readers.map(async reader => {
      while (next < files.length) {
        const start = next
        next += 16
        const rows = await reader.read(files.slice(start, next), hashBytes)
        for (let i = 0; i < rows.length; i++) accept(start + i, rows[i])
      }
    }))
  }

  async close() {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        Promise.allSettled(this.readers.map(reader => reader.close())),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 500) })
      ])
    } finally { clearTimeout(timer) }
  }
}
