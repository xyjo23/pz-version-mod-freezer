import { Activity, AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, ChevronRight, FileClock, LoaderCircle, Play, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ActionResult } from '../../shared/types'
import type { GuardStage, ScanStatus, LaunchGuardFinding, LaunchGuardReport } from '../../shared/launch-guard'
import type { GameSession, SessionEvidence, SessionStatus } from '../../shared/game-session'
import { storageReview } from '../../shared/storage-review'
import { FieldReview } from './FieldReview'
import { vramHistoryText, vramPressure, type VramReading, type SessionVram } from '../../shared/vram'
import { SessionEvidencePanel } from './SessionEvidencePanel'
import './launch-workspace.css'

const formatTime = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const errorText = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const labels = { blocker: '阻断', warning: '警告', unknown: '待验证' }
const severities = ['blocker', 'warning', 'unknown'] as const
const statusLabels: Record<SessionStatus, string> = {
  starting: '正在启动', running: '运行中', normal: '正常退出', crash: '异常退出', 'early-exit': '提前退出',
  'launch-failed': '启动失败', unknown: '退出原因未明', interrupted: '监控中断'
}
const logLabels: Record<SessionEvidence['kind'], string> = {
  warning: '兼容提示',
  memory: '内存', graphics: '显存与画质', native: '原生进程', java: 'Java', lua: 'Lua', fatal: '严重错误', error: '错误'
}

type Nav = { back: () => void; sessions: () => void; mods: () => void; analysis: () => void }
type GuardProps = Nav & { initialPath?: string; resume?: import('../../shared/world-library').WorldRef; select(path?: string): void; quick?: boolean; search: (id: string) => void; label: string; launched: (result: ActionResult) => void; changed: () => void; repairMods?: (path: string) => void; graphics?: () => void }

function ModSources({ session }: { session: GameSession }) {
  const { luaSources, sourceCounts, worldSourceCounts } = session
  if (!luaSources && sourceCounts === undefined && worldSourceCounts === undefined && !session.continueBlockedExternal) return null
  const samples = [['菜单', sourceCounts], ['入场', worldSourceCounts]] as const
  const workshop = luaSources?.workshop
  const cache = luaSources?.cache
  const hasWorkshop = !!(workshop?.mods.length || workshop?.unlistedLines)
  return <section className="la-sources" data-mod-sources>
    <h3>运行时 MOD 来源</h3>
    {session.continueBlockedExternal && <p className="la-external" data-source-stop>
      <AlertTriangle /> 菜单检测到外部 MOD，已停止自动继续。
    </p>}
    {samples.map(([label, report]) => report !== undefined && <p key={label} data-source-counts={label}>
      <b>{label === '入场' ? '首次入场' : label}采样</b> · {report === null ? '统计不可用' : <>
        共 {report.total} 项 · 本版缓存 {report.local} · <strong className={report.external ? 'la-external' : ''}>外部 {report.external}</strong> · 未知 {report.unknown}
      </>}
    </p>)}
    {(sourceCounts !== undefined || worldSourceCounts !== undefined) &&
      <small>一次性采样不覆盖后续读档。外部路径可能来自工坊或其他目录。</small>}
    {workshop && cache && <>
      {hasWorkshop && session.source === 'Frozen' && <p className="la-external">
        <AlertTriangle /> 发现工坊脚本调用。请核对同 ID 的工坊与本版文件是否一致。
      </p>}
      {hasWorkshop || !!cache.mods.length || !!cache.unlistedLines ? <details data-lua-sources>
        <summary>Lua 调用抽查 · 工坊 {workshop.mods.length} 个 ID · 本版缓存 {cache.mods.length} 个 ID</summary>
        {([['工坊', workshop], ['本版缓存', cache]] as const).map(([label, group]) =>
          (group.mods.length > 0 || group.unlistedLines > 0) && <div key={label}>
            <p>{label}{!!group.unlistedLines && ' · 另有 ' + group.unlistedLines + ' 行未列出 ID'}</p>
            {!!group.mods.length && <code>{group.mods.join(' · ')}</code>}
          </div>)}
        <small>仅统计日志中明确的 Lua 文件读写调用，每个来源按 MOD ID 去重。调用路径指向脚本，无法确定读写目标。</small>
      </details> : <p>未观察到可识别来源的 Lua 文件读写调用。</p>}
    </>}
    <small>采样和日志可能遗漏文件。未观察到工坊调用也无法证明所有文件都来自本版缓存。</small>
  </section>
}

