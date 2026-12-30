import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, CheckCircle2, CircleAlert, Clock3, Download, History, ListChecks, LoaderCircle, Pause, Play, RefreshCw, RotateCcw, X } from 'lucide-react'
import { isOngoing, type JobFeed, type JobKind, type JobState, type VaultJob } from '../../shared/task-center'
import type { DownloadCommand } from '../../shared/mod-download'
import './task-center.css'

const labels: Record<JobState, string> = {
  running: '执行中', pausing: '等待暂停', paused: '已暂停', queued: '排队中', cancelling: '正在取消',
  completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '上次中断'
}
const kinds: Record<JobKind, string> = {
  download: 'MOD 下载', preservation: '数据保护', storage: '去重仓库', migration: '版本迁移',
  mod: 'MOD 安装', analysis: '分析检查', update: '启动器更新', share: '导入与共享'
}
const commands = { pause: '暂停', resume: '继续', cancel: '取消', retry: '重试' }
const icons = { pause: Pause, resume: Play, cancel: X, retry: RotateCcw }
const size = (bytes: number) => {
  const unit = bytes < 1024 ? 0 : Math.min(4, Math.floor(Math.log2(bytes) / 10))
  return (bytes / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + ['B','KiB','MiB','GiB','TiB'][unit]
}
const duration = (seconds: number) => seconds < 60 ? Math.ceil(seconds) + ' 秒' :
  seconds < 3600 ? Math.floor(seconds / 60) + ' 分 ' + Math.floor(seconds % 60) + ' 秒' :
    Math.floor(seconds / 3600) + ' 时 ' + Math.floor(seconds / 60 % 60) + ' 分'

export function useTaskFeed(visible: boolean) {
  const [feed, setFeed] = useState<JobFeed>({ jobs: [], warning: '' })
  const request = useRef(0)
  const refresh = useCallback(async () => {
    const id = ++request.current
    try {
      const next = await window.vault.tasks.list()
      if (request.current === id) setFeed(old => JSON.stringify(old) === JSON.stringify(next) ? old : next)
    } catch {
      if (request.current === id) setFeed(old => ({ ...old, warning: '无法读取任务状态，请稍后刷新。' }))
    }
  }, [])
  const busy = feed.jobs.some(job => isOngoing(job) && job.state !== 'paused')
  useEffect(() => {
    let cancelled = false
    let timer: number
    const poll = async () => {
      await refresh()
      if (!cancelled) timer = window.setTimeout(poll, visible || busy ? 800 : 5000)
    }
    void poll()
    return () => { cancelled = true; window.clearTimeout(timer); request.current++ }
  }, [refresh, visible, busy])
  return { ...feed, refresh }
}

type Props = ReturnType<typeof useTaskFeed> & {
  retryMigration(job: VaultJob): void
  downloads(): void
}

export function JobMeter({ job }: { job: VaultJob }) {
  const value = job.totalBytes ? Math.min(100, 100 * job.completedBytes / job.totalBytes) : null
  const active = job.state === 'running'
  return <div className="tc-meter">
    <div className="tc-row"><b>{job.phase}</b><span>{value === null ? labels[job.state] : Math.floor(value) + '%'}</span></div>
    {(active || value !== null) && <progress max={100} value={value ?? undefined} aria-label={job.phase} />}
    <div className="tc-meta">
      {(job.completedBytes > 0 || job.totalBytes !== null) && <span>{size(job.completedBytes)}{job.totalBytes ? ' / ' + size(job.totalBytes) : ''}</span>}
      {active && !!job.bytesPerSecond && <span>{size(job.bytesPerSecond)}/秒</span>}
      {active && job.etaSeconds !== null && <span>本阶段约剩 {duration(job.etaSeconds)}</span>}
      {active && job.kind === 'migration' && !job.canControl && <span>此阶段不可暂停或取消</span>}
    </div>
  </div>
}

const filters = ['全部', '进行中', '需处理', '已结束'] as const
export function TaskCenter({ jobs, warning, refresh, downloads, retryMigration }: Props) {
  const [filter, setFilter] = useState<typeof filters[number]>('全部')
  const [confirm, setConfirm] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const active = jobs.filter(isOngoing)
  const needsAttention = (job: VaultJob) => ['paused', 'failed', 'interrupted'].includes(job.state)
  const visible = jobs.filter(job => filter === '全部' || (filter === '进行中' ? isOngoing(job) : filter === '需处理' ? needsAttention(job) : !isOngoing(job)))
  const control = async (job: VaultJob, action: DownloadCommand) => {
    if (action === 'cancel' && job.id !== confirm) { setConfirm(job.id); return }
    setPending(job.id)
    setError('')
    setConfirm('')
    try { await window.vault.tasks.command(job.id, action) }
    catch (e) { setError(String(e).replace(/^Error: Error invoking remote method '[^']+': (Error: )?/, '')) }
    finally { await refresh(); setPending('') }
  }
  return <section className="task-center enter" data-workspace="tasks">
    <div className="page-heading"><div><span className="eyebrow">ACTIVITY</span><h1>任务中心</h1>
      <p>查看后台任务与最近记录。迁移暂停时保留进度，恢复前请保持来源和目标不变。</p></div>
      <button className="secondary-button" onClick={() => void refresh()}><RefreshCw />刷新</button></div>
    <div className="tc-row tc-bar">
      <div className="tc-actions">{filters.map(key => <button key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setConfirm('') }}>
        {key}{key === '进行中' ? ' ' + active.length : key === '需处理' ? ' ' + jobs.filter(needsAttention).length : ''}
      </button>)}</div>
      <button className="tc-link" onClick={downloads}><Download />MOD 下载<ArrowUpRight /></button>
    </div>
    {(warning || error) && <p className="tc-error" role="alert">{error || warning}</p>}
    {!visible.length && <article className="tc-empty"><ListChecks /><h2>{jobs.length ? '此分类暂时没有任务' : '还没有任务记录'}</h2>
      <p>创建版本、检查完整性、备份存档或下载 MOD 后，可在这里查看进度。</p></article>}
    {visible.map(job => {
      const running = isOngoing(job)
      const Icon = job.state === 'completed' ? CheckCircle2 : needsAttention(job) ? CircleAlert : running ? LoaderCircle : History
      return <article className="tc-card" key={job.id} data-state={job.state} data-kind={job.kind}>
        <div className="tc-row"><div className="tc-title"><span>{kinds[job.kind]}</span><b>{job.title}</b></div>
          <span className="tc-badge"><Icon className={job.state === 'running' ? 'spin' : ''} />{labels[job.state]}</span></div>
        {running && <JobMeter job={job} />}
        {job.message && <p className="tc-message">{job.message}</p>}
        {job.state === 'pausing' && <p>正在完成当前文件块，到达检查点后暂停。</p>}
        {job.state === 'paused' && job.migration && <p>暂停期间仍占用版本库。继续或取消后才能执行其他写入。</p>}
        <div className="tc-row">
          <div className="tc-meta"><Clock3 />{new Date(job.started).toLocaleString('zh-CN', { hour12: false })}
            {!!job.finished && <span>用时 {duration(Math.max(0, job.finished - job.started) / 1000)}</span>}
            {!running && !!job.completedBytes && job.kind === 'download' && <span>{size(job.completedBytes)}</span>}
          </div>
          <div className="tc-actions">
            {job.commands.map(command => {
              const Symbol = icons[command]
              if (command === 'cancel' && confirm === job.id) return null
              return <button key={command} data-job={command} disabled={!!pending} onClick={() => void control(job, command)}><Symbol />{commands[command]}</button>
            })}
            {!running && job.migration && job.state !== 'completed' && <button data-job="review" onClick={() => retryMigration(job)}><RotateCcw />重新预检</button>}
          </div>
        </div>
        {job.commands.includes('cancel') && job.id === confirm && <div className="tc-row tc-confirm">
          <p>{job.migration ? '取消后保留已复制的暂存数据，原版本不变。' : job.kind === 'storage' ? '只停止统计，不会移动或删除任何备份。' : '取消将移除这项下载的未完成数据。'}</p>
          <div className="tc-actions"><button onClick={() => setConfirm('')}>保留任务</button>
            <button data-job="confirm-cancel" disabled={!!pending} onClick={() => void control(job, 'cancel')}>确认取消</button></div>
        </div>}
      </article>
    })}
    <small className="tc-foot">保留最近 80 条本机任务，MOD 下载沿用下载管理器的记录。重启后请重新预检中断的迁移，仅复用核验通过的静态文件。</small>
  </section>
}
