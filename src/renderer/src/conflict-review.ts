import type { CompatibilityContext, ModCenterSnapshot } from '../../shared/types'
import type { WorldRow } from '../../shared/world-library'
import { checkDraft, type ModIndex } from './mod-workbench'

export type Split = { maps: boolean; foundations: boolean; fixed: string[]; focus: string[] }
export type Trial = { requested: string[]; ids: string[]; dependencies: string[]; blocks: string[] }
export const results = {
  reproduced: '已复现', clean: '未复现', uncertain: '未完成', marked: '疑似组合',
  split: '缩小范围', fixed: '调整保留项', draft: '送入试运行草稿', restart: '重新分组'
}
export type Action = keyof typeof results
export type Observation = {
  action: Action; at: string; note: string; ids: string[]; before: Split
}
export type Investigation = {
  base: string[]; signature: string; current: Split; events: Observation[]; trialId?: string; prepared?: string[]
}

export function conflictKey(snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  const { version, buildId, jarSha256 } = snapshot.game
  return 'vault.conflicts.v1.' + JSON.stringify([snapshot.source, version, buildId, jarSha256, context.kind, context.path.toLowerCase()])
}

// A trial changes active flags but must not silently change the catalog used
// to interpret prior observations. Keep unresolved or newly added sources too.
const inventory = (snapshot: ModCenterSnapshot) => JSON.stringify(snapshot.mods.map(mod => [
  mod.catalogId, mod.modId, mod.version.selected, mod.version.resolutionIssue, mod.version.sourceUncertainty,
  mod.content.contentDigest, mod.dependencies.require, mod.dependencies.incompatible, mod.dependencies.loadBefore, mod.dependencies.loadAfter
]))
export const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => b[i] === id)

export function startInvestigation(snapshot: ModCenterSnapshot, context: CompatibilityContext): Investigation {
  return {
    base: [...context.modIds], signature: inventory(snapshot), events: [],
    current: { maps: true, foundations: true, fixed: [], focus: [...context.modIds] }
  }
}

export function restoreInvestigation(raw: string | null, snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  if (!raw) return startInvestigation(snapshot, context)
  const state: Investigation = JSON.parse(raw)
  if (!state || state.signature !== inventory(snapshot)) throw new Error('本机 MOD 文件、来源或声明已变化，旧记录不适用于当前清单。')
  const base = new Set(state.base)
  const ids = (list: string[]) => Array.isArray(list) && list.length <= 5000 && list.length === new Set(list).size &&
    list.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && base.has(id) && !/[\x00-\x1f]/.test(id))
  const split = (v: Split) => !!v && typeof v.maps === 'boolean' && typeof v.foundations === 'boolean' && ids(v.fixed) && ids(v.focus)
  if (!ids(state.base) || !split(state.current) || (state.prepared !== undefined && !ids(state.prepared)) ||
    !Array.isArray(state.events) || state.events.length > 50 ||
    (state.trialId !== undefined && !/^[a-f0-9]{64}$/i.test(state.trialId)) || !state.events.every(e =>
      e && Object.hasOwn(results, e.action) && typeof e.note === 'string' && e.note.length <= 200 &&
      Number.isFinite(Date.parse(e.at)) && ids(e.ids) && split(e.before))) throw new Error('排查记录格式无效。')
  if (!sameOrder(state.base, context.modIds) && !(state.prepared && sameOrder(state.prepared, context.modIds)) &&
    !state.events.some(e => e.action === 'draft' && sameOrder(e.ids, context.modIds))) {
    throw new Error('当前清单与起始清单及已准备的试运行组均不同，请核对存档。')
  }
  return state
}

