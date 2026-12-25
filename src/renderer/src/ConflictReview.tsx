import { useMemo, useState } from 'react'
import { ChevronDown, GitBranch, Undo2 } from 'lucide-react'
import type { CompatibilityContext, ModCenterSnapshot } from '../../shared/types'
import type { ModIndex } from './mod-workbench'
import { conflictKey, planTrials, recordFinding, restoreInvestigation, results, sameOrder, startInvestigation, undoFinding,
  type Investigation, type Split, type Trial } from './conflict-review'
import './conflict-review.css'

type Props = {
  snapshot: ModCenterSnapshot; context: CompatibilityContext; index: ModIndex
  busy: boolean; dirty: boolean
  stage(ids: string[], expected: string | undefined, remember: (id: string) => void): Promise<void>
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function ConflictReview(props: Props) {
  const [open, setOpen] = useState(false)
  return <section className="cr-panel" data-conflicts>
    <button type="button" data-conflicts-open className="cr-trigger" onClick={() => setOpen(!open)}
      disabled={props.busy} aria-expanded={open}><GitBranch />冲突排查助手<ChevronDown /></button>
    {open && <InvestigationPanel {...props} />}
  </section>
}

function InvestigationPanel({ snapshot, context, index, busy, dirty, stage }: Props) {
  const key = conflictKey(snapshot, context)
  const [initial] = useState(() => {
    try {
      const raw = localStorage.getItem(key)
      return { raw, state: restoreInvestigation(raw, snapshot, context), error: '' }
    } catch (e) { return { raw: null, state: null, error: message(e) } }
  })
  const [state, setState] = useState(initial.state)
  const [raw, setRaw] = useState(initial.raw)
  const [error, setError] = useState(initial.error)
  const [note, setNote] = useState('')
  const [feedback, setFeedback] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [replace, setReplace] = useState(false)
  const [newCase, setNewCase] = useState(false)
  const [filter, setFilter] = useState('')
  const [active, setActive] = useState('all')
  const plan = useMemo(() => state && planTrials(state, snapshot, context, index), [state, snapshot, context, index])
  const perform = (operation: () => void) => {
    setError('')
    setFeedback('')
    try { operation() } catch (e) { setError(message(e)) }
  }
  const save = (next: Investigation, force = false) => {
    if (!force && localStorage.getItem(key) !== raw) throw new Error('另一窗口已修改排查记录。请收起后重新打开。')
    const value = JSON.stringify(next)
    localStorage.setItem(key, value)
    setRaw(value)
    setState(next)
    setNote('')
    setReplace(false)
    setSelected([])
  }
  const reset = <div className="cr-tools">
    <button type="button" disabled={busy} onClick={() => setNewCase(!newCase)}>{newCase ? '取消' : '另开一轮排查'}</button>
    {newCase && <><span>将替换本地排查记录，沿用当前已保存清单。不会恢复游戏文件。</span>
      <button type="button" disabled={busy} onClick={() => perform(() => {
        save(startInvestigation(snapshot, context), true)
        setNewCase(false)
        setActive('all')
      })}>确认替换记录</button></>}
  </div>
  if (!state || !plan) return <><p role="alert">{error}</p>{reset}</>
  const { current, events } = state
  const { candidates, control, a, b, combined, original, observed, cross } = plan
  const tabs: [string, string, Trial][] = [
    ['all', '当前合组', combined], ['a', 'A 组', a], ['b', 'B 组', b], ['fixed', '仅保留项', control], ['base', '起始清单', original]
  ]
  const [, title, trial] = tabs.find(([name]) => name === active)!
  const keep = new Set(control.ids)
  const focus = trial.ids.filter(id => !keep.has(id))
  const matching = sameOrder(trial.ids, context.modIds)
  const canFocus = !!focus.length && focus.length < candidates.length && observed(trial) === 'reproduced'
  const update = (next: Partial<Split>, why: string) => perform(() => {
    save(recordFinding(state, 'fixed', current.fixed, why, { ...current, ...next }))
    setActive('all')
  })
  const addDraft = async () => {
    setError('')
    setFeedback('')
    try {
      await stage(trial.ids, state.trialId, trialId => {
        save({ ...recordFinding(state, 'draft', trial.ids, title), trialId })
      })
      setFeedback('已送入试运行草稿。请核对差异，生成安全预览并确认。实测后回到此处记录结果。')
    } catch (e) { setError(message(e)) }
  }
  const visible = state.base.filter(id => id.toLowerCase().includes(filter.trim().toLowerCase()))
  return <fieldset disabled={busy}>
    <legend>使用已保存的清单分组。建议先记录完整环境的异常，再用试运行副本测试每组。</legend>
    <div className="cr-tools">
      <label><input type="checkbox" checked={current.maps}
        onChange={e => update({ maps: e.target.checked }, e.target.checked ? '保留地图' : '地图可参与分组')} />保留地图</label>
      <label title="起始清单中的硬前置、JAR、原生组件与 ZombieBuddy">
        <input type="checkbox" checked={current.foundations}
          onChange={e => update({ foundations: e.target.checked }, e.target.checked ? '保留前置和组件' : '前置和组件可参与分组')} />保留基础项</label>
      <button type="button" disabled={!events.length} data-conflict-undo onClick={() => perform(() => {
        save(undoFinding(state))
        setActive('all')
        setFeedback('已撤销上一条排查记录。工作台草稿及游戏文件保持原样。')
      })}><Undo2 />撤销排查记录</button>
      <button type="button" onClick={() => perform(() => {
        save(recordFinding(state, 'restart', state.base, '恢复起始分组', startInvestigation(snapshot, { ...context, modIds: state.base }).current))
        setActive('all')
      })}>恢复起始分组</button>
    </div>
    <p>待排查 {candidates.length} 项 · 始终保留 {control.ids.length} 项 · 起始清单 {state.base.length} 项。
      基础项包括清单里的硬前置、JAR 和原生组件。每组都会重新补齐必需前置，可能有重叠。</p>
    {!current.maps && <p className="cr-warning">移除地图再保存可能使副本出现缺块或丢失物品。请保留原档和快照。</p>}
    {cross && <p className="cr-warning">只有合组复现，可能涉及跨组组合。可固定一边，继续拆分另一边。</p>}
    <div className="cr-tools cr-tabs">
      {tabs.map(([name, label, item]) => <button type="button" key={name} aria-pressed={active === name}
        data-conflict-tab={name} onClick={() => { setActive(name); setReplace(false); setError(''); setFeedback(''); setNote('') }}>
        {label} · {item.ids.length}{observed(item) && ' · ' + results[observed(item)!]}
      </button>)}
    </div>
    <details>
      <summary>{title} · 查看实际顺序与前置{matching ? ' · 和当前存档清单一致' : ''}</summary>
      <p>{trial.ids.join(' → ') || '空清单'}</p>
      <p>本组额外补入的硬前置 · {trial.dependencies.join('、') || '无'}</p>
    </details>
    {!!trial.blocks.length && <p className="cr-warning">{trial.blocks.slice(0, 3).join(' ')}</p>}
    {active !== 'all' && active !== 'base' && sameOrder(trial.ids, combined.ids) &&
      <p>前置或保留项使本组与合组相同。可调整保留项，或手工选择要复核的组合。</p>}
    <div className="cr-tools">
      {!matching && <button type="button" disabled={dirty && !replace || !!trial.blocks.length || snapshot.source !== 'Frozen'}
        onClick={() => void addDraft()} data-conflict-draft>送入试运行草稿</button>}
      {!matching && dirty && <label><input type="checkbox" checked={replace}
        onChange={e => setReplace(e.target.checked)} />允许替换现有草稿</label>}
      {canFocus && <button type="button" data-conflict-focus onClick={() => perform(() => {
        save(recordFinding(state, 'split', trial.ids, '继续拆分已复现组', { ...current, focus }))
        setActive('all')
      })}>继续拆分本组</button>}
      {cross && (active === 'a' || active === 'b') && <button type="button"
        onClick={() => update({ fixed: trial.ids, focus: candidates.filter(id => !trial.ids.includes(id)) }, '固定' + title + '继续拆分另一侧')}>
        固定{title}并拆分另一侧</button>}
    </div>
    <small>草稿仅限试运行副本。不会自动修改、启动或还原存档。测试完毕可从「起始清单」送回草稿再核对。恢复清单不会恢复世界数据。</small>
    <input type="text" value={note} onChange={e => setNote(e.target.value)} maxLength={200} aria-label="排查依据"
      placeholder="填写实际症状、位置、复现步骤或怀疑依据" />
    <div className="cr-tools">
      {(['reproduced', 'clean', 'uncertain'] as const).map(action => <button type="button" key={action}
        disabled={!note.trim() || !matching || !!trial.blocks.length} data-observe={action}
        onClick={() => perform(() => save(recordFinding(state, action, trial.ids, note)))}>
        记录{results[action]}</button>)}
    </div>
    {!matching && <small>先在试运行副本核对并应用本组，实测后重新打开工作台。只有清单顺序相同才能记录观察。</small>}
    <details>
      <summary>手动选择、保留或标记组合 · 已选 {selected.length} 项</summary>
      <input type="search" placeholder="按 MOD ID 搜索" aria-label="候选 MOD" value={filter} onChange={e => setFilter(e.target.value)} />
      <div className="cr-list">{visible.map(id => <label key={id}>
        <input type="checkbox" checked={selected.includes(id)}
          onChange={e => setSelected(e.target.checked ? [...selected, id] : selected.filter(other => other !== id))} />
        <bdi>{id}</bdi>{keep.has(id) && <small>保留</small>}
      </label>)}</div>
      <div className="cr-tools">
        <button type="button" disabled={!selected.length} onClick={() => update({ fixed: [...new Set([...current.fixed, ...selected])] }, '手动保留')}>追加保留</button>
        <button type="button" disabled={!current.fixed.length} onClick={() => update({ fixed: [] }, '取消手动保留')}>清空手动保留</button>
        <button type="button" disabled={!selected.some(id => !keep.has(id))} onClick={() => perform(() => {
          save(recordFinding(state, 'split', selected, '手动选定候选组', { ...current, focus: state.base.filter(id => selected.includes(id)) }))
          setActive('all')
        })}>只查所选与保留项</button>
        <button type="button" data-conflict-mark disabled={selected.length < 2 || !note.trim()}
          onClick={() => perform(() => save(recordFinding(state, 'marked', selected, note)))}>标记疑似组合</button>
      </div>
    </details>
    {error && <p role="alert" className="cr-warning">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
    <details><summary>本机排查历史 · {events.length} 条</summary>
      <small>保留最近 50 步。人工观察只对应当次组合，单组未复现仍可能涉及跨组冲突。请勿记录私人信息。</small>
      {[...events].reverse().map((row, i) => <details key={row.at + i}>
        <summary>{results[row.action]} · {row.ids.length} 项 · {new Date(row.at).toLocaleString('zh-CN')}</summary>
        <p>{row.note}</p><p>{row.ids.join(' → ') || '空清单'}</p>
      </details>)}
    </details>
    {reset}
  </fieldset>
}
