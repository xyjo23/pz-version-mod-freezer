import type { CompatibilityContext, CompatibilityModRecord, ModCenterEntry, ModCenterSnapshot } from '../../shared/types'
import { planModLoadout, type LoadoutIssue } from '../../shared/mod-loadout-planner'
import { groupModCandidates } from '../../shared/mod-sources'

export type ModDraft = { ids: string[]; choices: Map<string, string>; trialId?: string }
export type DraftHistory = { past: ModDraft[]; current: ModDraft; future: ModDraft[] }
export const initialDraft = (context: CompatibilityContext): ModDraft => ({ ids: [...context.modIds], choices: new Map() })

export function editHistory(state: DraftHistory, next: ModDraft | 'undo' | 'redo'): DraftHistory {
  const { past, current, future } = state
  if (next === 'undo') return past.length ? { past: past.slice(0, -1), current: past.at(-1)!, future: [current, ...future] } : state
  if (next === 'redo') return future.length ? { past: [...past, current], current: future[0], future: future.slice(1) } : state
  return { past: [...past.slice(-39), current], current: next, future: [] }
}

const baseline = (c: CompatibilityContext) => JSON.stringify([c.modIds, c.workshopIds, c.workshopItemsDeclared])

function draftScope(snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  const { version, buildId, jarSha256 } = snapshot.game
  return JSON.stringify([snapshot.source, version, buildId, jarSha256, context.kind, context.path.toLowerCase()])
}

export function draftKey(snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  return 'vault.mods.draft.v2.' + draftScope(snapshot, context) + '.' + baseline(context)
}

// Reuse a legacy slot only when its original list still matches. A different
// baseline always edits its own slot, including after a save is restored.
export function readDraft(storage: Pick<Storage, 'getItem'>, snapshot: ModCenterSnapshot, context: CompatibilityContext) {
  const key = draftKey(snapshot, context)
  const value = storage.getItem(key)
  if (value !== null) return { key, draft: parseDraft(context, value) }
  const legacy = 'vault.mods.draft.v1.' + draftScope(snapshot, context)
  const draft = parseDraft(context, storage.getItem(legacy))
  return { key: draft ? legacy : key, draft }
}

// Store only the editing intent. Neither the safety preview nor its token survives navigation.
export function serializeDraft(context: CompatibilityContext, draft: ModDraft): string | null {
  if (!draft.choices.size && JSON.stringify(context.modIds) === JSON.stringify(draft.ids)) return null
  return JSON.stringify({ base: baseline(context), ids: draft.ids, choices: [...draft.choices], trialId: draft.trialId })
}

export function parseDraft(context: CompatibilityContext, value: string | null): ModDraft | null {
  if (value === null) return null
  const data = JSON.parse(value)
  const validId = (entry: unknown) => typeof entry === 'string' && entry.trim() === entry && entry.length > 0 && entry.length <= 512 && !/[\r\n,;{}=]/.test(entry)
  if (!data || !Array.isArray(data.ids) || data.ids.length > 5000 || !data.ids.every(validId) || data.ids.length !== new Set(data.ids).size ||
    !Array.isArray(data.choices) || data.choices.length > 5000 || data.choices.some((pair: unknown) => !Array.isArray(pair) || pair.length !== 2 || !pair.every(validId))) {
    throw new Error('本地草稿格式无效，已重新读取原清单。')
  }
  if (data.base !== baseline(context)) throw new Error('原清单已变更，已跳过旧草稿。请按最新清单编辑。')
  if (data.trialId !== undefined && (context.kind !== 'save' || typeof data.trialId !== 'string' || !/^[0-9a-f]{64}$/i.test(data.trialId))) {
    throw new Error('试运行副本标识无效，已跳过排查草稿。')
  }
  return { ids: data.ids, choices: new Map(data.choices), ...(data.trialId ? { trialId: data.trialId } : {}) }
}

export function diffOrder(before: string[], after: string[]) {
  const previous = new Map(before.map((id, i) => [id, i + 1]))
  const current = new Map(after.map((id, i) => [id, i + 1]))
  const rows = [...new Set([...after, ...before])].map(id => ({
    id, before: previous.get(id), after: current.get(id)
  }))
  return rows.filter(row => row.before !== row.after)
}

export function indexMods(mods: ModCenterEntry[]) {
  const records = mods.map((mod): CompatibilityModRecord => ({
    name: mod.name, modId: mod.modId, key: mod.catalogId, workshopId: mod.workshopId, source: mod.source,
    rootPath: mod.rootPath, active: mod.active, sourceIssue: mod.version.resolutionIssue,
    sourceUncertainty: mod.version.sourceUncertainty, hasCommon: mod.version.hasCommon,
    selectedVersion: mod.version.selected, variants: mod.version.variants, versionMin: mod.version.minimum,
    versionMax: mod.version.maximum, require: mod.dependencies.require, incompatible: mod.dependencies.incompatible,
    loadAfter: mod.dependencies.loadAfter, loadBefore: mod.dependencies.loadBefore
  }))
  return { records, byId: groupModCandidates(records) }
}

export type ModIndex = ReturnType<typeof indexMods>

export function checkDraft(index: ModIndex, snapshot: ModCenterSnapshot, context: CompatibilityContext, draft: ModDraft) {
  const { ids, choices } = draft
  const { records, byId } = index
  const selected = new Map<string, CompatibilityModRecord>()
  for (const [id, candidates] of byId) {
    const source = candidates.length === 1 ? candidates[0] : candidates.find(item => item.key === choices.get(id))
    if (source) selected.set(id, source)
  }
  // Filtering is strictly for asking "what if this were the only source?".
  // Keep every duplicate blocker even when we can simulate that source's dependencies.
  const simulated = choices.size ? records.filter(item => !item.modId || item.sourceIssue || !selected.has(item.modId) || selected.get(item.modId) === item) : records
  const plan = planModLoadout(simulated, context.modIds, ids, context.kind === 'server' ? context.workshopIds : null,
    snapshot.game.version, context.workshopItemsDeclared)
  const issues: LoadoutIssue[] = [...plan.issues]
  for (const id of plan.orderedModIds) {
    if ((byId.get(id)?.length ?? 0) > 1 && selected.has(id)) {
      issues.push({ kind: 'duplicate', ids: [id], message: `“${id}”仍有多份来源。当前仅模拟所选来源的依赖，清单无法指定加载路径。` })
    }
  }
  if (snapshot.completeness !== 'complete') issues.push({ kind: 'source', ids: [], message: '文件证据不完整，请核对不可读项目后重新扫描。' })
  if (!snapshot.game.jarSha256 || snapshot.game.status === 'cache-only' || snapshot.game.status === 'unknown') {
    issues.push({ kind: 'source', ids: [], message: '游戏版本身份未确认，请核对游戏文件后重新扫描。' })
  }
  const byIssue = new Map<string, LoadoutIssue[]>()
  for (const issue of issues) {
    for (const id of issue.ids) {
      if (!byIssue.has(id)) byIssue.set(id, [])
      byIssue.get(id)!.push(issue)
    }
  }
  const suggestions = issues.filter(item => item.kind === 'order' || item.kind === 'dependency')
  const blocked = issues.length - suggestions.length
  return { plan, issues, selected, byIssue, blocked, canRepair: !blocked && suggestions.length > 0 }
}