function StorageWarnings({ session, previous }: { session: GameSession; previous?: GameSession }) {
  const [selectedOnly, setSelectedOnly] = useState(false)
  const { mods, total, unmatched, omitted } = session.storageWarnings!
  const { rows, steps, repeats } = storageReview(session, previous)
  const selected = mods.filter(m => m.selected).length
  return <details data-storage-warnings>
    <summary>MOD 存储 ID 警告 · {total} 行 · {omitted ? '已列出 ' : '已匹配 '}{mods.length} 个 ID</summary>
    <p>游戏提示这些 ID 无法使用 MOD 存储。扫描或返回菜单时可能重复记录，无法据此判断闪退原因。</p>
    {!!mods.length && <>
      <small>所列 ID 中有 {selected} 项在启动前清单内，按清单顺序列出。B42 存储 ID 只允许英文字母、数字、下划线、点和短横线。</small>
      {session.context === 'save' && selected > 0 && <p data-storage-review>{steps}
        {repeats > 0 && <>其中 {repeats} 项在上次同世界、同版本同清单的正常会话里也有警告。</>}
        保存日志只代表开始写入。请在副本逐个调整可恢复的 MOD 设置，正常退出后重新读档核对。请保留原 ID。
      </p>}
      {selected > 0 && selected < mods.length && <label><input type="checkbox" checked={selectedOnly}
        onChange={e => setSelectedOnly(e.target.checked)} /> 仅查看清单内的 ID</label>}
      <ul className="la-storage-list">
        {rows.filter(m => !selectedOnly || m.selected).map(m => <li key={m.modId}>
          <div><bdi>{m.modId}</bdi><small>{m.reason}{m.repeated && ' · 上次也有警告'}</small></div>
          <span>{m.selected ? '清单内 #' + m.order : '仅库存'}</span><span>{m.count} 行</span>
        </li>)}
      </ul>
    </>}
    {!!unmatched && <p>另有 {unmatched} 行无法唯一匹配库存 ID。</p>}
    {!!omitted && <p>列表仅展示部分 ID，还有 {omitted} 行未列出。</p>}
  </details>
}

function VramPanel({ data, graphics, session = false }: {
  data: VramReading | SessionVram | null | undefined; graphics?: () => void; session?: boolean
}) {
  if (data === undefined) return null
  const link = graphics && <button type="button" className="la-link" onClick={graphics}>检查画面设置<ChevronRight /></button>
  if (!data) return <div className="la-split la-vram" data-vram="unknown">
    <small>尚无整卡显存读数。仅支持可读取的单张 NVIDIA 显卡，缺少读数不影响游戏启动。</small>{link}
  </div>
  const stats = 'samples' in data ? data : null
  const post = stats?.postEntry
  const { usedMiB, totalMiB } = data
  const peak = stats?.peakMiB ?? usedMiB
  const level = vramPressure({ totalMiB, usedMiB: peak })
  const pct = (n: number) => (100 * n / totalMiB).toFixed(1) + '%'
  return <section className="la-vram" data-vram={stats?.pressure ? vramPressure(data) : level} aria-label="整卡显存">
    <div className="la-split">
      <strong>{session ? '最近一次整卡显存采样' : '启动前整卡显存'} · {pct(usedMiB)}</strong>
      <span>{usedMiB.toLocaleString()} / {totalMiB.toLocaleString()} MiB　剩余 {(totalMiB - usedMiB).toLocaleString()} MiB</span>
    </div>
    <div className="la-vram-track" aria-hidden="true"><i style={{ width: pct(usedMiB) }} /></div>
    {stats && <small>采样峰值 {peak.toLocaleString()} MiB（{pct(peak)}） · 最低余量 {(totalMiB - peak).toLocaleString()} MiB · {stats.samples} 次采样 · 最近 {formatTime(stats.sampledAt)}
      {stats.pressure?.peakAt && <> · 首次达到峰值 {formatTime(stats.pressure.peakAt)}</>}</small>}
    {!!stats?.tightSamples && <small>其中 {stats.tightSamples} 次整卡使用率达到 90% 或余量不超过 512 MiB。</small>}
    {stats?.pressure && !!stats.tightSamples && <small data-vram-history>{vramHistoryText(stats)}</small>}
    {post && <small data-vram-entry>首次入场后 · 采样峰值 {post.peakMiB.toLocaleString()} MiB · {post.samples} 次采样中有 {post.tightSamples} 次紧张</small>}
    <div className="la-split"><small>
      {level === 'tight' ? (session ? '采样期间显存余量偏低。' : '当前显存余量偏低。') + '建议退出占用显存的后台程序，或在「内存与显存」中启用启动器省显存模式。'
        : level === 'small' ? '可在「内存与显存」启用启动器省显存模式，42.23 冻结版还可预览 4 GiB 画面方案。增加 Java 堆内存无法增加显存。' : ''}
      数据包含系统和其他程序的占用。{session && '峰值仅反映采样时刻，不能据此判定闪退原因。'}
    </small>{link}</div>
  </section>
}