export function trialIdentity(worlds: WorldRow[], snapshot: ModCenterSnapshot, context: CompatibilityContext, expected?: string) {
  const matched = worlds.filter(w => w.contextPath?.toLowerCase() === context.path.toLowerCase())
  const world = matched[0]
  if (context.kind !== 'save' || snapshot.source !== 'Frozen' || matched.length !== 1 || world.copy !== 'trial' ||
    /^Multiplayer/i.test(world.mode) || world.version.replace(/\.0$/, '') !== snapshot.game.version.replace(/\.0$/, '') ||
    !world.buildId || world.buildId !== snapshot.game.buildId || world.modCount !== context.modIds.length ||
    !world.saveId || !/^[a-f0-9]{64}$/i.test(world.saveId) || (expected && expected !== world.saveId)) {
    throw new Error('只能在同一试运行副本准备排查草稿。请从世界首页创建试运行副本，切换后重新进入工作台。')
  }
  return world.saveId
}

// Use the same recursive dependency resolver as the ordinary workbench.
// Soft ordering rules sort selected entries only, never enable an extra MOD.
export function planTrials(state: Investigation, snapshot: ModCenterSnapshot, context: CompatibilityContext, index: ModIndex) {
  const { base, current } = state
  const allowed = new Set(base)
  function plan(wanted: string[]): Trial {
    const ids = new Set(wanted)
    const requested = base.filter(id => ids.has(id))
    const check = checkDraft(index, snapshot, context, { ids: requested, choices: new Map() })
    const blocks = check.issues.filter(issue => issue.kind !== 'dependency' && issue.kind !== 'order').map(issue => issue.message)
    const outside = check.plan.orderedModIds.filter(id => !allowed.has(id))
    if (outside.length) blocks.push('起始清单缺少前置，请先解决依赖。涉及 ' + outside.join('、'))
    return { requested, ids: check.plan.orderedModIds, dependencies: check.plan.autoAddedDependencies, blocks }
  }
  const fixed = new Set(current.fixed)
  for (const m of snapshot.mods) {
    if (!m.modId || !allowed.has(m.modId)) continue
    if (current.maps && m.content.kindCounts?.map) fixed.add(m.modId)
    if (current.foundations) {
      if (m.content.jars || m.content.nativeBinaries || m.modId === 'ZombieBuddy') fixed.add(m.modId)
      for (const id of m.dependencies.require) if (allowed.has(id)) fixed.add(id)
    }
  }
  const control = plan([...fixed])
  const keep = new Set(control.ids)
  const candidates = current.focus.filter(id => !keep.has(id))
  const half = Math.ceil(candidates.length / 2)
  const left = candidates.slice(0, half)
  const right = candidates.slice(half)
  const a = plan([...keep, ...left])
  const b = plan([...keep, ...right])
  const combined = plan([...keep, ...candidates])
  const original = plan(base)
  if (!sameOrder(original.ids, base)) original.blocks.push('起始顺序需要调整，无法精确还原，请先核对原备份。')
  const observed = (trial: Trial) => [...state.events].reverse().find(e =>
    ['clean', 'reproduced', 'uncertain'].includes(e.action) && sameOrder(e.ids, trial.ids))?.action
  const cross = !!left.length && !!right.length && observed(a) === 'clean' && observed(b) === 'clean' &&
    observed(combined) === 'reproduced'
  return { control, candidates, a, b, combined, original, observed, cross, plan }
}

export function recordFinding(state: Investigation, action: Action, ids: string[], note: string, next = state.current): Investigation {
  if (['reproduced', 'clean', 'uncertain', 'marked'].includes(action) && !note.trim()) throw new Error('请记录实际现象或怀疑依据。')
  if (note.length > 200 || (action === 'marked' && ids.length < 2)) throw new Error('组合至少选择两个 ID，记录最多 200 字。')
  if (ids.some(id => !state.base.includes(id))) throw new Error('本组包含起始清单外的依赖，请先核对。')
  const entry = { action, at: new Date().toISOString(), note: note.trim(), ids: [...ids], before: state.current }
  return { ...state, current: next, events: [...state.events.slice(-49), entry],
    ...(action === 'draft' ? { prepared: [...ids] } : {}) }
}

export function undoFinding(state: Investigation): Investigation {
  const last = state.events.at(-1)
  return !last ? state : { ...state, current: last.before, events: state.events.slice(0, -1) }
}
