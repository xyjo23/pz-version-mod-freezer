import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { DownloadApi, DownloadCommand, DownloadTask } from '../shared/mod-download'
import { isOngoing, type JobFeed, type JobProgress, type JobKind, type VaultJob } from '../shared/task-center'
import type { ActionResult, MigrationRequest } from '../shared/types'
import { atomicWriteJsonIfChanged } from './safe-write'

const limit = 80
const idle = { completedBytes: 0, totalBytes: null, bytesPerSecond: null, etaSeconds: null, canControl: false }
const byTime = (a: VaultJob, b: VaultJob) => Number(isOngoing(b)) - Number(isOngoing(a)) || b.started - a.started
const clean = (message: unknown) => String(message ?? '').replace(/(?:https?|nxm):\/\/[^\s]+/gi, '[链接]').slice(0, 700)
const validRequest = (r: MigrationRequest) => r && ['Steam', 'Frozen'].includes(r.sourceType)
  && ['FastLink', 'SafeCopy', 'Deduplicate'].includes(r.mode) && typeof r.label === 'string' && !!r.label.trim()
  && r.label.length <= 256 && !/[\x00-\x1f]/.test(r.label)
  && (r.sourceType === 'Steam' ? r.sourceId === undefined || r.sourceId === '' :
    typeof r.sourceId === 'string' && !!r.sourceId.trim() && r.sourceId.length <= 512)
  && typeof r.protectSaves === 'boolean'

function historyJob(row: VaultJob): VaultJob {
  if (!row || typeof row.id !== 'string' || !/^[0-9a-f-]{36}$/.test(row.id) ||
      !['migration','storage','preservation','mod','analysis','share','update'].includes(row.kind)
      || typeof row.title !== 'string' || typeof row.phase !== 'string' || typeof row.message !== 'string'
      || !Number.isSafeInteger(row.started) || row.started < 0 || (row.finished !== null && (!Number.isSafeInteger(row.finished) || row.finished < 0))
      || !Number.isSafeInteger(row.completedBytes) || row.completedBytes < 0
      || (row.totalBytes !== null && (!Number.isSafeInteger(row.totalBytes) || row.totalBytes < 0))
      || (row.kind === 'migration') !== !!row.migration
      || !['queued','running','pausing','paused','cancelling','cancelled','completed','failed','interrupted'].includes(row.state)
      || (row.migration && (!validRequest(row.migration.request) || typeof row.migration.managerRoot !== 'string'))) {
    throw new Error('任务历史格式无效。')
  }
  const interrupted = isOngoing(row)
  return {
    ...row, bytesPerSecond: null, etaSeconds: null, canControl: false, commands: [],
    ...(interrupted ? {
      state: 'interrupted' as const, finished: null,
      message: row.kind === 'migration' ? '上次迁移未收到完成回执。请先检查目标版本，再重新预检。' : '启动器在任务结束前退出，请在对应页面核对结果。'
    } : {})
  }
}

type Controls = { checkpoint(): Promise<void | boolean>; progress(p: JobProgress): void }
type Stop = { wake?: () => void; aborted: boolean }
type Sample = { at: number; bytes: number; speed: number | null }