const stages: Record<GuardStage, string> = {
  identity: '核对版本和游戏进程',
  integrity: '校验游戏和 MOD 文件',
  compatibility: '分析 MOD 清单、依赖和文件覆盖',
  review: '核对启动参数和检查结果',
  waitingSteam: '等待 Steam 登录，随后复检游戏文件',
  starting: '等待 Steam 和游戏进程'
}

function GuardProgress({ message, stage, scan }: { message: string; stage?: GuardStage; scan?: ScanStatus | null }) {
  const [cancelled, setCancelled] = useState('')
  const cancel = async () => {
    if (!scan || scan.id === cancelled) return
    setCancelled(scan.id)
    try { await window.vault.guard.cancelScan?.(scan.id) }
    catch { setCancelled('') }
  }
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const start = performance.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <div className="la-message la-progress" data-guard-stage={stage}>
    <LoaderCircle className="spin" />
    <div role="status">{message}<br /><strong>{scan?.label ?? (stage && stages[stage])}</strong>
      {scan?.total && scan.checked !== undefined ? <span> · {scan.checked.toLocaleString()} / {scan.total.toLocaleString()} 个文件</span> : null}
      {stage && stage !== 'starting' && stage !== 'waitingSteam' &&
        <small><br />大型版本库可能需要几分钟。连续 120 秒无进展时将取消本次检查。</small>}
    </div>
    <span>已用时 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒</span>
    {scan && window.vault.guard.cancelScan && <button className="secondary-button" disabled={cancelled === scan.id}
      onClick={() => void cancel()}>{cancelled === scan.id ? '正在取消…' : '取消检查'}</button>}
  </div>
}

