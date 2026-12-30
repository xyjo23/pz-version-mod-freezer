import { AsyncLocalStorage } from 'node:async_hooks'

import type { ScanStatus } from '../shared/launch-guard'
import type { ScanPool } from './scan-pool'

const labels = {
  identity: '游戏身份核对', manifest: '基线清单读取', directory: '目录枚举',
  integrity: '完整性校验', game: '游戏文件校验', mods: 'MOD 文件校验',
  catalog: 'MOD 目录核对', compatibility: '兼容性分析', scripts: '脚本分析', review: '启动参数复核'
} as const
type Progress = (stage?: keyof typeof labels) => void
type ReaderScope = { pool?: Promise<ScanPool | undefined> }
const activity = new AsyncLocalStorage<{ progress: Progress; counts(done: number, total: number): void; check(): void; workers: Promise<void>[]; readers: ReaderScope }>()
// Exactly one inspection, never its ticket or the following confirmation.
export const scanReaders = () => activity.getStore()?.readers
const idleMs = 120_000
let draining = 0

// Keep the library lock while a timed-out OS request or report write is
// still in flight. Timing out a Promise cannot cancel native filesystem I/O.
export const isScanDraining = () => draining > 0
export function assertScanDrained() {
  if (isScanDraining()) throw new Error('上次启动检查仍在等待磁盘请求结束。请检查磁盘连接，稍后重试。')
}

// A reader may still be blocked in native code when the pool gives up
// waiting for terminate(). Keep its own lock even if inspect rejects first.
export function trackScanDrain(stopped: Promise<unknown>) {
  const scope = activity.getStore()
  if (!scope) return
  draining++
  const release = () => { draining-- }
  scope.workers.push(stopped.then(release, release))
}

// Only mark actual progress. Worker messages can run outside the initiating
// async context, so bind the callback when creating the reader.
export const bindScanProgress = (): Progress => activity.getStore()?.progress ?? (() => {})
export const scanProgress: Progress = stage => activity.getStore()?.progress(stage)
export const scanCounts = (done: number, total: number) => activity.getStore()?.counts(done, total)
export const assertScanActive = () => activity.getStore()?.check()

// A plain Promise.all rejects on the first failure. Other disk requests in
// that batch must finish before watchScan can release the library lock.
export async function finishScanReads<T>(reads: readonly (T | Promise<T>)[]): Promise<T[]> {
  const results = await Promise.allSettled(reads)
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

export async function mapScanReads<T, U>(items: readonly T[], read: (item: T) => Promise<U>): Promise<U[]> {
  const values: U[] = []
  for (let i = 0; i < items.length; i += 16) {
    assertScanActive()
    values.push(...await finishScanReads(items.slice(i, i + 16).map(async item => read(item))))
    assertScanActive()
    scanProgress()
  }
  return values
}

// Wrap inspections only. This deadline must never race a game dispatch,
// Steam login, or the application of a reviewed repair.
export async function watchScan<T>(inspect: () => Promise<T>, control?: {
  id: string; signal: AbortSignal; notify(status: ScanStatus): void
}): Promise<T> {
  assertScanDrained()
  return new Promise<T>((resolve, reject) => {
    let stage: keyof typeof labels = 'identity'
    let last = performance.now()
    let expired: Error | undefined
    let finished = false

    let lastNotice = -Infinity
    const notify = (checked?: number, total?: number) => {
      if (!control || finished || expired) return
      lastNotice = performance.now()
      try { control.notify({ id: control.id, label: labels[stage], checked, total }) } catch { /* UI closed */ }
    }
    const counts = (done: number, total: number) => {
      if (done === total || !done || performance.now() - lastNotice >= 400) notify(done, total)
    }
    const cancel = () => {
      if (finished || expired) return
      expired = new Error('已取消' + labels[stage] + '。未完成的磁盘请求结束后可重新检查。')
      draining++
      reject(expired)
    }
    control?.signal.addEventListener('abort', cancel, { once: true })
    if (control?.signal.aborted) cancel()
    // An event-loop stall may postpone the timer until after the next read.
    // Check before accepting either a progress pulse or the final result.
    const overdue = (now: number) => {
      if (!finished && !expired && now - last >= idleMs) {
        expired = new Error(labels[stage] + '已连续 120 秒无进展，本次启动检查已取消。请检查磁盘和文件可读性，再重新检查。')
        draining++
        reject(expired)
      }
      return expired
    }
    const tick = () => {
      const now = performance.now()
      if (!finished && !overdue(now)) timer = setTimeout(tick, Math.ceil(idleMs - (now - last)))
    }
    let timer = setTimeout(tick, idleMs)
    const progress: Progress = next => {
      const now = performance.now()
      if (finished || overdue(now)) return
      last = now
      if (next && next !== stage) { stage = next; notify() }
    }
    const check = () => {
      const error = overdue(performance.now())
      if (error) throw error
    }
    const finish = () => {
      overdue(performance.now())
      control?.signal.removeEventListener('abort', cancel)
      finished = true
      clearTimeout(timer)
      if (expired) draining--
      return !expired
    }
    // Late success and late rejection are both consumed. Neither can create a
    // ticket or call back into the launch/repair continuation after timeout.
    const workers: Promise<void>[] = []
    const readers: ReaderScope = {}
    activity.run({ progress, counts, check, workers, readers }, async () => {
      notify()
      check()
      let current: T
      try {
        current = await inspect()
      } finally {
        // Terminate on success, failure and cancellation. A late native
        // operation will register its own lock through trackScanDrain().
        if (readers.pool) await (await readers.pool)?.close()
      }
      if (workers.length) await Promise.all(workers)
      return current
    }).then(
      value => { if (finish()) resolve(value) },
      error => { if (finish()) reject(error) }
    )
  })
}
