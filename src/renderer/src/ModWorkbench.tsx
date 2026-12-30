import { memo, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useRowAction } from './mod-workbench-action'
import { CheckCircle2, ChevronDown, CircleAlert, FolderOpen, GitBranch, ListOrdered, LoaderCircle, Plus, Redo2, RotateCcw, Search, ShieldAlert, ShieldCheck, Undo2 } from 'lucide-react'
import type { CompatibilityContext, ModCenterEntry, ModCenterSnapshot, ModLoadoutPlan } from '../../shared/types'
import type { DownloadEntry } from '../../shared/mod-download'
import type { LoadoutIssue } from '../../shared/mod-loadout-planner'
import { contextLabel, WorldOrder } from './WorldOrder'
import { ConflictReview } from './ConflictReview'
import { trialIdentity } from './conflict-review'
import { checkDraft, diffOrder, draftKey, editHistory, indexMods, initialDraft, readDraft, serializeDraft, type ModDraft } from './mod-workbench'
import './mod-workbench.css'

type Props = {
  snapshot: ModCenterSnapshot
  context: CompatibilityContext
  search(id: string): void
  exit(): void
  applied(message: string): Promise<void>
}

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)
const kindLabels: Record<LoadoutIssue['kind'], string> = {
  source: '来源', missing: '缺失', duplicate: '重复 ID', conflict: '互斥', cycle: '循环', order: '顺序', dependency: '前置'
}

export function hasModDraft(snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  try { return !!readDraft(localStorage, snapshot, context).draft } catch { return false }
}

function loadDraft(snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  try {
    const { key, draft } = readDraft(localStorage, snapshot, context)
    return { key, draft: draft ?? initialDraft(context), note: draft ? '已恢复本地草稿' : '' }
  } catch (error) {
    return { key: draftKey(snapshot, context), draft: initialDraft(context), note: errorText(error) }
  }
}

// One local scan serves all missing IDs. A manifest match is a lead, not proof
// that the selected game version can load the project.
function useWorkshopCandidates(needed: boolean) {
  const [items, setItems] = useState<DownloadEntry[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!needed || items) return
    let stale = false
    const timer = window.setTimeout(() => {
      void window.vault.downloads.workshop(false).then(rows => {
        if (!stale) setItems(rows)
      }).catch(() => {
        if (!stale) { setFailed(true); setItems([]) }
      })
    }, 250)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [needed, items])
  return { items, failed }
}

function OrderDiff({ before, after, label = 'Mod ID' }: { before: string[]; after: string[]; label?: string }) {
  const rows = diffOrder(before, after)
  if (!rows.length) return <p className="mw-no-diff">{label} 与原清单一致</p>
  return <div className="mw-diff">
    <table>
      <thead><tr><th>{label}</th><th>修改前</th><th>修改后</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td><code>{row.id}</code></td><td>{row.before ?? '—'}</td>
        <td className={row.after === undefined ? 'removed' : row.before === undefined ? 'added' : ''}>
          {row.after === undefined ? '移除' : (row.before === undefined ? '新增 · ' : '') + row.after}
        </td>
      </tr>)}</tbody>
    </table>
  </div>
}

function VerifiedPreview({ plan, busy, apply }: { plan: ModLoadoutPlan; busy: boolean; apply(): void }) {
  const { target, status } = plan
  return <section className={`mod-loadout-preview ${status}`}>
    <div className="mod-loadout-preview-head"><div><span className="eyebrow">VERIFIED PREVIEW</span>
      <h3>{status === 'blocked' ? '存在阻断条件' : status === 'exact' ? '清单已经一致' : '核对修改前后差异'}</h3></div>
      <div className="mod-loadout-diff"><span>启用 <b>+{plan.addedModIds.length}</b></span><span>停用 <b>−{plan.removedModIds.length}</b></span><span>补入前置 <b>{plan.autoAddedDependencies.length}</b></span></div>
    </div>
    {target && <p className="mw-path">{contextLabel(target)} · {target.path}</p>}
    {plan.blockers.map(text => <div className="profile-evidence blocker" key={text}><ShieldAlert />{text}</div>)}
    {plan.warnings.map(text => <div className="profile-evidence warning" key={text}><CircleAlert />{text}</div>)}
    {!!plan.autoAddedDependencies.length && <div className="profile-evidence warning"><GitBranch />自动补入前置 {plan.autoAddedDependencies.join('、')}</div>}
    {target && status === 'different' && <>
      <OrderDiff before={target.modIds} after={plan.orderedModIds} />
      {target.kind === 'server' && <OrderDiff label="WorkshopItems" before={target.workshopIds} after={plan.workshopIds} />}
    </>}
    {status !== 'blocked' && <details><summary>最终加载顺序（{plan.orderedModIds.length}）</summary>
      <ol>{plan.orderedModIds.map((id, index) => <li key={id}><span>{index + 1}</span><code>{id}</code></li>)}</ol>
    </details>}
    <button className="migration-execute" disabled={!target || !plan.canApply || status !== 'different' || !plan.previewToken || busy} onClick={apply}>
      {busy ? <LoaderCircle className="spin" /> : <ShieldCheck />}{busy ? '正在备份并写入' : status === 'exact' ? '无需写入' : status === 'blocked' ? '请先处理阻断项' : '确认应用并保留撤销备份'}
    </button>
  </section>
}

