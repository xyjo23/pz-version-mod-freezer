import { Archive, ArrowRight, ArrowUpRight, CheckCircle2, Download, FolderOpen, LoaderCircle, PackageCheck, Pause, Play, RefreshCw, RotateCcw, Search, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DownloadCommand, DownloadEntry, DownloadSource, DownloadStatus, DownloadTask, NexusAccess } from '../../shared/mod-download'
import type { ManagedMod, PackagePlan } from '../../shared/mod-package'
import type { FreezeVersionSummary } from '../../shared/types'
import './download-workspace.css'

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

const statusText: Record<DownloadStatus, string> = {
  queued: '排队中', downloading: '下载中', paused: '已暂停', verifying: '校验中', completed: '已就绪', failed: '失败', cancelled: '已取消'
}
const sources: Record<DownloadSource, { name: string; hint: string; detail: string }> = {
  GitHub: {
    name: 'GitHub',
    hint: '关键词、owner/repo 或 Release 链接',
    detail: '仅下载公开 Release 中不超过 512 MiB 的 ZIP 附件。检索结果未经人工审核，请先核对作者和来源。'
  },
  Steam: {
    name: 'Steam 创意工坊',
    hint: '工坊项目号、详情页链接或搜索词',
    detail: '关键词查本机项目和 Mod ID，输入工坊号可核对公开详情。订阅和下载由 Steam 客户端确认。'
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

function DownloadRow({ task, disabled, installable, inspect, control }: {
  task: DownloadTask; disabled: boolean; installable: boolean; inspect: () => void; control: (command: DownloadCommand) => void
}) {
  const { status, total, received } = task
  const finished = status === 'completed'
  const pending = status === 'paused' || inProgress(task)
  const progress = total ? Math.min(100, Math.floor(received / total * 100)) + '%' : '…'
  return <div className="dl-record">
    <div className="dl-item">
      <div><b>{task.name}</b>
        <small>{origin(task)}{task.version && ' · ' + task.version} · {size(received)}{pending && total ? ' / ' + size(total) : ''} · {date(task.createdAt)}</small>
      </div>
      <span className={'dl-status ' + status}>{finished && <CheckCircle2 />}{statusText[status]}{pending && ' · ' + progress}</span>
      <div className="dl-actions">
        {finished && <button className="la-filter" disabled={disabled || !installable} data-download="preview" onClick={inspect}><PackageCheck />预览安装</button>}
        {task.source !== 'Local' && <>
          {(status === 'queued' || status === 'downloading') && <button className="la-link" disabled={disabled} onClick={() => control('pause')}><Pause />暂停</button>}
          {status === 'paused' && <button className="la-link" disabled={disabled} onClick={() => control('resume')}><Play />继续</button>}
          {status === 'failed' && <button className="la-link" disabled={disabled} onClick={() => control('retry')}><RefreshCw />重试</button>}
          {!finished && status !== 'cancelled' && status !== 'verifying' && <button className="la-link" disabled={disabled} onClick={() => control('cancel')}><X />取消</button>}
        </>}
      </div>
    </div>
    {pending && <progress aria-label={task.name + ' 下载进度'} max={total || 1} value={total ? received : undefined} />}
    {task.error && <p className={status === 'failed' ? 'bad' : 'caution'}>{task.error}</p>}
    {task.sha256 && finished && <details><summary>查看 SHA-256</summary><code>{task.sha256}</code></details>}
  </div>
}

function InstallPreview({ plan, label, busy, dismiss, install }: {
  plan: PackagePlan; label: string; busy: boolean; dismiss: () => void; install: (ids: string[], trusted: boolean) => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [trusted, setTrusted] = useState(false)
  const choices = plan.items.filter(item => selected.includes(item.id))
  const required = [...new Set(choices.flatMap(item => item.requires))].filter(id =>
    plan.items.some(item => item.modId === id && !item.blocker && !item.update) && !choices.some(choice => choice.modId === id))
  return <article className="la-card dl-plan" data-download="plan">
    <div className="la-split"><div className="la-head"><ShieldCheck /><h2>安装预览</h2></div>
      <button className="la-link" onClick={dismiss} disabled={busy}><X />取消预览</button></div>
    <div className="dl-context"><div><small>安装包</small><b>{plan.task.name}</b>
      <small>{plan.task.repository ?? '本地导入'}{plan.task.version && ' · ' + plan.task.version}</small></div>
      <div><small>写入目标</small><b>{label}</b></div>
      <div><small>已选内容</small><b>{choices.length} 项 · {size(choices.reduce((sum, choice) => sum + choice.bytes, 0))}</b></div></div>
    {plan.task.sha256 && <details><summary>核对 SHA-256 和目标目录</summary><code>{plan.task.sha256}</code><code>{plan.target}</code></details>}
    {plan.warnings.map((warning, index) => <p className="caution" key={index}>{warning}</p>)}
    <div className="dl-scroll">
      {plan.items.map(item => <label className="dl-check" key={item.id}>
        <input type="checkbox" disabled={busy || !!item.blocker} checked={selected.includes(item.id)}
          onChange={e => { setTrusted(false); setSelected(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id)) }} />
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
    {!!required.length && <p className="caution">请同时勾选所需依赖 {required.join('、')}</p>}
    {!!plan.luaFiles && <label className="la-accept"><input type="checkbox" data-download="trust" disabled={busy || !selected.length} checked={trusted} onChange={e => setTrusted(e.target.checked)} />
      包内含 {plan.luaFiles} 个 Lua 文件，游戏可能执行其中的代码。我已核对来源并信任此包。</label>}
    <div className="la-row">
      <button className="la-main" data-download="apply" disabled={busy || !choices.length || !!required.length || (plan.luaFiles > 0 && !trusted)}
        onClick={() => install(selected, trusted)}><PackageCheck />{choices.some(item => item.update) ? '确认安装与更新' : '确认安装'} {selected.length} 项</button>
      <span>请先退出游戏。安装后需在 MOD 中心单独启用。</span>
    </div>
  </article>
}

export function DownloadWorkspace(props: Props) {
  return <DownloadPanel key={props.target} {...props} />
}

function DownloadPanel({ missingMod, target, label, versions, changed, onMods, onIncrement }: Props) {
  const canInstall = !!target && target !== 'Steam' && versions.some(version => version.isActive && version.origin === 'Managed' &&
    version.isHealthy && (version.storageMode === 'FullCopy' || version.storageMode === 'Deduplicated') && rootKey(version.freezeRoot) === rootKey(target))
  const [source, setSource] = useState<DownloadSource>('GitHub')
  const [access, setAccess] = useState<NexusAccess>('unconfigured')
  const accountRevision = useRef(0)
  const keyInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    let disposed = false
    const revision = ++accountRevision.current
    if (source === 'Nexus') void window.vault.downloads.nexusStatus()
      .then(status => { if (!disposed && revision === accountRevision.current) setAccess(status) }, () => { if (!disposed) setError('无法读取 Nexus 会话。') })
    return () => { disposed = true }
  }, [source])
  const [query, setQuery] = useState(missingMod)
  const [results, setResults] = useState<DownloadEntry[]>()
  const [tasks, setTasks] = useState<DownloadTask[]>([])
  const [installed, setInstalled] = useState<ManagedMod[]>([])
  const [plan, setPlan] = useState<PackagePlan>()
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
      if (pending.current === seq) { setTasks(rows); setTaskError('') }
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
  useEffect(() => {
    if (!polling) return
    const timer = window.setInterval(() => void readTasks(), 1000)
    return () => window.clearInterval(timer)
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
  const reset = () => { setChange(undefined); setPlan(undefined) }
  const search = (text: string, previous?: DownloadTask) => run('正在检索来源…', async () => {
    reset()
    const platform = previous && previous.source !== 'Local' ? previous.source : source
    setSource(platform)
    setQuery(text)
    setResults(undefined)
    const rows = await window.vault.downloads.search(platform, text)
    if (previous) {
      const candidates = rows.filter(row => row.repositoryId && row.assetId)
      if (candidates.some(row => row.repositoryId !== previous.repositoryId)) throw new Error('项目身份已变化，请先核对作者和来源。')
      const unchanged = candidates.some(row => row.assetId === previous.assetId)
      if (platform === 'Nexus') {
        setNotice(!candidates.length ? '没有可对比的文件。请核对官网记录。'
          : '已获取当前文件列表。' + (unchanged ? '当前文件仍在列表中。' : '当前文件已不在列表中。') + '请对照版本与文件号选择更新。')
      } else setNotice(unchanged ? '最新正式 Release 仍包含当前安装的附件。' : candidates.length
        ? '最新 Release 的附件与当前记录不同。请核对版本和文件名，再选择下载。' : '没有可对比的 ZIP 附件。')
    }
    setResults(rows)
    reveal(top.current)
  })
  const workshop = () => run('正在读取本机工坊清单…', async () => {
    reset()
    setResults(undefined)
    setQuery('')
    const items = await window.vault.downloads.workshop()
    setResults(items)
    setNotice('本机确认 ' + items.length + ' 个工坊项目。安装状态仅反映本机文件。')
  })
  const connect = () => run('正在向 Nexus 验证本次授权…', async () => {
    const input = keyInput.current
    if (!input) return
    const key = input.value.trim()
    input.value = ''
    accountRevision.current++
    setAccess(await window.vault.downloads.connectNexus(key))
    reset()
    setResults(undefined)
    setNotice('已连接，请重新检索要下载的项目。授权仅在本次启动器运行期间有效。')
  })
  const disconnect = () => run('正在断开 Nexus…', async () => {
    accountRevision.current++
    await window.vault.downloads.disconnectNexus()
    setAccess('unconfigured')
    setResults(undefined)
    reset()
    await readTasks()
    setNotice('本次授权已清除，等待和下载中的 Nexus 任务已暂停。')
  })
  const readLink = () => run('正在核对 NXM 文件授权…', async () => {
    reset()
    setQuery('')
    setResults(undefined)
    setResults(await window.vault.downloads.nexusLink())
  })
  const showTasks = async () => {
    setInstalledFirst(false)
    await readTasks()
    reveal(actions.current)
  }
  const start = (id?: string) => run(id ? '正在创建下载任务…' : '正在选择并校验本地 ZIP…', async () => {
    reset()
    try {
      const task = id ? await window.vault.downloads.start(id) : await window.vault.downloads.importZip()
      if (task) setNotice(task.status === 'paused' ? '此附件已有暂停的任务，可在列表中继续。'
        : id ? '已加入下载列表。' : '已导入隔离目录，请选择预览安装。')
    } finally { await showTasks() }
  })
  const control = (id: string, command: DownloadCommand) => run('正在更新任务…', async () => {
    try { await window.vault.downloads.control(id, command) } finally { await readTasks() }
  })
  const inspect = (task: DownloadTask) => run('正在检查 ZIP 结构、内容与目标版本…', async () => {
    reset()
    setPlan(await window.vault.packages.inspect(target, task.id))
    reveal(actions.current)
  })
  const handleChange = async (message: string, receipt: string) => {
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
      <p>当前版本 · {label}</p></div><button className="secondary-button" data-download="import" disabled={!!busy} onClick={() => void start()}><FolderOpen />导入 ZIP</button>
    </section>
    <article className="la-card dl-browser">
      <div className="la-split">
        <div className="dl-actions">{(Object.keys(sources) as DownloadSource[]).map(name => <button key={name} data-source={name}
          className="la-filter" disabled={!!busy} aria-pressed={source === name}
          onClick={() => { reset(); setSource(name); setResults(undefined); setQuery(missingMod); setNotice(''); setError('') }}>{sources[name].name}</button>)}</div>
        <button className="la-link" onClick={() => onIncrement()} disabled={!!busy}>迁入已安装的工坊 MOD <ArrowRight /></button>
      </div>
      <form className="dl-form" onSubmit={e => { e.preventDefault(); void search(query) }}>
        <input type="search" disabled={!!busy} value={query} onChange={e => {
          if (/^nxm:/i.test(e.target.value.trim())) { setQuery(''); setError('请用 Nexus 的“读取剪贴板 NXM”按钮。'); return }
          setQuery(e.target.value); setResults(undefined)
        }}
          maxLength={512} placeholder={sources[source].hint} aria-label={sources[source].hint} />
        <button type="submit" className="la-main" data-download="search" disabled={!!busy || (source === 'GitHub' && !query.trim())}><Search />检索</button>
        {source === 'Steam' && <button type="button" className="la-filter" data-download="workshop" disabled={!!busy} onClick={() => void workshop()}>本机已安装</button>}
      </form>
      <p>{sources[source].detail}</p>
      {source === 'Nexus' && <div className="dl-nexus" data-download="nexus">
        {access === 'unconfigured' ? <details>
          <summary>连接 Nexus 以下载 · 可选</summary>
          <p>本地预览版仅接受你自己的个人 API Key。验证时仅发送给 Nexus，不写入磁盘，关闭启动器后失效。</p>
          <div className="dl-form">
            <input type="password" ref={keyInput} autoComplete="off" maxLength={1024} aria-label="Nexus 个人 API Key" placeholder="个人 API Key" disabled={!!busy} />
            <button className="la-filter" disabled={!!busy} onClick={() => void connect()}>验证并连接</button>
          </div>
        </details> : <>
          <div className="dl-actions">
            <b>{access === 'premium' ? 'Nexus Premium' : 'Nexus 普通账号'} · 已连接</b>
            <button className="la-filter" disabled={!!busy} onClick={() => void readLink()}>读取剪贴板 NXM</button>
            <button className="la-link" disabled={!!busy} onClick={() => void disconnect()}>断开并清除授权</button>
          </div>
          <p>普通账号请在官网确认后复制 NXM 下载链接，点击按钮只读取一次。授权过期需重新获取。</p>
        </>}
      </div>}
      {results && <div className="dl-scroll" aria-label="检索结果">
        {!results.length && <p>未找到匹配的公开项目，请调整搜索词。</p>}
        {results.map(row => <div className="dl-item dl-result" key={row.id}>
          <div><b>{row.title}</b><small>{row.detail}{row.bytes != null && ' · ' + size(row.bytes)}</small>
            {row.source === 'Nexus' && row.version && <small>版本 {row.version}{row.assetId && ' · 文件号 ' + row.assetId}</small>}
            {!!row.modIds?.length && <small>Mod ID　{row.modIds.join('、')}</small>}
          </div>
          <div className="dl-actions">
            <button className="la-link" title={row.page} disabled={!!busy} onClick={() => void run('正在打开官方页面…', () => window.vault.downloads.open(row.id))}>
              {source === 'GitHub' ? '来源页' : source === 'Steam' ? '在 Steam 打开' : '打开官网'}<ArrowUpRight /></button>
            {row.query && <button className="la-filter" disabled={!!busy} onClick={() => void search(row.query!)}>{source === 'Nexus' ? '查看文件' : '查看发行版'}</button>}
            {row.workshopId && <button className="la-filter" data-download="recheck" disabled={!!busy} onClick={() => void search(row.workshopId!)}>核对详情</button>}
            {row.workshopId && row.workshopState === 'installed' && <button className="la-filter" data-download="migrate-workshop"
              disabled={!!busy || !canInstall} onClick={() => onIncrement(row.workshopId)}>预览迁入</button>}
            {row.canDownload && <button className="la-filter" data-download="start" disabled={!!busy} onClick={() => void start(row.id)}><Download />下载 ZIP</button>}
          </div>
        </div>)}
      </div>}
    </article>
    <div className="dl-target" ref={actions}>
      {busy && <div className="la-message" role="status"><LoaderCircle className="spin" />{busy}</div>}
      {error && <div className="la-message bad" role="alert">{error}</div>}
      {notice && <div className="la-message ok" role="status">{notice}</div>}
      {!canInstall && <div className="la-message caution">可检索、下载和导入 ZIP。安装前请切换到本库受管的完整冻结版。</div>}
      {canInstall && plan && <InstallPreview plan={plan} label={label} busy={!!busy} dismiss={reset} install={install} />}
      {canInstall && change && <article className="la-card dl-plan" data-download="change">
        <h2>{change.action === 'rollback' ? '确认回滚' : '确认卸载'} · {change.mod.name}</h2>
        <p>目标版本 · {label}</p><code>{change.mod.directory}</code>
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
      <div className="dl-actions"><button className="la-link" disabled={!!busy} onClick={() => void run('正在刷新…', async () => {
        reset(); await Promise.all([readTasks(), readInstalled()])
      })}><RefreshCw />刷新</button><button className="la-link" disabled={!!busy} onClick={onMods}>MOD 中心<ArrowRight /></button></div>
      </div>
      {installedFirst && canInstall ? <>
        {historyError && <p className="bad" role="alert">{historyError}</p>}
        {!historyError && !installed.length && <p className="dl-empty">此版本还没有通过下载管理器安装的 MOD。</p>}
        {installed.map(mod => <div key={mod.id} className="dl-record">
          <div className="dl-item">
            <div><b>{mod.name}</b><small>{mod.modId} · {mod.task.version ?? mod.task.name} · {size(mod.bytes)}</small>
              <small>{origin(mod.task)} · {date(mod.installedAt)}</small></div>
            <div className="dl-actions">
              {mod.task.repository && <button className="la-link" data-download="updates" disabled={!!busy} onClick={() => void search(mod.task.source === 'Nexus' ? mod.task.repositoryId! : mod.task.repository!, mod.task)}>检查新版</button>}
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
        {!taskError && !tasks.length && <p className="dl-empty">暂无下载任务。选择可下载的 ZIP 或导入本地文件 后，可在这里查看进度、校验摘要和安装预览。</p>}
        {tasks.map(task => <DownloadRow key={task.id} task={task} disabled={!!busy} installable={canInstall}
          control={command => void control(task.id, command)} inspect={() => void inspect(task)} />)}
      </>}
    </article>
  </div>
}