export function createTaskCenter(base: string, downloads: Pick<DownloadApi, 'list' | 'control'>) {
  const file = path.join(base, 'task-history.json')
  const jobs = new Map<string, VaultJob>()
  const stops = new Map<string, Stop>()
  const samples = new Map<string, Sample>()
  let warning = ''
  let writable = true
  const ready = (async () => {
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error()
      const history = JSON.parse(await fs.readFile(file, 'utf8'))
      if (history.schema !== 1 || !Array.isArray(history.jobs) || history.jobs.length > limit) throw new Error()
      const rows: VaultJob[] = history.jobs.slice(0, limit).map(historyJob)
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error()
      for (const row of rows) jobs.set(row.id, row)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        writable = false
        warning = '任务历史不可读，已保留原文件。本次记录暂时仅在内存中显示。'
      }
    }
  })()

  let nextWrite = Promise.resolve()
  let lastWrite = 0
  const save = () => {
    if (!writable) return Promise.resolve()
    lastWrite = Date.now()
    const sorted = [...jobs.values()].sort(byTime)
    for (const row of sorted.slice(limit)) if (!isOngoing(row)) jobs.delete(row.id)
    const snapshot = structuredClone({ schema: 1, jobs: sorted.slice(0, limit) })
    nextWrite = nextWrite.then(async () => {
      await atomicWriteJsonIfChanged(file, snapshot)
      warning = ''
    }).catch(() => { warning = '任务记录暂时无法保存，请检查本机用户目录。' })
    return nextWrite
  }

  async function run<T>(
    kind: Exclude<JobKind, 'download'>, title: string, work: (control: Controls) => Promise<T>,
    migration?: VaultJob['migration'], cancellableScan = false
  ): Promise<T> {
    await ready
    const row: VaultJob = {
      id: randomUUID(), title, kind, state: 'running', phase: title, message: '', started: Date.now(), finished: null,
      ...idle, commands: [], migration
    }
    const stop: Stop = { aborted: false }
    const updateCommands = () => {
      row.commands = !row.canControl ? [] : cancellableScan ? (row.state === 'running' ? ['cancel'] : []) : !migration ? [] :
        row.state === 'paused' ? ['resume', 'cancel'] : row.state === 'running' ? ['pause', 'cancel'] :
          row.state === 'pausing' ? ['cancel'] : []
    }
    const control: Controls = {
      progress(p) {
        if (stop.aborted || row.finished) return
        Object.assign(row, p)
        if (!p.canControl && row.state === 'pausing') row.state = 'running'
        updateCommands()
        if (Date.now() - lastWrite > 1200) void save()
      },
      async checkpoint() {
        const paused = row.state === 'pausing'
        if (paused) {
          row.state = 'paused'
          row.bytesPerSecond = row.etaSeconds = null
          updateCommands()
          await new Promise<void>(resolve => { stop.wake = resolve; void save() })
        }
        if (stop.aborted) throw new Error(cancellableScan ? '已取消统计，未移动任何文件。' : '用户已取消迁移。')
        return paused
      }
    }
    jobs.set(row.id, row)
    if (migration || cancellableScan) stops.set(row.id, stop)
    await save()
    try {
      const result = await work(control)
      const outcome = result as Partial<ActionResult> & { canceled?: boolean } | null
      row.state = outcome?.canceled || (stop.aborted && outcome?.ok !== true && !outcome?.message?.includes('归档失败')) ? 'cancelled' :
        outcome?.ok === false ? 'failed' : 'completed'
      row.message = row.state === 'cancelled' ? clean(outcome?.output || '操作已取消。') :
        clean(outcome?.ok === false ? [outcome.message, outcome.output].filter(Boolean).join('\n') : outcome?.message)
      return result
    } catch (err) {
      row.state = stop.aborted ? 'cancelled' : 'failed'
      row.message = stop.aborted ? '操作已取消。' : clean(err instanceof Error ? err.message : '执行失败，请返回原页面核对。')
      throw err
    } finally {
      row.canControl = false
      row.commands = []
      row.bytesPerSecond = row.etaSeconds = null
      row.finished = Date.now()
      stops.delete(row.id)
      await save()
    }
  }

  function download(t: DownloadTask, now: number): VaultJob {
    let sample = samples.get(t.id)
    if (t.status === 'downloading') {
      if (!sample || t.received < sample.bytes) sample = { bytes: t.received, at: now, speed: null }
      else if (now - sample.at >= 500) {
        sample = { bytes: t.received, at: now, speed: Math.round(1000 * (t.received - sample.bytes) / (now - sample.at)) }
      }
      samples.set(t.id, sample)
    } else { samples.delete(t.id); sample = undefined }
    const speed = sample?.speed || null
    const state = t.status === 'downloading' || t.status === 'verifying' ? 'running' : t.status
    const commands: DownloadCommand[] = t.source === 'Local' ? [] : t.status === 'paused' ? ['resume', 'cancel'] :
      t.status === 'failed' ? ['retry', 'cancel'] : ['downloading', 'queued'].includes(t.status) ? ['pause', 'cancel'] : []
    return {
      id: 'download:' + t.id, title: t.name, kind: 'download', started: Date.parse(t.createdAt), finished: null,
      state, commands, canControl: !!commands.length, phase: t.source + (t.status === 'verifying' ? ' · 校验文件' : ' · MOD 包'),
      completedBytes: t.received, totalBytes: t.total, bytesPerSecond: speed,
      etaSeconds: t.total && speed ? Math.ceil(Math.max(t.total - t.received, 0) / speed) : null,
      message: t.error ?? ''
    }
  }

  return {
    run,
    scanSpace<T>(work: (control: Controls) => Promise<T>) {
      return run('storage', '统计备份和快照空间', work, undefined, true)
    },
    async list(): Promise<JobFeed> {
      await ready
      const now = Date.now()
      const tasks = await downloads.list().catch(() => null)
      const combined = [...jobs.values(), ...(tasks ?? []).map(item => download(item, now))]
      return { jobs: structuredClone(combined.sort(byTime)), warning: [warning, tasks ? '' : '未能读取 MOD 下载记录。'].filter(Boolean).join(' ') }
    },
    async command(id: string, command: DownloadCommand) {
      if (typeof id !== 'string' || !['pause', 'resume', 'cancel', 'retry'].includes(command)) throw new Error('无效的任务操作。')
      if (id.startsWith('download:')) {
        await downloads.control(id.slice(9), command)
        return
      }
      const row = jobs.get(id)
      const stop = stops.get(id)
      if (!row || !stop || !row.commands.includes(command)) throw new Error('任务状态已变化，请刷新后重试。')
      if (command === 'cancel') {
        stop.aborted = true
        row.state = 'cancelling'
        row.commands = []
      } else if (command === 'pause') {
        row.state = 'pausing'
        row.commands = ['cancel']
      } else {
        row.state = 'running'
        row.commands = ['pause', 'cancel']
      }
      stop.wake?.()
      stop.wake = undefined
      await save()
    },
    async migrate(request: MigrationRequest, managerRoot: string, work: (control: Controls) => Promise<ActionResult>) {
      if (!validRequest(request)) throw new Error('迁移参数无效，请重新预检。')
      const { sourceId, sourceType, label, mode, protectSaves } = request
      const result = await run('migration', '创建版本 · ' + label, work, {
        managerRoot, request: { sourceId, sourceType, label, mode, protectSaves }
      })
      return result
    }
  }
}
