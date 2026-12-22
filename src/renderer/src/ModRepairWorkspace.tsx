import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Download, History, ListChecks, RotateCcw, ScanSearch, Search, ShieldCheck, Wrench } from 'lucide-react'
import type {
  ModRepairChoice, ModRepairIssue, ModRepairOptions, ModRepairPreview,
  ModRepairReceipt, ModRepairResult, ModRepairScan
} from '../../shared/mod-repair'
import { useOperation } from './Preservation'
import './mod-repair.css'

type Props = {
  target: string
  label: string
  scope?: string
  search(id: string): void
  changed(): Promise<void>
}

const sources = { frozen: '冻结副本', workshop: '本机工坊', archive: '本地压缩包' }
const types = { missing: '缺失', damaged: '受损', dependency: '依赖缺失', ambiguous: '需核对' }
const states = { applied: '已修复', undone: '已回滚', pending: '修复中断' }
const size = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB'
const sourceName = (source: ModRepairChoice) => [source.kind === 'frozen' ? '' : sources[source.kind], source.label, source.workshopId].filter(Boolean).join(' · ')
const title = (issue: ModRepairIssue) => issue.modId || issue.directory || '无法识别的 MOD'
const suggested = (issue: ModRepairIssue) => !issue.blocker && !!issue.recommended

function RepairRow({ issue, choice, checked, choose, toggle, search }: {
  issue: ModRepairIssue
  choice: string | undefined
  checked: boolean
  choose(id: string): void
  toggle(): void
  search(id: string): void
}) {
  const source = issue.choices.find(item => item.id === (choice ?? issue.recommended))
  const id = issue.modId
  return <div className="mr-row" data-mod-repair="issue" data-mod={id} data-kind={issue.kind}>
    <div>
      <label className="mr-pick">
        <input type="checkbox" disabled={!!issue.blocker || !source} checked={checked} onChange={toggle} />
        <strong>{title(issue)}</strong><span>{types[issue.kind]}</span>
      </label>
      <small>{issue.reason}</small>
      {issue.directory && <small>目标目录 · {issue.directory}</small>}
      {!!issue.requiredBy.length && <small>由 {issue.requiredBy.join('、')} 依赖</small>}
    </div>
    <div>
      {issue.blocker ? <small className="warning">{issue.blocker}</small> :
        !issue.choices.length ? <small className="warning">本机未找到匹配来源</small> : <>
          <select data-mod-repair="source" aria-label={title(issue) + ' 的修复来源'}
            value={source?.id ?? ''} onChange={e => choose(e.target.value)}>
            {!issue.recommended && <option value="">请选择来源</option>}
            {issue.choices.map(item => <option key={item.id} value={item.id}>
              {item.id === issue.recommended ? '自动匹配 · ' : ''}{sourceName(item)}
            </option>)}
          </select>
          {source ? <>
            <small>{sourceName(source)}</small>
            {!!source.requires.length && <small>依赖 · {source.requires.join('、')}</small>}
          </> : <small className="warning">先核对来源，再勾选此项</small>}
        </>}
      {id && (!!issue.blocker || !issue.choices.length) && <button type="button" className="pv-link"
        data-mod-repair="search" onClick={() => search(id)}><Download />在下载中心搜索</button>}
    </div>
  </div>
}