export function GuardWorkspace({ initialPath, resume, select, quick, search, label, back, sessions, mods, analysis, launched, changed, repairMods, graphics }: GuardProps) {
  const [scan, setScan] = useState<ScanStatus | null>(null)
  useEffect(() => window.vault.guard.onScan?.(setScan), [])
  const [stage, setStage] = useState<GuardStage>()
  useEffect(() => window.vault.guard.onStage?.(setStage), [])
  const [report, setReport] = useState<LaunchGuardReport>()
  const [busy, setBusy] = useState('正在检查游戏身份、文件和 MOD 清单…')
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [accepted, setAccepted] = useState(false)
  const [repair, setRepair] = useState<{ id: string; scope?: string }>()
  const [level, setLevel] = useState<LaunchGuardFinding['severity']>('blocker')
  const [scope, setScope] = useState<string>()
  const fixed = repair && repair.scope === scope
  const [started, setStarted] = useState<ActionResult>()
  const inspect = async (contextPath?: string, message = '', auto?: () => boolean) => {
    setStage(undefined)
    setNote(message)
    setBusy('正在检查游戏身份、文件和 MOD 清单…')
    setReport(undefined)
    setStarted(undefined)
    setError('')
    setAccepted(false)
    setScope(contextPath)
    try {
      if (auto && resume && !initialPath) throw new Error('世界所属版本已变化，请返回首页重新选择。')
      const selected = contextPath && contextPath === initialPath ? resume : undefined
      const fresh = await window.vault.guard.inspect(contextPath, selected)
      if (selected && fresh.canLaunch && (!fresh.resume || fresh.context?.kind !== 'save' || fresh.context.path !== contextPath)) {
        throw new Error('所选世界与启动预览不一致，已停止启动。')
      }
      if (auto?.() && fresh.canLaunch && !fresh.requiresAcknowledgement && !fresh.findings.length) {
        setBusy('检查通过，正在复检并启动…')
        setStage(undefined)
        const result = await window.vault.guard.launch(fresh.token, false)
        setStarted(result)
        launched(result)
        return
      }
      setLevel(severities.find(s => fresh.findings.some(f => f.severity === s)) ?? 'blocker')
      setReport(fresh)
      // An early blocker may leave the report without a context. Keep the
      // requested scope for retry and when returning to the world picker.
      const checkedPath = fresh.context?.path ?? contextPath
      setScope(checkedPath)
      select(checkedPath)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy('') }
  }
  useEffect(() => {
    let current = true
    const pending = window.setTimeout(() => void inspect(initialPath, '', () => !!quick && current), 0)
    return () => { current = false; window.clearTimeout(pending) }
  }, [])

  const fix = async (undo = false) => {
    if (busy || (undo && !fixed) || (!undo && !report?.repair)) return
    setStage(undefined)
    setBusy(undo ? '正在核对并撤销…' : '正在复核预览、备份和应用清单…')
    setError('')
    setNote('')
    try {
      const result = undo ? await window.vault.undoModProfile(repair!.id, scope) : await window.vault.guard.repair(report!.token)
      if (!result.ok) throw new Error(result.message)
      setRepair(!undo && result.operationId ? { id: result.operationId, scope } : undefined)
      changed()
      await inspect(scope, result.message)
    } catch (e) { setReport(undefined); setError(errorText(e)); setBusy('') }
  }
  const launch = async () => {
    if (!report?.canLaunch || busy || (report.requiresAcknowledgement && !accepted)) return
    setError('')
    setNote('')
    setBusy('正在复检并等待游戏进程…')
    setStage(undefined)
    try {
      const result = await window.vault.guard.launch(report.token, accepted)
      setStarted(result)
      launched(result)
    } catch (e) { setError(errorText(e)) }
    finally { setReport(undefined); setBusy('') }
  }
  const plan = report?.repair
  const findings = report?.findings.filter(f => f.severity === level) ?? []
  const icon = report?.canLaunch ? report.requiresAcknowledgement ? <AlertTriangle /> : <ShieldCheck /> : <ShieldAlert />
  return <div className="launch-space" data-workspace="guard">
    <section className="page-heading enter"><div><span className="eyebrow">LAUNCH CHECK</span><h1>启动守卫</h1><p>{label} · {report?.resume ? '继续 ' + report.resume + '。使用一次性菜单脚本，保留游戏内确认。' : resume && busy ? '正在核对所选世界…' : '检查范围不会指定自动读档或进服。'}</p></div>
      <button className="secondary-button" disabled={!!busy} onClick={back}><ArrowLeft />返回控制台</button></section>
    {note && <div className="la-message ok" role="status">{note}</div>}
    {busy && <GuardProgress message={busy} stage={stage} scan={scan} />}
    {error && <div className="la-message bad" role="alert">{error}</div>}
    {started && <article className="la-card"><h2>{started.ok ? '已完成启动观察' : '启动未完成'}</h2><p>{started.message}</p>
      <div className="la-row"><button className="la-main" onClick={sessions}><Activity />查看会话与诊断</button></div></article>}
    {!busy && !report && !started?.ok && <div className="la-row">
      {scope && <button className="secondary-button" onClick={() => void inspect(scope)}><RefreshCw />重试当前范围</button>}
      <button className="secondary-button" data-guard-rediscover onClick={() => { select(undefined); void inspect() }}><RefreshCw />重新发现当前版本的清单</button>
      {fixed && <button className="secondary-button" onClick={() => void fix(true)}><RotateCcw />撤销清单修复</button>}
      <button className="la-link" onClick={sessions}>查看会话记录</button></div>}
    {report && !busy && <>
      <article className="la-card">
        <div className="la-split"><div className={'la-head ' + (!report.canLaunch ? 'bad' : report.requiresAcknowledgement ? 'caution' : 'ok')}>{icon}
          <div><h2>{!report.canLaunch ? '存在阻断项' : report.requiresAcknowledgement ? '确认风险后可启动' : '未发现启动阻断项'}</h2>
            <p>{report.sourceLabel} · {report.version} · Build {report.buildId}</p></div></div>
          <button className="secondary-button" onClick={() => void inspect(scope)}><RefreshCw />重新检查</button>
        </div>
        {report.timing && <p data-guard-timing>本轮检查 {(report.timing.total / 1000).toFixed(1)} 秒 · 文件完整性 {(report.timing.integrity / 1000).toFixed(1)} 秒 · 兼容性 {(report.timing.compatibility / 1000).toFixed(1)} 秒，不含启动复检与游戏载入。</p>}
        <div className="la-context"><div><small>检查范围</small>{report.contexts.length ? <select aria-label="检查范围" value={scope ?? ''} onChange={event => void inspect(event.target.value || undefined)}>
          {!scope && <option value="">{report.scopeLabel}</option>}{report.contexts.map(c => <option key={c.path} value={c.path}>{c.kind === 'save' ? '存档 · ' + c.path.split(/[\\/]/).at(-3) : '服务器'} · {c.name}</option>)}
        </select> : <b>{report.scopeLabel}</b>}</div>
          <div><small>文件校验</small><b>{report.source === 'Steam' ? '由 Steam 管理' : report.checkedFiles.toLocaleString() + ' 个文件'}</b></div>
          <div><small>启用 / 安装</small><b>{report.context?.modIds.length ?? '—'} / {report.installedMods} MOD</b></div>
        </div>
        {report.source === 'Frozen' && report.localModsOnly !== undefined && <p data-guard-source>
          {report.localModsOnly ? '仅从本版缓存加载 MOD，保留 Steam 登录。缺失项请先在 MOD 中心补齐。'
            : '显式联机启动参数沿用原有 MOD 来源设置。'}</p>}
        <VramPanel data={report.vram} graphics={graphics} />
        {report.requiresAcknowledgement && report.canLaunch && <label className="la-accept"><input type="checkbox" checked={accepted} onChange={e => setAccepted(e.target.checked)} />我已核对下方风险，确认按当前配置启动</label>}
        <div className="la-row"><button data-guard-launch className="la-main" disabled={!report.canLaunch || (report.requiresAcknowledgement && !accepted)} onClick={() => void launch()}><Play />{report.resume ? '复检并继续世界' : '复检并启动'}</button>
          <button className="la-link" onClick={mods}>打开 MOD 中心<ChevronRight /></button><button className="la-link" onClick={analysis}>维护工具<ChevronRight /></button>
          {repairMods && report.context?.kind === 'save' && <button className="la-link" data-guard-mod-repair onClick={() => repairMods(report.context!.path)}>检查并修复 MOD<ChevronRight /></button>}
          {fixed && <button className="la-link" onClick={() => void fix(true)}><RotateCcw />撤销清单修复</button>}</div>
      </article>
      {!!report.context?.missingModIds.length && <article className="la-card"><h2>查找缺失 MOD</h2>
        <p>选择 Mod ID 填入下载管理器，核对来源后再检索。工坊项目号和 Mod ID 可能不同。</p>
        <div className="la-row">{report.context.missingModIds.map(id =>
          <button className="la-filter" key={id} onClick={() => search(id)}>{id}</button>)}</div></article>}
      {plan && <article className="la-card"><h2>清单修复预览</h2><p>{plan.target?.name} · 应用前会备份配置，完成后重新检查。不会自动启动。</p>
        <p>新增 {plan.addedModIds.join('、') || '无'}　移除 {plan.removedModIds.join('、') || '无'}</p>
        <details><summary>查看完整加载顺序和工坊清单</summary><code>{plan.orderedModIds.join(' → ')}</code><code>{plan.workshopIds.join('、') || '未指定工坊项目'}</code></details>
        {plan.warnings.concat(plan.blockers).map((text, i) => <p key={i}>{text}</p>)}
        <div className="la-row"><button className="secondary-button" disabled={!plan.canApply} onClick={() => void fix()}>确认备份并修复</button></div></article>}
      <article className="la-card"><div className="la-split"><h2>检查结果</h2><small>{formatTime(report.checkedAt)}</small></div>
        <div className="la-row">{severities.map(s => <button key={s} className="la-filter" aria-pressed={level === s} onClick={() => setLevel(s)}>{labels[s]} {report.findings.filter(f => f.severity === s).length}</button>)}</div>
        {!findings.length && <p>本次检查没有{labels[level]}项。</p>}
        {findings.map((f, i) => <details key={level + i} open={!i}><summary>{f.title}</summary><p>{f.summary}</p>
          {!!f.modIds.length && <code>{f.modIds.join('、')}</code>}<p>{f.action}</p></details>)}
      </article>
    </>}
  </div>
}

