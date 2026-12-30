import { Archive, ArrowRight, ArrowUpRight, CheckCircle2, Download, FolderOpen, LoaderCircle, PackageCheck, Pause, Play, RefreshCw, RotateCcw, Search, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { watchWorkshop } from './workshop-tracker'
import type { DownloadCommand, DownloadEntry, DownloadSource, DownloadStatus, DownloadTask, NexusAccess, NexusSsoStatus, WorkshopBrowsePage, WorkshopClient } from '../../shared/mod-download'
import { defaultFilters, WorkshopCover, WorkshopDescription, WorkshopFilters, WorkshopPagination } from './WorkshopBrowse'
import { reviewBatch, reviewUpdate, selectWithDependencies, updateQuery } from '../../shared/mod-download-plan'
import { clearQueueFilter, estimatedTime, filterQueue, queueStates, retryCandidates, sampleTransfer, type QueueFilter, type TransferSample } from './download-queue'
import type { ManagedMod, PackagePlan, PackageDependencies } from '../../shared/mod-package'
import type { FreezeVersionSummary } from '../../shared/types'
import './download-workspace.css'
import { WorkshopUpdates } from './WorkshopUpdates'
import type { NexusPackageReport } from '../../shared/mod-download'
import { NexusPackageReview, NexusRollbackReview, NexusUpgradeReview } from './NexusPackageReview'

type Props = {
  missingMod: string
  target: string
  label: string
  versions: FreezeVersionSummary[]
  changed: () => Promise<void>
  onMods: () => void
  onIncrement: (workshopId?: string) => void
}
type Change = { mod: ManagedMod; action: 'rollback' | 'uninstall' }

const sources: Record<DownloadSource, { name: string; hint: string; detail: string }> = {
  GitHub: {
    name: 'GitHub',
    hint: '关键词、owner/repo 或 Release 链接',
    detail: '仅下载公开 Release 中不超过 512 MiB 的 ZIP 附件。检索结果未经人工审核，请先核对作者和来源。'
  },
  Steam: {
    name: 'Steam 创意工坊',
    hint: '工坊号、详情页链接或关键词，留空看热门',
    detail: '搜索会向 Steam 提交关键词和筛选条件。版本标签由作者填写。'
  },
  Nexus: {
    name: 'Nexus Mods',
    hint: '项目号、Project Zomboid 模组页或关键词',
    detail: '公开检索无需登录。仅支持作者允许管理器下载且通过平台检查的 ZIP，其他文件可在官网获取。'
  }
}
const size = (n: number) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB'
const date = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const errorText = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const origin = (task: DownloadTask) => task.source === 'Nexus' ? 'Nexus Mods · ' + task.repositoryId : task.repository ?? '本地导入'
const inProgress = (t: DownloadTask) => ['queued', 'downloading', 'verifying'].includes(t.status)
const rootKey = (root: string) => root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const filePage = (row: DownloadEntry | DownloadTask) =>
  'https://www.nexusmods.com/projectzomboid/mods/' + row.repositoryId + '?tab=files&file_id=' + row.assetId
const secondsNow = () => Math.floor(Date.now() / 1000)
const expiredNxm = (row: DownloadEntry, now: number) => row.nexusDownload === 'granted' && (row.nexusExpiresAt ?? 0) <= now
const countdown = (seconds: number) => Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
const installHint = '请在版本管理中切换到本库的完整冻结版，再预览安装。'

function DownloadRow({ task, disabled, installable, inspect, control, recover, rate, checkNexus }: {
  checkNexus(): void
  task: DownloadTask; disabled: boolean; installable: boolean; inspect: () => void; control: (command: DownloadCommand) => void
  recover(): void; rate?: number | null
}) {
  const { status, total, received } = task
  const finished = status === 'completed'
  const pending = status === 'paused' || inProgress(task)
  const progress = total ? Math.min(100, Math.floor(received / total * 100)) + '%' : '…'
  return <div className="dl-record" data-queue-id={task.id}>
    <div className="dl-item">
      <div><b>{task.name}</b>
        <small>{origin(task)}{task.version && ' · ' + task.version} · {size(received)}{(pending || status === 'failed') && total ? ' / ' + size(total) : ''} · {date(task.createdAt)}</small>
        {status === 'downloading' && !!rate && <small className="dl-speed" data-download="rate">
          {size(rate)}/秒{total && received < total ? ' · ' + estimatedTime(total - received, rate) : ''}
        </small>}
      </div>
      <span className={'dl-status ' + status}>{finished && <CheckCircle2 />}{queueStates[status]}{pending && ' · ' + progress}</span>
      <div className="dl-actions">
        {finished && task.source === 'Nexus' && <button className="la-link" disabled={disabled}
          data-download="nexus-check-package" onClick={checkNexus}>核对标准包</button>}
        {finished && <button className="la-filter" disabled={disabled || !installable} data-download="preview"
          title={installable ? undefined : installHint} onClick={inspect}><PackageCheck />预览安装</button>}
        {task.source === 'Local' && status === 'failed' && <button className="la-link" disabled={disabled} onClick={recover}><FolderOpen />重新选择 ZIP</button>}
        {task.source === 'Nexus' && (status === 'failed' || status === 'paused') &&
          <button className="la-link" data-download="nexus-recover" disabled={disabled} onClick={recover}>
            {task.nexusRequired === 'connect' ? '连接 Nexus 后继续' : task.nexusRequired === 'confirm' ? '重新确认此文件' : '核对 Nexus 授权'}
          </button>}
        {task.source !== 'Local' && <>
          {(status === 'queued' || status === 'downloading') && <button className="la-link" disabled={disabled} onClick={() => control('pause')}><Pause />暂停</button>}
          {status === 'paused' && !task.nexusRequired && <button className="la-link" disabled={disabled} onClick={() => control('resume')}><Play />继续</button>}
          {status === 'failed' && !task.nexusRequired && <button className="la-link" data-download="retry" disabled={disabled} onClick={() => control('retry')}><RefreshCw />重试</button>}
          {!finished && status !== 'cancelled' && status !== 'verifying' && <button className="la-link" disabled={disabled} onClick={() => control('cancel')}><X />取消</button>}
        </>}
      </div>
    </div>
    {pending && <progress aria-label={task.name + ' 下载进度'} max={total || 1} value={total ? received : undefined} />}
    {task.error && <p className={status === 'failed' ? 'bad' : 'caution'}>{task.error}</p>}
    {task.sha256 && finished && <details><summary>查看 SHA-256</summary><code>{task.sha256}</code></details>}
  </div>
}

function InstallPreview({ plan, label, busy, dismiss, install, dependencies, lookup, prepare, inspect, migrate }: {
  plan: PackagePlan; label: string; busy: boolean; dismiss: () => void; install: (ids: string[], trusted: boolean) => void
  dependencies?: PackageDependencies
  lookup(): void
  prepare(id: string): void
  inspect(task: DownloadTask): void
  migrate(id: string): void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [trusted, setTrusted] = useState(false)
  const [checked, setChecked] = useState<{ ids: string[]; issue: string | null }>()
  useEffect(() => {
    if (!selected.length) return
    let active = true
    void window.vault.packages.selection(plan.token, selected).then(
      issue => { if (active) setChecked({ ids: selected, issue }) },
      error => { if (active) setChecked({ ids: selected, issue: errorText(error) }) }
    )
    return () => { active = false }
  }, [selected, plan.token])
  const checking = selected.length > 0 && checked?.ids !== selected
  const issue = checked?.ids === selected ? checked.issue : null
  const choices = plan.items.filter(item => selected.includes(item.id))
  const required = [...new Set(choices.flatMap(item => item.bundled))].filter(id => !choices.some(choice => choice.modId === id))
  const missing = [...new Set(plan.items.flatMap(item => item.missing))]
  return <article className="la-card dl-plan" data-download="plan">
    <div className="la-split"><div className="la-head"><ShieldCheck /><h2>安装预览</h2></div>
      <button className="la-link" onClick={dismiss} disabled={busy}><X />取消预览</button></div>
    <div className="dl-context"><div><small>安装包</small><b>{plan.task.name}</b>
      <small>{origin(plan.task)}{plan.task.version && ' · ' + plan.task.version}</small></div>
      <div><small>写入目标</small><b>{label}</b></div>
      <div><small>已选内容</small><b>{choices.length} 项 · {size(choices.reduce((sum, choice) => sum + choice.bytes, 0))}</b></div></div>
    {plan.task.sha256 && <details><summary>核对 SHA-256 和目标目录</summary><code>{plan.task.sha256}</code><code>{plan.target}</code></details>}
    <NexusUpgradeReview plan={plan} />
    {plan.warnings.map((warning, index) => <p className="caution" key={index}>{warning}</p>)}
    {plan.items.some(item => item.bundled.length) && <p>勾选 MOD 时一并选中包内必需的新增依赖。请核对后确认安装。</p>}
    <div className="dl-scroll">
      {plan.items.map(item => <label className="dl-check" key={item.id}>
        <input type="checkbox" disabled={busy || !!item.blocker} checked={selected.includes(item.id)}
          onChange={e => { setTrusted(false); setSelected(e.target.checked ? selectWithDependencies(plan.items, selected, item.id) : selected.filter(id => id !== item.id)) }} />
        <div><b>{item.name}</b>
          <small>{[item.modId, item.files + ' 个文件', size(item.bytes)].filter(Boolean).join(' · ')}</small>
          {!!item.requires.length && <small>依赖 {item.requires.join('、')}</small>}
          {item.blocker ? <small className="bad">{item.blocker}</small> : item.update
            ? <small className="caution">更新现有安装 · {item.update.task.version ?? item.update.task.name} → {plan.task.version ?? plan.task.name}</small>
            : <small className="ok">新增安装</small>}
        </div>
      </label>)}
    </div>
    {!plan.items.length && <p>未发现可安装的 MOD。</p>}
    {!!missing.length && <section className="dl-missing" data-download="dependencies">
      <div className="la-split">
        <h3>缺少 {missing.length} 项依赖</h3>
        <button className="la-filter" data-download="find-dependencies" disabled={busy} onClick={lookup}>
          <Search />查找本机依赖</button>
      </div>
      <p>按本版可用的 Mod ID 核对工坊缓存和已完成的 ZIP。候选包需分别预览，补齐后请重新预览当前包。</p>
      {dependencies?.notes.map(note => <p className="caution" key={note}>{note}</p>)}
      {!!dependencies?.skippedArchives && <p className="caution">{dependencies.skippedArchives} 个 ZIP 超过本次扫描范围或未通过校验，可单独预览。</p>}
      <div className="dl-scroll">
        {missing.map(id => {
          const matches = dependencies?.matches.filter(dep => dep.modId === id)
          return <div className="dl-record" key={id}>
            <div className="la-split"><b>{id}</b>
              <button className="la-link" disabled={busy} onClick={() => prepare(id)}>填入检索框</button>
            </div>
            {matches && !matches.length && <small>本次未找到匹配项。可在官方页面确认来源后获取。</small>}
            {matches && matches.length > 1 && <small className="caution">发现多个来源，请先确认要使用的版本。</small>}
            {matches?.map(({ name, origin }) => origin.source === 'Steam' ?
              <div className="dl-item" key={origin.workshopId}><div>{name} · 工坊 {origin.workshopId}</div>
                <button className="la-filter" disabled={busy} data-download="dependency-workshop" onClick={() => migrate(origin.workshopId)}>预览迁入</button></div>
              : <div className="dl-item" key={origin.task.id}><div>{name} · {origin.task.name}</div>
                <button className="la-filter" disabled={busy} data-download="dependency-zip" onClick={() => inspect(origin.task)}>预览依赖包</button></div>)}
          </div>
        })}
      </div>
    </section>}
    {!!required.length && <p className="caution">请同时勾选所需依赖 {required.join('、')}</p>}
    {!required.length && checking && <p role="status">正在核对已选项目的依赖与顺序…</p>}
    {!required.length && issue && <p role="alert" className="bad" data-download="selection-issue">{issue}</p>}
    {!!plan.luaFiles && <label className="la-accept"><input type="checkbox" data-download="trust" disabled={busy || !selected.length} checked={trusted} onChange={e => setTrusted(e.target.checked)} />
      包内含 {plan.luaFiles} 个 Lua 文件，游戏可能执行其中的代码。我已核对来源并信任此包。</label>}
    <div className="la-row">
      <button className="la-main" data-download="apply" disabled={busy || !choices.length || !!required.length || checking || !!issue || (plan.luaFiles > 0 && !trusted)}
        onClick={() => install(selected, trusted)}><PackageCheck />{choices.some(item => item.update) ? '确认安装与更新' : '确认安装'} {selected.length} 项</button>
      <span>请先退出游戏。安装后需在 MOD 中心单独启用。</span>
    </div>
  </article>
}

export function DownloadWorkspace(props: Props) {
  return <DownloadPanel key={props.target} {...props} />
}

const clientLabels: Record<WorkshopClient, string> = {
  'not-running': '未发现 Steam 客户端进程',
  unassigned: '客户端未显示活跃用户',
  assigned: '客户端有活跃用户标记，在线授权未核实',
  unknown: '无法确认客户端用户状态'
}

type Tracking = { id: string; until: number }

function WorkshopTracker({ tracking, stop, update }: {
  tracking: Tracking
  stop: (tracking: Tracking) => void
  update: (item: DownloadEntry) => void
}) {
  const [last, setLast] = useState('')
  const [pending, setPending] = useState(false)
  const tracker = useRef<ReturnType<typeof watchWorkshop> | null>(null)
  useLayoutEffect(() => {
    const current = watchWorkshop({
      ...tracking,
      refresh: id => window.vault.downloads.workshopRefresh(id),
      pending: setPending,
      update: item => {
        update(item)
        setLast('已检查 ' + new Date().toLocaleTimeString())
      },
      failed: () => setLast('复查失败，仍显示上次结果，请重新检索'),
      expired: () => stop(tracking)
    })
    tracker.current = current
    window.addEventListener('focus', current.check)
    return () => {
      current.dispose()
      window.removeEventListener('focus', current.check)
    }
  }, [tracking, stop, update])
  return <div className="dl-actions dl-steam" data-download="tracking">
    <small>每 5 秒复查 · 最长 10 分钟　{last}</small>
    <button className="la-link" data-download="refresh-local" disabled={pending} onClick={() => void tracker.current?.check()}>立即复查</button>
    <button className="la-link" data-download="stop-tracking" onClick={() => { tracker.current?.dispose(); stop(tracking) }}>停止跟踪</button>
  </div>
}

function DownloadPanel({ missingMod, target, label, versions, changed, onMods, onIncrement }: Props) {
  const canInstall = !!target && target !== 'Steam' && versions.some(version => version.isActive && version.origin === 'Managed' &&
    version.isHealthy && (version.storageMode === 'FullCopy' || version.storageMode === 'Deduplicated') && rootKey(version.freezeRoot) === rootKey(target))
  const [source, setSource] = useState<DownloadSource>('Steam')
  const [access, setAccess] = useState<NexusAccess>('unconfigured')
  const [sso, setSso] = useState<NexusSsoStatus>('unavailable')
  const startedSso = useRef(false)
  const [checkingNexus, setCheckingNexus] = useState(false)
  const startedCheck = useRef(false)
  const accountRevision = useRef(0)
  const keyInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let disposed = false
    const revision = ++accountRevision.current
    if (source === 'Nexus') void Promise.all([window.vault.downloads.nexusStatus(), window.vault.downloads.nexusSsoStatus()])
      .then(([status, login]) => {
        if (!disposed && revision === accountRevision.current) { setAccess(status); setSso(login) }
      }, () => { if (!disposed) setError('无法读取 Nexus 会话。') })
    return () => {
      disposed = true
      accountRevision.current++
      if (startedSso.current) void window.vault.downloads.cancelNexusSso().catch(() => undefined)
      if (startedCheck.current) void window.vault.downloads.cancelNexusCheck().catch(() => undefined)
    }
  }, [source])
  const [query, setQuery] = useState(missingMod)
  const [results, setResults] = useState<DownloadEntry[]>()
  const [selectedNexus, setSelectedNexus] = useState<string>()
  const [nxmError, setNxmError] = useState('')
  const [now, setNow] = useState(secondsNow)
  const nexusPanel = useRef<HTMLDivElement>(null)
  const nexusForm = useRef<HTMLDetailsElement>(null)
  const nexusFile = results?.find(row => row.id === selectedNexus && row.nexusDownload)
  const lastExpiry = results?.reduce((last, row) => Math.max(last, row.nexusExpiresAt ?? 0), 0) ?? 0
  useEffect(() => {
    if (!lastExpiry) return
    setNow(secondsNow())
    const timer = window.setInterval(() => {
      const time = secondsNow()
      setNow(time)
      if (time >= lastExpiry) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [lastExpiry])
  const [filters, setFilters] = useState(defaultFilters)
  const [page, setPage] = useState<Omit<WorkshopBrowsePage, 'items'>>()
  const detailQuery = /^\d+$/.test(query.trim()) || /[:/\\]/.test(query)
  const [tracking, setTracking] = useState<Tracking>()
  const startTracking = (id: string) => setTracking({ id, until: Date.now() + 600_000 })
  const stopTracking = useCallback((current: Tracking) => setTracking(prev => prev === current ? undefined : prev), [])
  const refreshRow = useCallback((item: DownloadEntry) => {
    setResults(rows => rows?.map(row => row.id === item.id ? { ...item, workshopPreview: row.workshopPreview } : row))
  }, [])
  const clearResults = () => {
    setPage(undefined); setResults(undefined); setTracking(undefined)
    setSelectedNexus(undefined); setNxmError('')
  }
  const [tasks, setTasks] = useState<DownloadTask[]>([])
  const [queueFilter, setQueueFilter] = useState(clearQueueFilter)
  const [transfer, setTransfer] = useState<TransferSample>()
  const [retryPreview, setRetryPreview] = useState<DownloadTask[]>()
  const queue = filterQueue(tasks, queueFilter)
  const retries = retryCandidates(queue.rows, tasks)
  const filterTasks = (next: QueueFilter) => { setQueueFilter(next); setRetryPreview(undefined) }
  const [installed, setInstalled] = useState<ManagedMod[]>([])
  const [plan, setPlan] = useState<PackagePlan>()
  const [reviewed, setReviewed] = useState<{ task: DownloadTask; report: NexusPackageReport }>()
  const [dependencies, setDependencies] = useState<PackageDependencies>()
  const [checks, setChecks] = useState<Awaited<ReturnType<typeof reviewBatch>>>()
  const [change, setChange] = useState<Change>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [taskError, setTaskError] = useState('')
  const [installedFirst, setInstalledFirst] = useState(false)
  const lease = useRef(false)
  const pending = useRef(0)
  const historyRequest = useRef(0)
  const top = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const reveal = (node: HTMLElement | null) => window.requestAnimationFrame(() => node?.scrollIntoView({ block: 'start' }))
  const readTasks = useCallback(async () => {
    const seq = ++pending.current
    try {
      const rows = await window.vault.downloads.list()
      if (pending.current === seq) {
        const now = performance.now()
        setTransfer(previous => sampleTransfer(rows, now, previous))
        setTasks(rows)
        setTaskError('')
      }
    } catch (e) { if (pending.current === seq) setTaskError(errorText(e)) }
  }, [])
  const readInstalled = useCallback(async () => {
    if (!canInstall) return
    const seq = ++historyRequest.current
    try {
      const rows = await window.vault.packages.installed(target)
      if (seq === historyRequest.current) { setInstalled(rows); setHistoryError('') }
    } catch (e) {
      if (seq === historyRequest.current) { setInstalled([]); setHistoryError(errorText(e)) }
    }
  }, [canInstall, target])
  useEffect(() => {
    const timer = window.setTimeout(() => { void readTasks(); void readInstalled() }, 0)
    return () => { window.clearTimeout(timer); pending.current++; historyRequest.current++ }
  }, [readTasks, readInstalled])
  const polling = tasks.some(inProgress)
  // A background file check can revoke a previously valid account. Ask the
  // main process for the current in-memory status only, never the key.
  useEffect(() => {
    if (source !== 'Nexus' || access === 'unconfigured' || busy) return
    let disposed = false
    const revision = accountRevision.current
    void window.vault.downloads.nexusStatus().then(status => {
      if (disposed || accountRevision.current !== revision || status === access) return
      setAccess(status)
      if (status !== 'unconfigured') {
        if (status === 'standard') {
          setResults(rows => rows?.map(row => row.nexusDownload === 'premium'
            ? { ...row, nexusDownload: 'confirm', canDownload: false, detail: '请在官网重新确认下载。' }
            : row))
        }
        void readTasks()
        return
      }
      setResults(undefined)
      setSelectedNexus(undefined)
      setNxmError('')
      setNotice('')
      setError('Nexus 账号授权已失效，请重新连接并逐项核对暂停的文件。')
      void readTasks()
    }, () => { if (!disposed) setError('无法读取 Nexus 会话。') })
    return () => { disposed = true }
  }, [source, access, busy, tasks, readTasks])
  useEffect(() => {
    if (!polling) return
    let disposed = false
    const tick = async () => {
      await readTasks()
      if (!disposed) timer = window.setTimeout(tick, 1000)
    }
    let timer = window.setTimeout(tick, 1000)
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [polling, readTasks])

  const run = async (title: string, operation: () => Promise<void>) => {
    if (lease.current) return
    lease.current = true
    setBusy(title)
    setNotice('')
    setError('')
    try { await operation() }
    catch (e) { setError(errorText(e)); reveal(actions.current) }
    finally { setBusy(''); lease.current = false }
  }
  const reset = () => { setChange(undefined); setPlan(undefined); setReviewed(undefined); setDependencies(undefined); setRetryPreview(undefined) }
  const search = (text: string, previous?: DownloadTask) => run('正在检索来源…', async () => {
    reset()
    const platform = previous && previous.source !== 'Local' ? previous.source : source
    setSource(platform)
    setQuery(text)
    clearResults()
    const rows = await window.vault.downloads.search(platform, text)
    if (previous) setNotice(reviewUpdate(previous, rows).note)
    setResults(rows)
    reveal(top.current)
  })
  const browseTitle = '正在读取 Steam 公开工坊…'
  const browsing = useRef<{ requestId: string; stop(): void } | null>(null)
  const cancelBrowse = useCallback(() => {
    const current = browsing.current
    if (!current) return
    browsing.current = null
    current.stop()
    void window.vault.downloads.cancelWorkshopBrowse(current.requestId).catch(() => undefined)
  }, [])
  useLayoutEffect(() => cancelBrowse, [cancelBrowse])
  const browse = (page: number) => run(browseTitle, async () => {
    reset()
    clearResults()
    const requestId = crypto.randomUUID()
    const cancelled = new Promise<null>(resolve => {
      browsing.current = { requestId, stop: () => resolve(null) }
    })
    try {
      const response = await Promise.race([window.vault.downloads.workshopBrowse({ ...filters, query, page }, requestId), cancelled])
      if (!response || browsing.current?.requestId !== requestId) return
      const { items, ...metadata } = response
      setPage(metadata)
      setResults(items)
    } catch (error) {
      if (browsing.current?.requestId === requestId) throw error
    } finally { if (browsing.current?.requestId === requestId) browsing.current = null }
  })
  const verify = (row: DownloadEntry) => run('正在核对工坊项目与本机记录…', async () => {
    const [checked] = await window.vault.downloads.search('Steam', row.workshopId!)
    if (!checked || checked.workshopId !== row.workshopId) throw new Error('未能核对工坊项目号。')
    if (row.workshopPreview) {
      checked.workshopPreview = checked.workshopPreview
        ? { ...checked.workshopPreview, author: row.workshopPreview.author } : row.workshopPreview
      if (!checked.workshopVerified) checked.title = row.title
    }
    setResults(rows => rows?.map(entry => entry.id === row.id ? checked : entry))
    setTracking(prev => prev?.id === row.id ? { ...prev, id: checked.id } : prev)
  })
  const open = (row: DownloadEntry) => run('正在打开官方页面…', async () => {
    if (await window.vault.downloads.open(row.id) === false) return
    if (row.workshopId) startTracking(row.id)
  })
  const checkUpdates = () => run('正在核对 GitHub 与 Nexus 来源…', async () => {
    const start = checks && checks.checked < checks.total ? checks.checked : 0
    const next = await reviewBatch(installed, start, (source, query) => window.vault.downloads.search(source, query))
    setChecks({ ...next, reviews: { ...(start ? checks?.reviews : {}), ...next.reviews } })
  })
  const workshop = (all = false, localQuery = '') => run('正在读取本机工坊清单…', async () => {
    reset()
    clearResults()
    setQuery(localQuery)
    const keyword = localQuery.trim().toLowerCase()
    const items = keyword && !detailQuery
      ? (await window.vault.downloads.search('Steam', keyword)).filter(row => row.workshopId)
      : (await window.vault.downloads.workshop(all)).filter(row => !keyword || [row.title, row.workshopId, ...(row.modIds ?? [])]
        .some(value => value?.toLowerCase().includes(keyword)))
    setResults(items)
    const ready = items.filter(item => item.workshopState === 'installed').length
    const stale = items.filter(item => item.workshopState === 'needs-update').length
    setNotice('本机匹配 ' + items.length + ' 项 · 已安装 ' + ready + ' · 待更新 ' + stale + ' · 待核对 ' + (items.length - ready - stale))
  })
  const loadNexusFile = async (row: DownloadEntry | DownloadTask) => {
    const page = filePage(row)
    setQuery(page)
    const rows = await window.vault.downloads.search('Nexus', page)
    setResults(rows)
    const file = rows.find(item => item.nexusDownload && item.repositoryId === row.repositoryId && item.assetId === row.assetId)
    if (!file) return
    if (file.version !== row.version || file.bytes !== ('total' in row ? row.total : row.bytes)) {
      throw new Error('原文件的版本或大小发生变化，请先核对新的检索结果。')
    }
    setSelectedNexus(file.id)
    reveal(nexusPanel.current)
  }
  const connected = async (next: NexusAccess) => {
    setAccess(next)
    reset()
    clearResults()
    setNotice('已连接 Nexus，授权仅在本次启动器运行期间有效。')
    await readTasks()
    if (nexusFile) await loadNexusFile(nexusFile)
    else if (results?.length) {
      setResults(await window.vault.downloads.search('Nexus', query))
    }
  }
  const login = () => run('等待你在 Nexus 官网授权…', async () => {
    accountRevision.current++
    startedSso.current = true
    setSso('waiting')
    try {
      await connected(await window.vault.downloads.connectNexusSso())
    } finally { setSso('ready'); startedSso.current = false }
  })
  const cancelLogin = async () => {
    try { await window.vault.downloads.cancelNexusSso(); setSso('ready') }
    catch { setError('无法取消 Nexus 授权，请稍后重试。') }
  }
  const validateSession = async (request: () => Promise<NexusAccess>) => {
    const revision = ++accountRevision.current
    startedCheck.current = true
    setCheckingNexus(true)
    try {
      const next = await request()
      if (revision === accountRevision.current) return next
    } catch (e) {
      if (revision !== accountRevision.current) return
      if (errorText(e).includes('已取消')) { setNotice('已取消本次 Nexus 授权核对。'); return }
      throw e
    } finally { startedCheck.current = false; setCheckingNexus(false) }
  }
  const cancelCheck = async () => {
    try { await window.vault.downloads.cancelNexusCheck() }
    catch { setError('无法取消授权核对，请稍后重试。') }
  }
  const manageKeys = () => run('正在打开 Nexus 账户设置…', async () => {
    if (keyInput.current) keyInput.current.value = ''
    await window.vault.downloads.openNexusKeys()
    setNotice('请在 Nexus 官网的 API Access 页面管理个人密钥。')
  })
  const connect = () => run('正在向 Nexus 验证本次授权…', async () => {
    const input = keyInput.current
    if (!input) return
    const key = input.value.trim()
    input.value = ''
    const next = await validateSession(() => window.vault.downloads.connectNexus(key))
    if (next) await connected(next)
  })
  const recheck = () => run('正在向 Nexus 核对账号权限…', async () => {
    const next = await validateSession(() => window.vault.downloads.recheckNexus())
    if (!next) return
    setAccess(next)
    if (next !== access) {
      clearResults()
      setNotice(next === 'premium' ? '权限已更新为 Premium，请重新检索文件。暂停的任务仍需手动继续。'
        : '权限已变为普通账号。请重新检索并在官网逐个确认文件，再继续暂停的任务。')
    } else setNotice('已核对本次授权，账号权限没有变化。')
    await readTasks()
  })
  const disconnect = () => run('正在断开 Nexus…', async () => {
    accountRevision.current++
    await window.vault.downloads.disconnectNexus()
    setAccess('unconfigured')
    clearResults()
    reset()
    await readTasks()
    setNotice('本次授权已清除，等待和下载中的 Nexus 任务已暂停。')
  })
  const selectNexus = (row: DownloadEntry) => {
    setSelectedNexus(row.id)
    setNxmError('')
    setError('')
    setNotice('')
    if (row.nexusDownload === 'connect' && nexusForm.current) nexusForm.current.open = true
    reveal(nexusPanel.current)
    if (row.nexusDownload === 'confirm' || expiredNxm(row, now)) void open(row)
  }
  const readLink = () => run('正在核对 NXM 文件授权…', async () => {
    reset()
    setNxmError('')
    try {
      const rows = await window.vault.downloads.nexusLink(nexusFile?.id)
      const [file] = rows
      if (rows.length !== 1 || !file?.canDownload) throw new Error('此文件不支持管理器下载，请到官网重新选择。')
      setQuery(filePage(file))
      setResults(rows)
      setSelectedNexus(file.id)
      setNow(secondsNow())
      await readTasks()
    } catch (e) { setNxmError(errorText(e)) }
    reveal(nexusPanel.current)
  })
  const showTasks = async () => {
    setInstalledFirst(false)
    await readTasks()
    reveal(actions.current)
  }
  const start = (id?: string, resumeId?: string) => run(id ? '正在创建下载任务…' : '正在选择并校验本地 ZIP…', async () => {
    reset()
    try {
      let task = id ? await window.vault.downloads.start(id) : await window.vault.downloads.importZip()
      if (resumeId && task?.id === resumeId && task.status === 'paused') {
        task = await window.vault.downloads.control(task.id, 'resume')
      }
      if (task) {
        filterTasks(clearQueueFilter)
        setNotice(task.name + ' · ' + (task.status === 'paused' ? '此附件已有暂停的任务，可在列表中继续。'
          : !id ? '已导入隔离目录。' + (canInstall ? '请选择预览安装。' : installHint)
          : task.status === 'completed' ? '已复核缓存包的 SHA-256。' + (canInstall ? '可直接预览安装。' : installHint)
          : '已加入下载队列，同一附件只下载一次。'))
      }
    } finally { await showTasks() }
  })
  const control = (id: string, command: DownloadCommand) => run('正在更新任务…', async () => {
    setRetryPreview(undefined)
    try {
      const result = await window.vault.downloads.control(id, command)
      if (command === 'retry' || command === 'resume') {
        if (result.id !== id) setNotice('保留原文件，已在独立目录重新下载 ' + result.name)
        if (queueFilter.status) filterTasks({ ...queueFilter, status: '' })
      }
    } finally { await readTasks() }
  })
  const retryFailed = () => run('正在将已确认的任务重新排队…', async () => {
    if (!retryPreview) return
    const batch = retryPreview
    setRetryPreview(undefined)
    const live = await window.vault.downloads.list()
    const eligible = retryCandidates(filterQueue(live, queueFilter).rows, live)
    if (batch.some(task => !eligible.some(row => row.id === task.id))) {
      await readTasks()
      throw new Error('任务已变化，请刷新后重新核对重试列表。')
    }
    const failed: string[] = []
    for (const task of batch) {
      try { await window.vault.downloads.control(task.id, 'retry') }
      catch (error) { failed.push(task.name + ' · ' + errorText(error)) }
    }
    await readTasks()
    if (failed.length) setError(failed.join('\n'))
    if (batch.length > failed.length) {
      setNotice('已重新排队 ' + (batch.length - failed.length) + ' 项，完成后仍需单独预览安装。')
      filterTasks({ ...queueFilter, status: '' })
    }
    reveal(actions.current)
  })
  const recover = (task: DownloadTask) => {
    if (task.source === 'Local') return void start()
    if (task.source !== 'Nexus') return
    void run('正在重新核对 Nexus 原文件…', async () => {
      reset()
      clearResults()
      setSource('Nexus')
      reveal(top.current)
      await loadNexusFile(task)
      if (task.nexusRequired === 'connect' && nexusForm.current) nexusForm.current.open = true
    })
  }
  const checkNexus = (task: DownloadTask) => run('正在核对本地 Nexus 包和清单…', async () => {
    reset()
    const active = canInstall ? versions.find(v => v.isActive && rootKey(v.freezeRoot) === rootKey(target)) : undefined
    const version = [active?.fullVersion, active?.version].find(v => v && /^\d{2}(?:\.\d{1,3}){0,2}$/.test(v))
    const report = await window.vault.downloads.nexusPackage(task.id, version)
    if (report.taskId !== task.id || report.sha256 !== task.sha256) throw new Error('下载任务已变化，请刷新队列。')
    setReviewed({ task, report })
    reveal(actions.current)
  })
  const inspect = (task: DownloadTask) => run('正在检查 ZIP 结构、内容与目标版本…', async () => {
    reset()
    setPlan(await window.vault.packages.inspect(target, task.id))
    reveal(actions.current)
  })
  const handleChange = async (message: string, receipt: string) => {
    setChecks(undefined)
    setNotice(message + '\n' + receipt)
    setInstalledFirst(true)
    reset()
    await readInstalled()
    await changed()
    reveal(actions.current)
  }
  const install = (ids: string[], trusted: boolean) => run('正在重新校验并安装…', async () => {
    if (!plan) return
    setPlan(undefined)
    const result = await window.vault.packages.install(target, plan.token, ids, trusted)
    await handleChange(result.message, result.receiptPath)
  })
  const confirm = () => run('正在核对文件并更新安装记录…', async () => {
    if (!change) return
    setChange(undefined)
    const result = await window.vault.packages.change(target, change.mod.id, change.action)
    await handleChange(result.message, result.receiptPath)
  })
  return <div className="launch-space dl-workspace" data-workspace="downloads" ref={top}>
    <section className="page-heading enter"><div><span className="eyebrow">MOD DOWNLOADS</span><h1>MOD 下载管理器</h1>
      <p>当前版本 · {label}</p>
      {!canInstall && <p className="caution">可下载或导入 ZIP。{installHint}</p>}
    </div><button className="secondary-button" data-download="import" disabled={!!busy} onClick={() => void start()}><FolderOpen />导入 ZIP</button>
    </section>
    <article className="la-card dl-browser">
      <div className="dl-actions" role="group" aria-label="下载来源">
        {(['Steam', 'Nexus', 'GitHub'] as const).map(name => <button key={name} data-source={name}
          className="la-filter" disabled={!!busy} aria-pressed={source === name}
          onClick={() => { reset(); setSource(name); clearResults(); setQuery(missingMod); setNotice(''); setError('') }}>{sources[name].name}</button>)}
      </div>
      <form className="dl-form" onSubmit={e => { e.preventDefault(); void (source === 'Steam' && !detailQuery ? browse(1) : search(query)) }}>
        <input type="search" disabled={!!busy} value={query} onChange={e => {
          clearResults()
          setNotice(''); setError('')
          if (/^nxm:/i.test(e.target.value.trim())) { setQuery(''); setError('请用 Nexus 的“读取剪贴板 NXM”按钮。'); return }
          setQuery(e.target.value)
        }}
          maxLength={512} placeholder={sources[source].hint} aria-label={sources[source].hint} />
        <button type="submit" className="la-main" data-download="search" disabled={!!busy || (source === 'GitHub' && !query.trim())}>
          <Search />{source !== 'Steam' ? '检索' : detailQuery ? '核对详情' : query.trim() ? '搜索工坊' : '浏览工坊'}
        </button>
        {source === 'Steam' && <button type="button" className="la-filter" data-download="workshop" disabled={!!busy}
          onClick={() => void workshop(false, query)}>{query.trim() ? '仅查本机' : '本机已安装'}</button>}
      </form>
      {source === 'Steam' && <WorkshopFilters filters={filters} disabled={!!busy || detailQuery} change={value => {
        clearResults(); setFilters(value); setNotice(''); setError('')
      }} />}
      <p>{source === 'Steam' && detailQuery ? '按工坊号核对游戏归属和本机记录，忽略列表筛选条件。' : sources[source].detail}
        {source === 'Steam' && <span data-download="steam-session">订阅和退订需在 Steam 确认，可能影响其他版本。</span>}
      </p>
      {source === 'Steam' && <div className="dl-workshop-tools">
        <WorkshopUpdates disabled={!!busy} inspect={id => void search(id)} />
        <div className="dl-actions">
          <button type="button" className="la-link" disabled={!!busy} data-download="workshop-audit" onClick={() => void workshop(true)}
            title="查看全部本机记录，包括未安装完成的项目"><RefreshCw />复查全部本机记录</button>
          <button className="la-link" onClick={() => onIncrement()} disabled={!!busy}>迁入已安装的工坊 MOD <ArrowRight /></button>
        </div>
      </div>}
      {source === 'Nexus' && <div className="dl-nexus" data-download="nexus" ref={nexusPanel}>
        {nexusFile && <div className="dl-nexus-file" data-download="nexus-file">
          <div><b>{nexusFile.title}</b>
            <small>项目 {nexusFile.repositoryId} · 文件 {nexusFile.assetId} · 版本 {nexusFile.version} · {size(nexusFile.bytes!)}</small>
          </div>
          <button type="button" className="la-link" data-download="nexus-clear" disabled={!!busy}
            onClick={() => { setSelectedNexus(undefined); setNxmError('') }}>取消选择</button>
        </div>}
        {access === 'unconfigured' ? <>
          <div className="dl-actions" data-download="sso" data-state={sso}>
            {sso === 'unavailable' ? <span>本版尚未配置官方应用登录。可用个人 API Key 连接，或在官网下载 ZIP 后导入。</span>
              : sso === 'waiting' ? <><span>请在 Nexus 官方页面完成授权，三分钟内有效。</span>
                <button className="la-link" data-download="cancel-sso" onClick={() => void cancelLogin()}>取消登录</button></>
                : <button className="la-filter" data-download="start-sso" disabled={!!busy} onClick={() => void login()}>
                  通过 Nexus 官网登录 <ArrowUpRight /></button>}
          </div>
          <details ref={nexusForm} onToggle={e => { if (!e.currentTarget.open && keyInput.current) keyInput.current.value = '' }}>
          <summary>使用临时个人授权 · 可选</summary>
          <p>个人密钥只发送给 Nexus，启动器不会保存。退出启动器后需重新连接。</p>
          <div className="dl-actions">
            <button className="la-link" data-download="nexus-keys" disabled={!!busy} onClick={() => void manageKeys()}>
              管理个人 API Key <ArrowUpRight /></button>
            <small>在官网 API Access 中找到 Personal API Key，仅在下方输入。</small>
          </div>
          <div className="dl-form">
            <input type="password" ref={keyInput} autoComplete="off" spellCheck={false} maxLength={1024} aria-label="Nexus 个人 API Key" placeholder="个人 API Key" disabled={!!busy}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void connect() } }} />
            <button className="la-filter" data-download="nexus-connect" disabled={!!busy} onClick={() => void connect()}>验证并连接</button>
          </div>
          </details>
        </> : <>
          <div className="dl-actions">
            <b>{access === 'premium' ? 'Nexus Premium' : 'Nexus 普通账号'} · 已连接</b>
            <button className="la-link" data-download="nexus-review" disabled={!!busy} onClick={() => void recheck()}>重新核对授权</button>
            <button className="la-link" data-download="nexus-keys" disabled={!!busy} onClick={() => void manageKeys()}>管理个人 API Key <ArrowUpRight /></button>
            <button className="la-link" data-download="nexus-disconnect" disabled={!!busy} onClick={() => void disconnect()}>断开并清除授权</button>
          </div>
          {nexusFile && access === 'standard' && (nexusFile.nexusDownload === 'confirm' || expiredNxm(nexusFile, now)) ?
            <ol className="dl-nexus-steps" data-download="nexus-guide">
              <li><button className="la-link" data-download="nexus-open" disabled={!!busy} onClick={() => void open(nexusFile)}>
                打开此文件的官网页面 <ArrowUpRight /></button> 用同一账号选择 Mod Manager Download，按网页提示选择 Slow Download。</li>
              <li>在下载页右键 Start download manually，复制链接地址。若没有 NXM 链接，可手动下载 ZIP 后导入。</li>
              <li>回到启动器读取链接，核对文件后再点下载。</li>
            </ol>
            : <p>{nexusFile?.canDownload ? '文件已核对，请在下方确认下载。排队期间授权过期或下载中断时，可能需要重新确认。'
              : access === 'premium' ? '在文件列表选择支持管理器下载的 ZIP。'
              : '普通账号每个文件都需在官网确认。先检索项目，再点文件旁的「去官网确认」。'}</p>}
          {(!nexusFile?.canDownload || expiredNxm(nexusFile, now)) && <div className="dl-actions">
            <button className="la-filter" data-download="nexus-read" disabled={!!busy} onClick={() => void readLink()}>读取剪贴板 NXM</button>
            <small>{nexusFile ? '只接受上方所选文件。' : '也可直接导入已复制的 NXM。'}仅点击时读取一次，请勿分享链接。</small>
          </div>}
          {nxmError && <p role="alert" className="bad" data-download="nexus-error">{nxmError}</p>}
        </>}
        {checkingNexus && <div className="dl-actions" role="status">
          <LoaderCircle className="spin" /> 正在核对 Nexus 授权
          <button className="la-link" data-download="nexus-cancel-check" onClick={() => void cancelCheck()}>取消核对</button>
        </div>}
      </div>}
      {busy === browseTitle && <div className="dl-actions" role="status">
        <LoaderCircle className="spin" />正在检索工坊。每次最多 20 秒，连接异常时稍候重试一次。
        <button className="la-link" data-download="workshop-cancel" onClick={() => {
          cancelBrowse()
          setNotice('已取消工坊检索。')
        }}>取消检索</button>
      </div>}
      {page && <WorkshopPagination page={page} disabled={!!busy} browse={browse} open={() => void open(page.official)} />}
      {results && !page?.warning && <div className={page ? 'dl-scroll dl-workshop-list' : 'dl-scroll'} aria-label="检索结果">
        {!results.length && <p>{source === 'Steam' && !page ? '本机未找到匹配的工坊项目。' : '未找到匹配的公开项目，请调整筛选条件或关键词。'}</p>}
        {results.map(row => {
          const expired = expiredNxm(row, now)
          const paused = row.source === 'Nexus' && row.canDownload && tasks.find(task => task.source === 'Nexus' &&
            task.status === 'paused' && task.repositoryId === row.repositoryId && task.assetId === row.assetId &&
            task.version === row.version && task.total === row.bytes)
          return <div className="dl-item dl-result" key={row.id} data-workshop-state={row.workshopState}>
          {row.workshopPreview && <WorkshopCover entry={row} />}
          <div><b>{row.title}</b><small>{row.detail}{row.bytes != null && ' · ' + size(row.bytes)}</small>
            {row.workshopId && <WorkshopDescription entry={row} disabled={!!busy} />}
            {row.source === 'Nexus' && row.version && <small>版本 {row.version}{row.assetId && ' · 文件号 ' + row.assetId}</small>}
            {row.nexusExpiresAt && <small data-download="nexus-time" className={expired ? 'caution' : 'dl-speed'}>
              {expired ? '授权已过期，请重新确认。' : 'NXM 剩余 ' + countdown(row.nexusExpiresAt - now)}
            </small>}
            {!!row.modIds?.length && <small>Mod ID　{row.modIds.slice(0, 12).join('、')}{row.modIds.length > 12 && ' 等 ' + row.modIds.length + ' 项'}</small>}
            {row.source === 'Steam' && (row.workshopManifest || row.workshopClient || row.workshopActivity) && <details className="dl-workshop-record">
              <summary>本机清单与 Steam 记录</summary>
              {row.workshopManifest && <small>已安装清单 {row.workshopManifest}
                {row.workshopLatest && row.workshopLatest !== row.workshopManifest && ' · Steam 缓存清单 ' + row.workshopLatest}</small>}
              {row.workshopClient && <small data-download="client-signal">{row.workshopSubscriberMatched
                ? '本机订阅记录与当前用户匹配' : clientLabels[row.workshopClient]}</small>}
              {row.workshopActivity && <small data-download="workshop-event">
                本机日志 · {row.workshopActivity.at} {row.workshopActivity.kind === 'subscribe' ? '订阅' : '退订'}（未区分账号）
              </small>}
            </details>}
            {row.id === tracking?.id && <WorkshopTracker tracking={tracking} stop={stopTracking} update={refreshRow} />}
          </div>
          <div className="dl-actions">
            {(row.nexusDownload === 'confirm' || expired) ?
              <button className="la-filter" data-download="nexus-confirm" disabled={!!busy} onClick={() => selectNexus(row)}>
                {expired ? '重新授权' : '去官网确认'} <ArrowUpRight /></button>
              : <button className="la-link" title={row.page} disabled={!!busy} onClick={() => void open(row)}>
                {source === 'GitHub' ? '来源页' : row.workshopId ? '在 Steam 管理订阅' : source === 'Steam' ? '在 Steam 打开' : '打开官网'}<ArrowUpRight /></button>}
            {row.nexusDownload === 'connect' && <button className="la-filter" data-download="nexus-select" disabled={!!busy}
              onClick={() => selectNexus(row)}>连接后下载</button>}
            {row.workshopId && row.id !== tracking?.id && <button className="la-filter" data-download="track" disabled={!!busy}
              onClick={() => startTracking(row.id)}>跟踪下载</button>}
            {row.query && <button className="la-filter" disabled={!!busy} onClick={() => void search(row.query!)}>{source === 'Nexus' ? '查看文件' : '查看发行版'}</button>}
            {row.workshopId && <button className="la-filter" data-download="recheck" disabled={!!busy} onClick={() => void verify(row)}>核对详情</button>}
            {row.workshopId && row.workshopState === 'installed' && <button className="la-filter" data-download="migrate-workshop"
              disabled={!!busy || !canInstall} onClick={() => onIncrement(row.workshopId)}>预览迁入</button>}
            {row.canDownload && !expired && <button className="la-filter" data-download="start" disabled={!!busy}
              onClick={() => void start(row.id, paused ? paused.id : undefined)}><Download />{paused ? '从头继续下载' : '下载 ZIP'}</button>}
          </div>
        </div>})}
      </div>}
    </article>
    <div className="dl-target" ref={actions}>
      {busy && busy !== browseTitle && <div className="la-message" role="status"><LoaderCircle className="spin" />{busy}</div>}
      {error && <div className="la-message bad" role="alert">{error}</div>}
      {notice && <div className="la-message ok" role="status">{notice}</div>}
      {reviewed && <NexusPackageReview {...reviewed} busy={!!busy} canInstall={canInstall}
        dismiss={reset} preview={() => void inspect(reviewed.task)} />}
      {canInstall && plan && <InstallPreview key={plan.token} plan={plan} label={label} busy={!!busy} dismiss={reset} install={install}
        dependencies={dependencies} lookup={() => void run('正在核对已完成的 ZIP 和本机工坊…', async () => {
          setDependencies(await window.vault.packages.dependencies(target, plan.token))
        })}
        prepare={id => {
          clearResults(); setSource('Steam'); setQuery(id.slice(0, 512))
          setNotice('已填入 Mod ID，请核实检索词。纯数字会按工坊项目号查询。')
          reveal(top.current)
        }}
        inspect={task => void inspect(task)} migrate={onIncrement} />}
      {canInstall && change && <article className="la-card dl-plan" data-download="change">
        <h2>{change.action === 'rollback' ? '确认回滚' : '确认卸载'} · {change.mod.name}</h2>
        <p>目标版本 · {label}</p><code>{change.mod.directory}</code>
        {change.action === 'rollback' && <NexusRollbackReview mod={change.mod} />}
        <p className="caution">{change.action === 'rollback'
          ? '将当前文件归档，恢复到 ' + (change.mod.previous?.version || change.mod.previous?.name) + '。'
          : '将当前目录移至归档，并从受管安装列表移除。'}请先退出游戏，确认关联存档、服务器与其他 MOD 不依赖当前内容。</p>
        <div className="la-row">
          <button className="la-main" data-download="confirm-change" disabled={!!busy} onClick={() => void confirm()}>{change.action === 'rollback' ? '确认恢复上版' : '确认归档并卸载'}</button>
          <button className="la-link" disabled={!!busy} onClick={reset}>取消</button>
        </div>
      </article>}
    </div>
    <article className="la-card">
      <div className="la-split"><div className="dl-actions">
        <button className="la-filter" disabled={!!busy} aria-pressed={!installedFirst} onClick={() => { reset(); setInstalledFirst(false) }}><Download />下载任务 · {tasks.length}</button>
        <button className="la-filter" data-download="installed" disabled={!canInstall || !!busy} aria-pressed={installedFirst} onClick={() => { reset(); setInstalledFirst(true) }}><Archive />受管安装 · {installed.length}</button>
      </div>
      <div className="dl-actions"><button className="la-link" data-download="refresh-queue" disabled={!!busy} onClick={() => void run('正在刷新…', async () => {
        reset(); setChecks(undefined); await Promise.all([readTasks(), readInstalled()])
      })}><RefreshCw />刷新</button><button className="la-link" disabled={!!busy} onClick={onMods}>MOD 中心<ArrowRight /></button></div>
      </div>
      {installedFirst && canInstall ? <>
        {installed.some(mod => updateQuery(mod.task)) && <div className="dl-actions dl-steam">
          <button className="la-filter" data-download="check-all" disabled={!!busy} onClick={() => void checkUpdates()}>
            <RefreshCw />{checks && checks.checked < checks.total ? '继续检查下一批' : '批量检查更新'}</button>
          <small>{checks && '已查 ' + checks.checked + ' / ' + checks.total + ' 个来源 · '}每次最多查询 12 个 GitHub 或 Nexus 来源，不自动下载</small>
        </div>}
        {historyError && <p className="bad" role="alert">{historyError}</p>}
        {!historyError && !installed.length && <p className="dl-empty">此版本还没有通过下载管理器安装的 MOD。</p>}
        {installed.map(mod => <div key={mod.id} className="dl-record">
          <div className="dl-item">
            <div><b>{mod.name}</b><small>{mod.modId} · {mod.task.version ?? mod.task.name} · {size(mod.bytes)}</small>
              <small>{origin(mod.task)} · {date(mod.installedAt)}</small>
              {checks?.reviews[mod.id] && <small data-download="update-review" data-state={checks.reviews[mod.id].state}>
                {checks.reviews[mod.id].note}</small>}
            </div>
            <div className="dl-actions">
              {updateQuery(mod.task) && <button className="la-link" data-download="updates" disabled={!!busy} onClick={() => void search(updateQuery(mod.task)!.value, mod.task)}>检查新版</button>}
              {mod.previous && <button className="la-link" data-download="rollback" disabled={!!busy} onClick={() => { reset(); setChange({ mod, action: 'rollback' }); reveal(actions.current) }}><RotateCcw />回滚</button>}
              <button className="la-link caution" data-download="uninstall" disabled={!!busy} onClick={() => { reset(); setChange({ mod, action: 'uninstall' }); reveal(actions.current) }}>卸载</button>
            </div>
          </div>
          <details><summary>查看安装记录</summary><p>{mod.files} 个文件 · {mod.task.name}</p><code>{mod.directory}</code>
            {mod.task.sha256 && <code>SHA-256 · {mod.task.sha256}</code>}
            {mod.previous && <small>上次安装 · {mod.previous.name} {mod.previous.version}</small>}</details>
        </div>)}
      </> : <>
        {taskError && <p className="bad" role="alert">{taskError}</p>}
        {!taskError && !tasks.length && <p className="dl-empty">暂无 ZIP 任务。{source === 'Steam'
          ? '工坊项目由 Steam 下载，完成后点击「本机已安装」查看并迁入。'
          : '从所选来源下载或导入本地 ZIP 后，在这里查看进度、校验摘要和安装预览。'}</p>}
        {!!tasks.length && <>
          <div className="dl-queue-filter" data-download="queue-filters">
            <input type="search" aria-label="筛选下载任务" placeholder="文件名、仓库、版本、编号或摘要" maxLength={200}
              value={queueFilter.text} onChange={e => filterTasks({ ...queueFilter, text: e.target.value })} />
            <select aria-label="任务来源" value={queueFilter.source}
              onChange={e => filterTasks({ ...queueFilter, source: e.target.value as QueueFilter['source'] })}>
              <option value="">全部来源</option><option value="GitHub">GitHub</option>
              <option value="Nexus">Nexus Mods</option><option value="Local">本地 ZIP</option>
            </select>
            <select aria-label="任务状态" value={queueFilter.status}
              onChange={e => filterTasks({ ...queueFilter, status: e.target.value as DownloadStatus | '' })}>
              <option value="">全部状态</option>
              {(Object.keys(queueStates) as DownloadStatus[]).map(status =>
                <option key={status} value={status}>{queueStates[status]} · {queue.counts.get(status) ?? 0}</option>)}
            </select>
            {(queueFilter.status || queueFilter.source || queueFilter.text) &&
              <button className="la-link" data-download="clear-queue" onClick={() => filterTasks(clearQueueFilter)}>清空筛选</button>}
          </div>
          <div className="la-split dl-queue-count">
            <small>显示 {queue.rows.length} / {tasks.length} 项</small>
            {!retryPreview && retries.length > 1 && <button className="la-link" data-download="retry-batch" disabled={!!busy || !!taskError}
              onClick={() => { reset(); setRetryPreview(retries) }}><RefreshCw />重试 GitHub 失败项 · {retries.length}</button>}
          </div>
          {retryPreview && <section className="dl-missing" data-download="retry-plan">
            <h3>确认重试这 {retryPreview.length} 个 GitHub 附件？</h3>
            <p>按下列清单依次排队。未提供上游摘要的附件会从头下载。Nexus 授权和本地 ZIP 需分别处理。</p>
            <ul className="dl-scroll">{retryPreview.map(task =>
              <li key={task.id}>{task.name} · {origin(task)} · {task.version}{task.total ? ' · ' + size(task.total) : ''}</li>)}</ul>
            <div className="dl-actions">
              <button className="la-main" data-download="confirm-retry" disabled={!!busy || !!taskError} onClick={() => void retryFailed()}>确认重试</button>
              <button className="la-link" data-download="cancel-retry" disabled={!!busy} onClick={() => setRetryPreview(undefined)}>取消</button>
            </div>
          </section>}
          {!queue.rows.length && <p className="dl-empty">没有匹配的任务，请调整筛选条件。</p>}
        </>}
        {queue.rows.map(task => <DownloadRow key={task.id} task={task} disabled={!!busy || !!retryPreview} installable={canInstall}
          recover={() => recover(task)} checkNexus={() => void checkNexus(task)} rate={transfer?.id === task.id ? transfer.rate : null}
          control={command => void control(task.id, command)} inspect={() => void inspect(task)} />)}
      </>}
    </article>
  </div>
}