type AddMod = (mod: ModCenterEntry) => void
const AvailableControls = memo(function AvailableControls({ mod, busy, add }: {
  mod: ModCenterEntry; busy: boolean; add: AddMod
}) {
  const disabled = !mod.modId || mod.flags.unresolved
  const reason = mod.version.resolutionIssue || mod.version.sourceUncertainty || (!mod.modId ? '未声明 Mod ID' : '')
  return <>
    <div className="mw-label"><b>{mod.name}</b>
      <code>{mod.modId || '无 ID'} · {mod.workshopId ? 'Workshop ' + mod.workshopId : '本地'}</code>
      {reason ? <span>{reason}</span> : mod.flags.duplicateModId ? <span>重复 ID · 可模拟此来源</span> :
        !!mod.dependencies.require.length && <span className="mw-deps">需要 {mod.dependencies.require.join('、')}</span>}
    </div>
    <button aria-label={'启用 ' + mod.name} title={reason || '加入启用清单'} disabled={busy || disabled}
      onClick={() => add(mod)}><Plus /></button>
  </>
})

type AvailableProps = { mods: ModCenterEntry[]; busy: boolean; add: AddMod }

const AvailableMods = memo(function AvailableMods({ mods, busy, add }: AvailableProps) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const rows = useMemo(() => mods.map(mod => ({
    mod,
    search: [mod.name, mod.modId, mod.workshopId, mod.rootPath].join('\n').toLowerCase(),
    title: mod.version.resolutionIssue || mod.version.sourceUncertainty || (!mod.modId ? '未声明 Mod ID' : mod.rootPath)
  })), [mods])
  const found = rows.some(row => row.search.includes(needle))
  return <section className="mw-available">
    <header><h3>未启用 <b>{mods.length}</b></h3><span>本地与 Workshop 来源</span>
      <input type="search" aria-label="查找未启用的 MOD" placeholder="查找名称、Mod ID、工坊号或路径" value={query} onChange={e => setQuery(e.target.value)} />
    </header>
    <div className="mw-list">
      {rows.map(({ mod, search, title }) => <article key={mod.catalogId} title={title} hidden={!search.includes(needle)}>
        <AvailableControls mod={mod} busy={busy} add={add} />
      </article>)}
      {!found && <p>{mods.length ? '没有匹配项' : '没有其他已安装的 MOD'}</p>}
    </div>
  </section>
}, (a, b) => a.busy === b.busy && a.add === b.add && a.mods.length === b.mods.length && a.mods.every((mod, i) => mod === b.mods[i]))