function ChangeList({ plan }: { plan: ModRepairPreview }) {
  return <>
    <h3><ShieldCheck />修复预览 <small>{plan.items.length} 项</small></h3>
    {plan.items.length > 0 && <>
      <div className="pv-stats">
        <span>补入 <b>{plan.items.filter(item => item.action === 'add').length}</b></span>
        <span>还原 <b>{plan.items.filter(item => item.action === 'restore').length}</b></span>
        <span>共 {plan.items.reduce((n, item) => n + item.files, 0)} 个文件 · {size(plan.items.reduce((n, item) => n + item.bytes, 0))}</span>
      </div>
      <div className="pv-list">
        {plan.items.map(item => <div key={item.directory} className="mr-row" data-mod-repair="change"
          data-mod={item.modId} data-action={item.action} data-dependency={item.dependency}>
          <div>
            <strong>{item.modId}{item.dependency && ' · 自动补入依赖'}</strong>
            <small>目标目录 · {item.directory}</small>
          </div>
          <div>
            <span className="mr-diff">{item.action === 'add' ? '缺失' : '受损'} <ArrowRight />
              {item.action === 'add' ? '补入' : '按原始指纹还原'} · {item.files} 个文件 · {size(item.bytes)}</span>
            <small>来源 · {item.source}</small>
            {item.luaFiles > 0 && <small className="warning">含 {item.luaFiles} 个 Lua 脚本，启用后可在游戏内执行</small>}
          </div>
        </div>)}
      </div>
    </>}
    {plan.warnings.map((note, i) => <p className="warning" key={i}>{note}</p>)}
    {plan.blockers.map((note, i) => <div key={i} className="pv-info failure" role="alert">{note}</div>)}
  </>
}