function DiagnosticExport({ id }: { id: string }) {
  const [preview, setPreview] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const run = async (save: boolean) => {
    setBusy(true)
    setMessage('')
    try {
      if (save) {
        if (await window.vault.care.saveDiagnostic(id, preview)) setMessage('已保存到所选文件。')
      } else setPreview(await window.vault.care.diagnostic(id))
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }
  return <div className="va-summary">
    <button className="la-link" disabled={busy} data-diagnostic="preview" onClick={() => void run(false)}>
      {preview ? '重新生成摘要' : '预览脱敏诊断摘要'}</button>
    {preview && <>
      <p>仅包含状态、版本与统计数。不含原始日志、账号、路径、MOD 名称或存档。请核对下方内容，不会自动发送。</p>
      <pre>{preview}</pre>
      <button className="la-link" disabled={busy} data-diagnostic="save" onClick={() => void run(true)}>另存为 TXT</button>
      <button className="la-link" disabled={busy} onClick={() => { setPreview(''); setMessage('') }}>收起</button>
    </>}
    {message && <p role="status">{message}</p>}
  </div>
}

export function SessionWorkspace({ back }: Pick<Nav, 'back'>) {
  const [sessions, setSessions] = useState<GameSession[]>([])
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    let timer = 0
    let loadingHistory = false
    const load = async () => {
      if (disposed || loadingHistory) return
      loadingHistory = true
      try {
        const history = await window.vault.sessions()
        if (!disposed) { setSessions(history); setError('') }
      } catch (e) { if (!disposed) setError(errorText(e)) }
      finally {
        loadingHistory = false
        if (!disposed) {
          setLoading(false)
          if (!document.hidden) timer = window.setTimeout(load, 4000)
        }
      }
    }
    const visibility = () => {
      window.clearTimeout(timer)
      if (!document.hidden) void load()
    }
    document.addEventListener('visibilitychange', visibility)
    void load()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])
  const session = sessions.find(s => s.id === selected) ?? sessions[0]
  const diff = session?.comparison
  return <div className="launch-space" data-workspace="sessions">
    <section className="page-heading enter"><div><span className="eyebrow">SESSION HISTORY</span><h1>会话诊断</h1>
      <p>记录启动、菜单、世界与退出证据。请保持启动器运行，以便持续观察。</p></div>
      <button className="secondary-button" onClick={back}><ArrowLeft />控制台</button></section>
    {error && <div role="alert" className="la-message bad">{error}</div>}
    {loading ? <div className="la-message"><LoaderCircle className="spin" />读取记录…</div> : !session ?
      <article className="la-card"><div className="la-head"><FileClock /><h2>尚未记录启动会话</h2></div><p>通过控制台启动后，本页会按时间保留记录。游戏日志可能包含其他世界的内容，只分析本次启动后新增的部分。</p>
        <button className="la-link" onClick={back}>返回控制台 <ArrowRight /></button></article> :
      <div className="la-history">
        <aside className="la-card"><h3>最近会话</h3>{sessions.map(s => <button key={s.id} aria-pressed={s.id === session.id} onClick={() => setSelected(s.id)}>
          <b>{s.source === 'Steam' ? 'Steam' : '冻结版'} · {s.version}</b><small>{formatTime(s.startedAt)}</small><span>{statusLabels[s.status]}</span></button>)}</aside>
        <div key={session.id}>
          <article className="la-card">
            <span className="eyebrow">{statusLabels[session.status]} · BUILD {session.buildId}</span>
            <h2>{session.summary}</h2><p>{session.suggestion}</p>
            <div className="la-context"><div><small>启动</small><b>{formatTime(session.startedAt)}</b></div><div><small>退出 / 观察截止</small><b>{formatTime(session.endedAt ?? session.updatedAt)}</b></div><div><small>PID / 退出码</small><b>{session.pid ?? '—'} / {session.exitCode ?? '未知'}</b></div></div>
            <div className="la-row">{[['主菜单', session.menuSeen], ['进入世界', session.worldSeen]].map(([label, seen]) => <span className={seen ? 'ok' : ''} key={String(label)}>{seen && <CheckCircle2 />} {label} · {seen ? '有日志证据' : '未确认'}</span>)}</div>
            {session.backupNote && <p>退出保护 · {session.backupNote}</p>}
            <DiagnosticExport id={session.id} />
            <VramPanel data={session.vram} session />
            <SessionEvidencePanel session={session} />
            {!!session.loads?.length && <div data-session-loads>
              {session.loads.map((load, i) => <div className="la-row" data-session-load key={i}>
                <b>载入 {i + 1}</b>
                <span>{load.seconds === null ? '耗时未确认' : load.seconds + ' 秒'}</span>
                <span className={load.entered ? 'ok' : ''}>{load.entered ? '已入场' : '入场未确认'}</span>
                <span>{load.saveSeen ? '有保存日志' : '保存未确认'}</span>
                {load.target !== 'unknown' && <span>{load.target === 'matched' ? '所选世界' : '其他世界'}</span>}
                {!!load.mods && <span>MOD {load.mods} 项 · {load.order === 'matched' ? '顺序一致' : load.order === 'different' ? '与清单不同' : '顺序未核对'}</span>}
              </div>)}
              <small>每轮按游戏日志单独统计。保存日志仅说明开始写入，存档是否可用需重载确认。</small>
            </div>}
            <details><summary>启动前检查范围 · {session.context === 'installed' ? '库存' : session.context === 'server' ? '服务器清单' : '存档清单'} · {session.modIds.length} 个 MOD</summary>
              <code>{session.modIds.join(' → ') || '未确定启用清单'}</code></details>
            <ModSources session={session} key={session.id} />
          </article>
          <FieldReview session={session} />
          <article className="la-card"><h2>日志证据 · {session.evidence.length} 组</h2>
            {!session.evidence.length && !session.storageWarnings && <p>暂未捕获可分类的错误。</p>}
            {session.evidence.map((e, i) => <details key={i} open={!i}><summary>{logLabels[e.kind]} · {e.count} 次 {e.modId && ' · 相关 MOD ' + e.modId}</summary><code>{e.message}</code></details>)}
            {session.storageWarnings && <StorageWarnings session={session} previous={sessions.find(s => s.id === diff?.sessionId)} />}
            {session.limitations.map((note, i) => <p key={i}>{note}</p>)}
          </article>
          <article className="la-card"><h2>与上次正常退出的会话比较</h2>
            {!diff ? <p>暂无可比较的正常记录。</p> : <>
              <p>{formatTime(diff.startedAt)} · {diff.version} · Build {diff.buildId}</p>
              <p>版本{diff.versionChanged ? '有变化' : '相同'}，加载顺序{diff.orderChanged ? '有变化' : '未发现变化'}。</p>
              <p>新增 {diff.added.join('、') || '无'}</p><p>移除 {diff.removed.join('、') || '无'}</p>
            </>}
          </article>
        </div>
      </div>}
  </div>
}