export function ModWorkbench({ snapshot, context, search, exit, applied }: Props) {
  const [initial] = useState(() => loadDraft(snapshot, context))
  const key = initial.key
  const [history, edit] = useReducer(editHistory, { past: [], current: initial.draft, future: [] })
  const draft = history.current
  const [storageError, setStorageError] = useState('')
  const [busy, setBusy] = useState<'trial' | 'preview' | 'apply' | null>(null)
  const [preview, setPreview] = useState<ModLoadoutPlan | null>(null)
  const [error, setError] = useState('')
  const [panel, setPanel] = useState<'issues' | 'diff' | null>(null)
  const [inspect, setInspect] = useState('')
  const issuePanel = useRef<HTMLDivElement>(null)
  const outcome = useRef<HTMLDivElement>(null)
  const index = useMemo(() => indexMods(snapshot.mods), [snapshot])
  const check = useMemo(() => checkDraft(index, snapshot, context, draft), [index, snapshot, context, draft])
  const workshop = useWorkshopCandidates(check.issues.some(issue => issue.kind === 'missing'))
  const active = useMemo(() => new Set(draft.ids), [draft.ids])
  const available = useMemo(() => snapshot.mods.filter(mod => !mod.modId || !active.has(mod.modId)), [snapshot, active])
  const dirty = useMemo(() => serializeDraft(context, draft), [context, draft])
  const relevant = inspect && check.byIssue.has(inspect) ? check.byIssue.get(inspect)! : check.issues
  const changed = useMemo(() => diffOrder(context.modIds, draft.ids), [context.modIds, draft.ids])
  const edited = history.past.length > 0 || history.future.length > 0
  useEffect(() => {
    if (!edited) return
    try {
      if (dirty) localStorage.setItem(key, dirty)
      else localStorage.removeItem(key)
      setStorageError('')
    } catch { setStorageError('本地存储不可用，离开前请先完成编辑。') }
  }, [key, dirty, edited])
  useEffect(() => {
    if (preview || error) outcome.current?.scrollIntoView({ block: 'nearest' })
  }, [preview, error])

  const change = (next: Parameters<typeof editHistory>[1]) => {
    if (busy) return
    setPreview(null)
    setError('')
    setInspect('')
    edit(next)
  }
  const updateSources = (id: string, catalogId: string, ids = draft.ids) => {
    const choices = new Map(draft.choices)
    if (catalogId && (index.byId.get(id)?.length ?? 0) > 1) choices.set(id, catalogId)
    else choices.delete(id)
    change({ ...draft, ids, choices })
  }
  const add = useRowAction((mod: ModCenterEntry) => {
    if (mod.modId && !active.has(mod.modId)) updateSources(mod.modId, mod.catalogId, [...draft.ids, mod.modId])
  })
  const remove = (id: string) => updateSources(id, '', draft.ids.filter(value => value !== id))
  const inspectIssue = (id: string) => {
    setInspect(id)
    setPanel('issues')
    requestAnimationFrame(() => issuePanel.current?.scrollIntoView({ block: 'nearest' }))
  }
  const checkTrial = async (expected?: string) =>
    trialIdentity((await window.vault.worlds.list()).worlds, snapshot, context, expected)
  const stageTrial = async (ids: string[], expected: string | undefined, remember: (id: string) => void) => {
    if (busy) return
    setBusy('trial')
    try {
      const trialId = await checkTrial(expected)
      remember(trialId)
      change({ ids: [...ids], choices: new Map(), trialId })
      setPanel('diff')
    } finally { setBusy(null) }
  }
  const requestPreview = async () => {
    if (busy) return
    setBusy('preview')
    setError('')
    setPreview(null)
    try {
      if (draft.trialId) await checkTrial(draft.trialId)
      const next = await window.vault.previewModLoadout(context.path, draft.ids)
      if (next.canApply && next.target?.path !== context.path) throw new Error('预览目标不一致，请退出并刷新。')
      if (next.canApply && check.issues.some(item => item.kind === 'duplicate')) {
        throw new Error('重复来源在编辑期间发生变化。请退出工作台并重新扫描，核对当前加载的来源。')
      }
      setPreview(next)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(null) }
  }
  const apply = async () => {
    if (busy || !preview?.previewToken || preview.status !== 'different' || !preview.canApply || preview.target?.path !== context.path) return
    setBusy('apply')
    try {
      if (draft.trialId) await checkTrial(draft.trialId)
      const result = await window.vault.applyModLoadout(context.path, preview.requestedModIds, preview.previewToken)
      if (!result.ok) throw new Error(result.message)
      try { localStorage.removeItem(key) } catch { /* A stale draft is rejected by its baseline. */ }
      await applied(result.message)
    } catch (e) {
      setPreview(null)
      setError(errorText(e))
    } finally { setBusy(null) }
  }

  return <section className="mod-workbench" data-mod-workbench>
    <section className="mod-loadout-bar editing">
      <div className="mod-loadout-copy"><ListOrdered /><div><b>MOD 工作台</b>
        <span>{storageError || (draft === initial.draft && initial.note) || (dirty ? '草稿已自动保存在本机' : '正在查看原清单')} · 尚未写入游戏</span>
      </div></div>
      <label><span>编辑目标</span><select data-scope="mods" disabled title={context.path}><option value={context.path}>{contextLabel(context)}</option></select></label>
      <div className="mod-loadout-actions">
        <button className="secondary-button" disabled={!!busy || !dirty} onClick={() => change(initialDraft(context))}><RotateCcw />还原原清单</button>
        <button className="secondary-button" disabled={!!busy} onClick={exit}>退出编辑</button>
        <button className="tool-action primary" disabled={!!busy} onClick={requestPreview}>
          {busy === 'preview' ? <LoaderCircle className="spin" /> : <ShieldCheck />}{busy === 'preview' ? '正在重新分析' : '生成安全预览'}
        </button>
      </div>
    </section>
    <div ref={outcome}>
      {error && <div role="alert" className="profile-message error"><CircleAlert />{error}</div>}
      {preview && <VerifiedPreview plan={preview} busy={busy === 'apply'} apply={apply} />}
    </div>
    <div className="mw-toolbar">
      <button className={check.blocked ? 'blocked' : check.issues.length ? 'warning' : 'clear'} aria-expanded={panel === 'issues'}
        onClick={() => { setInspect(''); setPanel(panel === 'issues' && !inspect ? null : 'issues') }}>
        {check.blocked ? <ShieldAlert /> : check.issues.length ? <CircleAlert /> : <CheckCircle2 />}
        <span aria-live="polite">{check.issues.length ? `阻断 ${check.blocked} · 建议 ${check.issues.length - check.blocked}` : '实时检查通过'}</span><ChevronDown />
      </button>
      {check.canRepair && <button className="repair" disabled={!!busy} onClick={() => change({ ...draft, ids: check.plan.orderedModIds })}>
        <GitBranch />{check.plan.autoAddedDependencies.length ? '补齐前置并排序' : '修正加载顺序'}
      </button>}
      <button aria-expanded={panel === 'diff'} onClick={() => setPanel(panel === 'diff' ? null : 'diff')}>修改前后 · {changed.length}<ChevronDown /></button>
      <div className="mw-history">
        <button title="撤销上一步" aria-label="撤销上一步" disabled={!!busy || !history.past.length} onClick={() => change('undo')}><Undo2 /></button>
        <button title="重做" aria-label="重做" disabled={!!busy || !history.future.length} onClick={() => change('redo')}><Redo2 /></button>
      </div>
    </div>
    {context.kind === 'save' && <ConflictReview snapshot={snapshot} context={context} index={index}
      busy={!!busy} dirty={!!dirty} stage={stageTrial} />}
    {panel === 'diff' && <OrderDiff before={context.modIds} after={draft.ids} />}
    {panel === 'issues' && <div className="mw-findings" ref={issuePanel}>
      {!check.issues.length && <p>当前草稿未发现缺失前置、声明互斥或顺序问题。应用前仍需重新扫描并核对预览。</p>}
      {relevant.map((item, i) => {
        const [id, dependency] = item.ids
        const modId = dependency || id
        const matches = item.kind === 'missing' ? workshop.items?.filter(entry => entry.workshopId && entry.modIds?.includes(modId)) : []
        const canEnable = item.kind === 'dependency' && !check.selected.get(modId)?.sourceUncertainty && check.selected.has(modId)
        return <article key={i} data-issue={item.kind}>
          <div><strong>{kindLabels[item.kind]}</strong><span>{item.message}</span></div>
          {item.kind === 'duplicate' && <div className="mw-sources">
            <p>选择来源来比较依赖。请在游戏可发现的目录中只保留一个来源，再重新扫描。</p>
            {index.byId.get(id)?.map(source => <div key={source.key}>
              <label><input type="radio" name={'source-' + id} checked={draft.choices.get(id) === source.key} disabled={!!busy}
                onChange={() => updateSources(id, source.key)} />
                <span>{source.name} · {source.workshopId ? 'Workshop ' + source.workshopId : '本地'} · {source.selectedVersion ?? (source.hasCommon ? 'common' : '根目录')}
                  <code>{source.rootPath}</code>{source.sourceUncertainty}</span>
              </label>
              <button title="打开来源目录" aria-label={'打开 ' + source.rootPath} onClick={() => void window.vault.openPath(source.rootPath)}><FolderOpen /></button>
            </div>)}
          </div>}
          <div className="mw-remedies">
            {item.kind === 'missing' && <button disabled={!!busy} onClick={() => search(modId)}><Search />在 MOD 下载中查找 {modId}</button>}
            {item.kind === 'missing' && (!matches ? <span>正在查找本机工坊来源…</span> : !matches.length ?
              <span>{workshop.failed ? '本机工坊清单读取失败' : '本次扫描未识别出匹配的本机工坊 ID'}</span> :
              matches.map(entry => <button key={entry.id} disabled={!!busy} title={entry.title + ' · 迁入前需核对版本'}
                onClick={() => search(entry.workshopId!)}>核对本机候选 {entry.workshopId}</button>))}
            {canEnable && <button disabled={!!busy} onClick={() => change({ ...draft, ids: [...draft.ids, modId] })}>启用 {modId}</button>}
            {item.kind === 'cycle' && <span>请停用构成循环的项目，或检查作者声明的顺序。</span>}
            {(item.kind === 'conflict' || item.kind === 'source' || item.kind === 'missing' || item.kind === 'duplicate') &&
              item.ids.filter(value => active.has(value)).map(value => <button key={value} disabled={!!busy} onClick={() => remove(value)}>停用 {value}</button>)}
          </div>
        </article>
      })}
    </div>}
    <div className="mw-columns">
      <AvailableMods mods={available} busy={!!busy} add={add} />
      <WorldOrder ids={draft.ids} busy={!!busy} selected={check.selected} issues={check.byIssue}
        inspect={inspectIssue} remove={remove} change={ids => change({ ...draft, ids })} />
    </div>
    <p className="mw-note">实时检查依据当前扫描的版本、来源和 MOD 声明。安全预览会重新扫描、补入必需前置并校正顺序。确认后才会备份并修改所选清单。</p>
  </section>
}