function RepairPanel({ target, scope, search, changed }: Props) {
  const { busy, run, status } = useOperation()
  const [options, setOptions] = useState<ModRepairOptions>(scope ? { contextPath: scope.replace(/[\\/]mods\.txt$/i, '') } : {})
  const [contexts, setContexts] = useState<ModRepairScan['contexts']>([])
  const [scan, setScan] = useState<ModRepairScan>()
  const [selected, setSelected] = useState<string[]>([])
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [plan, setPlan] = useState<ModRepairPreview>()
  const [confirmed, setConfirmed] = useState(false)
  const [last, setLast] = useState<ModRepairReceipt | null>(null)
  const [reverting, setReverting] = useState(false)
  const feedback = useRef<HTMLDivElement>(null)
  const details = useRef<HTMLElement>(null)
  const pending = last?.status === 'pending'
  // A scan lists dependencies from every possible source. Leave dependent
  // selections to preview unless an installed MOD already needs them.
  const problems = new Set(scan?.issues.map(issue => issue.modId))
  const auto = scan?.issues.filter(issue => suggested(issue) &&
    (issue.kind !== 'dependency' || issue.requiredBy.some(id => !problems.has(id)))) ?? []
  const canApply = !!plan?.token && plan.items.length > 0 && !plan.blockers.length && !pending

  function resetReview() {
    setPlan(undefined)
    setConfirmed(false)
    setReverting(false)
  }
  function clearScan() {
    resetReview()
    setScan(undefined)
    setSelected([])
    setChoices({})
  }
  function edit(update: ModRepairOptions) {
    clearScan()
    setOptions({ ...options, ...update })
  }
  async function load(request: ModRepairOptions) {
    clearScan()
    const next = await window.vault.modRepair.scan(target, request)
    setContexts(next.contexts)
    setLast(next.last)
    setScan(next)
  }
  function inspect(input: ModRepairOptions) {
    const request = { ...input, modId: input.modId?.trim() || undefined }
    setOptions(request)
    return run('正在核对 MOD 清单、文件指纹和本机来源…', () => load(request))
  }
  useEffect(() => {
    const timer = window.setTimeout(() => void inspect(options), 0)
    return () => window.clearTimeout(timer)
  }, [])
  useEffect(() => {
    if (busy) return
    if (plan) details.current?.scrollIntoView({ block: 'nearest' })
    else if (feedback.current?.hasChildNodes()) feedback.current.scrollIntoView({ block: 'nearest' })
  }, [busy, plan])

  const preview = () => run('正在检查依赖、目录冲突和文件差异…', async () => {
    if (!scan || !selected.length || pending) return
    resetReview()
    setPlan(await window.vault.modRepair.preview(target, { revision: scan.revision, options, selected, choices }))
  })
  const commit = (message: string, work: () => Promise<ModRepairResult>) => run(message, async () => {
    clearScan()
    let result: ModRepairResult
    try {
      result = await work()
    } catch (error) {
      // A failed apply can leave an interrupted transaction. Refresh its receipt before allowing another attempt.
      try { await load(options) } catch { /* Keep the original failure visible. */ }
      throw error
    }
    setLast(result.receipt)
    const notes = [result.message, result.warning]
    try { await changed() } catch { notes.push('版本摘要未刷新，请重新检查。') }
    try { await load(options) } catch { notes.push('修复记录已保存，请重新扫描 MOD。') }
    return notes.filter(Boolean).join('\n')
  })
  function apply() {
    const token = plan?.token
    if (!confirmed || !canApply || !token) return
    return commit('正在备份并修复 MOD，请勿启动游戏…', () => window.vault.modRepair.apply(target, token, true))
  }
  function revert() {
    if (!reverting || !last || last.status === 'undone') return
    return commit('正在核对修复记录并恢复原目录和指纹清单…', () => pending
      ? window.vault.modRepair.recover(target, last.id) : window.vault.modRepair.undo(target, last.id))
  }

  return <>
    {status && <div ref={feedback}>{status}</div>}
    <fieldset disabled={busy}>
      <form onSubmit={e => { e.preventDefault(); void inspect(options) }}>
        <div className="lib-fields">
          <label>检查范围
            <select aria-label="MOD 检查范围" data-mod-repair="scope" value={options.contextPath ?? ''}
              onChange={e => edit({ contextPath: e.target.value || undefined })}>
              <option value="">默认启用清单</option>
              {options.contextPath && !contexts.some(c => c.path === options.contextPath) &&
                <option value={options.contextPath}>{options.contextPath}</option>}
              {contexts.map(c => <option key={c.path} value={c.path}>{c.name}</option>)}
            </select>
          </label>
          <label>定向检查
            <input type="search" data-mod-repair="id" placeholder="填写准确的 MOD ID，留空检查全部"
              value={options.modId ?? ''} onChange={e => edit({ modId: e.target.value })} />
          </label>
        </div>
        {options.contextPath && <small>只读清单 · {options.contextPath}</small>}
        <div className="pv-actions">
          <label className="pv-ack"><input type="checkbox" data-mod-repair="workshop" checked={!!options.workshop}
            onChange={e => edit({ workshop: e.target.checked })} />同时检查本机工坊文件</label>
          <label className="pv-ack"><input type="checkbox" data-mod-repair="archives" checked={!!options.archives}
            onChange={e => edit({ archives: e.target.checked })} />同时检查本地 ZIP</label>
        </div>
        <p>默认从冻结副本和历史快照中匹配。未指定 ID 时会核对全部已安装 MOD 的原始指纹。不会改写存档、启用清单或 Steam 订阅。</p>
        <div className="pv-actions">
          <button className="secondary-button" type="submit" data-mod-repair="scan"><ScanSearch />{options.modId ? '定向扫描' : '扫描缺失与受损项'}</button>
          {(options.contextPath || options.modId) && <button className="pv-link" type="button"
            onClick={() => void inspect({ ...options, contextPath: undefined, modId: undefined })}>检查默认清单</button>}
        </div>
      </form>

      {last && <article data-mod-repair="receipt" data-status={last.status}>
        <h3><History />最近修复记录 <small>{states[last.status]}</small></h3>
        <small>{new Date(last.date).toLocaleString('zh-CN', { hour12: false })} · {last.directories.length} 个目录</small>
        <code>{last.path}</code>
        {pending && <p className="warning">上次操作中断。请先恢复修复前的状态，再继续修复。</p>}
        {last.status !== 'undone' && (reverting ? <>
          <p>以下目录与指纹清单将恢复到修复前的状态。修复时新增的目录会移除。</p>
          <div className="pv-list"><code>{last.directories.join('\n')}</code></div>
          <div className="pv-actions">
            <button className="secondary-button" data-mod-repair="undo-confirm" onClick={revert}><RotateCcw />{pending ? '确认恢复原状' : '确认回滚'}</button>
            <button className="pv-link" onClick={resetReview}>取消</button>
          </div>
        </> : <div className="pv-actions">
          <button className="pv-link" data-mod-repair="undo" onClick={() => { resetReview(); setReverting(true) }}>
            <RotateCcw />{pending ? '从备份恢复中断的修复' : '回滚上次修复'}
          </button>
        </div>)}
      </article>}
      {scan && !pending && !reverting && <article data-mod-repair="results">
        <h3><ListChecks />扫描结果 <small>{scan.issues.length} 项</small></h3>
        {!!scan.warnings.length && <details open={scan.warnings.length <= 2}>
          <summary className="warning">扫描提醒 · {scan.warnings.length} 项</summary>
          <div className="pv-list">{scan.warnings.map((note, i) => <p key={i}>{note}</p>)}</div>
        </details>}
        {scan.issues.length === 0 ? <p>本次检查范围内未发现待修复项。</p> : <>
          <p>选择要修复的项目。预览会自动补入所选来源缺少的依赖。存在多个来源时，请先手动指定。</p>
          <div className="pv-actions">
            <button className="pv-link" data-mod-repair="select-auto" disabled={!auto.length}
              onClick={() => {
                resetReview()
                setSelected(auto.map(issue => issue.id))
              }}>仅选自动匹配项（{auto.length}）</button>
            <button className="pv-link" disabled={!selected.length} data-mod-repair="clear" onClick={() => { resetReview(); setSelected([]) }}>清空选择</button>
          </div>
          <div className="pv-list">
            {scan.issues.map(issue => <RepairRow key={issue.id} issue={issue} search={search}
              choice={choices[issue.id]} checked={selected.includes(issue.id)}
              toggle={() => {
                resetReview()
                setSelected(ids => ids.includes(issue.id) ? ids.filter(id => id !== issue.id) : [...ids, issue.id])
              }}
              choose={source => {
                resetReview()
                setChoices(prev => {
                  const next = { ...prev }
                  if (source) next[issue.id] = source
                  else delete next[issue.id]
                  return next
                })
                if (!source) setSelected(ids => ids.filter(id => id !== issue.id))
              }} />)}
          </div>
          <div className="pv-actions">
            <button className="pv-primary" data-mod-repair="preview" disabled={!selected.length} onClick={preview}>
              <Search />预览修复（{selected.length}）
            </button>
            <span className="mr-meta">预览不会写入 MOD 目录</span>
          </div>
        </>}
      </article>}
      {plan && <article ref={details} className="pv-plan" data-mod-repair="plan">
        <ChangeList plan={plan} />
        {canApply && <>
          <small>目标版本目录</small>
          <code>{target}</code>
          <label className="pv-ack">
            <input type="checkbox" data-mod-repair="confirm" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            我已核对目标和来源，信任这些文件，确认备份并写入上述 MOD 和指纹清单
          </label>
        </>}
        <div className="pv-actions">
          <button className="pv-primary" data-mod-repair="apply" disabled={!canApply || !confirmed} onClick={apply}>
            <Wrench />备份并修复
          </button>
          <button className="pv-link" onClick={resetReview}>取消预览</button>
        </div>
      </article>}
    </fieldset>
  </>
}

export function ModRepairWorkspace(props: Props) {
  const managed = !!props.target && props.target !== 'Steam'
  return <section className="preserve lib-tools mod-repair enter" data-mod-repair="panel">
    <header>
      <div>
        <span className="eyebrow">MOD REPAIR</span>
        <h2>MOD 补缺与修复</h2>
        <p>修复目标 · {props.label}</p>
        {managed && <code>{props.target}</code>}
      </div>
    </header>
    {managed ? <RepairPanel key={JSON.stringify([props.target, props.scope])} {...props} /> :
      <div className="pv-info">请先在版本库切换到受管冻结版本。</div>}
  </section>
}
