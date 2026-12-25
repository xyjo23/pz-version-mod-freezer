import type { ModRepairAdvice, ModRepairIssue, ModRepairOptions } from '../shared/mod-repair'
import { destination, planChanges, type inspectMods } from './mod-repair-scan'

type State = Awaited<ReturnType<typeof inspectMods>>
type Picks = Record<string, string>
type Solution = Pick<ModRepairAdvice, 'choices' | 'items'> & { cost: number; signature: string }

// Stop at the first issue below each actually enabled/targeted root. A
// dependency seen only on an alternative branch must never become a root.
function primary(state: State) {
  const roots: ModRepairIssue[] = []
  const queue = [...state.roots]
  const visited = new Set<string>()
  for (const id of queue) {
    if (visited.has(id)) continue
    visited.add(id)
    const row = state.byProblem.get(id)
    if (row) roots.push(row.issue)
    else for (const child of state.byId.get(id)?.[0].require ?? []) queue.push(child)
  }
  return roots
}

// Use the actual repair planner as the feasibility test. No disk access or
// change token is granted by a suggestion. Both preview and apply re-scan.
export function suggestRepair(state: State, options: ModRepairOptions): ModRepairAdvice {
  const advice: ModRepairAdvice = { selected: [], choices: {}, items: [], skipped: [], limited: false }
  const byIssue = new Map(state.problems.map(row => [row.issue.id, row]))
  const choicesFor = (id: string) => {
    const row = byIssue.get(id)!
    const equivalent = new Set<string>()
    return row.sources.filter(source => {
      const key = JSON.stringify([source.choice.kind, row.issue.directory ?? destination(source), source.tree.digest])
      if (equivalent.has(key)) return false
      equivalent.add(key)
      return true
    })
  }
  // A large, ambiguous catalog can have exponentially many combinations.
  // Limit effort to complete evaluated plans and expose any unsearched branch.
  let budget = 256
  function solve(selected: string[], pinned: Picks): { plan?: Solution; reason?: string } {
    const queue = [pinned]
    let best: Solution | undefined
    let tied = false
    let truncated = false
    let reason: string | undefined
    let remaining = Math.min(64, budget)
    while (queue.length && remaining > 0) {
      budget--
      remaining--
      const choices = queue.pop()!
      const { changes, preview, unresolved } = planChanges(state, { options, revision: state.scan.revision, selected, choices })
      const next = unresolved.values().next().value
      if (next) {
        const candidates = choicesFor(next)
        const room = Math.max(0, remaining - queue.length)
        if (candidates.length > room) truncated = advice.limited = true
        for (const candidate of candidates.slice(0, room).reverse()) {
          queue.push({ ...choices, [next]: candidate.choice.id })
        }
        continue
      }
      if (preview.blockers.length) {
        reason ??= preview.blockers[0]
        continue
      }
      const external = changes.filter(change => change.source.choice.kind !== 'frozen').length
      const cost = external * (state.problems.length + 1) + changes.length
      const signature = JSON.stringify(changes.map(row => [row.name, row.source.tree.digest]))
      if (!best || cost < best.cost) {
        best = { choices, items: preview.items, cost, signature }
        tied = false
      } else if (cost === best.cost && signature !== best.signature) tied = true
    }
    if (truncated) return { reason: '未能比较全部组合，请缩小范围或手动选择。' }
    if (tied) return { reason: '存在相同优先级但内容或目标不同的来源，请手动选择。' }
    if (best) return { plan: best }
    return { reason: reason ?? '来源组合较多，请单独选择来源并预览。' }
  }

  const roots = primary(state)
  const important = new Set(roots)
  const ready = roots.filter(issue => !issue.blocker)
  for (const { issue } of state.problems) {
    if (!issue.modId || (issue.blocker && important.has(issue))) {
      advice.skipped.push((issue.path.join(' → ') || issue.directory || '未知目录') + ' · ' + (issue.blocker ?? issue.reason))
    }
  }
  if (!ready.length) return advice
  const selected = ready.map(row => row.id)
  const all = solve(selected, {})
  if (all.plan) return { ...advice, selected, choices: all.plan.choices, items: all.plan.items }
  if (ready.length === 1) {
    advice.skipped.push(ready[0].modId + ' · ' + all.reason)
    return advice
  }
  // Keep independent, resolvable groups when another root is unavailable.
  // Every larger candidate batch is evaluated with the earlier picks pinned.
  for (const row of ready) {
    if (budget <= 0) {
      advice.limited = true
      advice.skipped.push('其余项目请缩小扫描范围后单独检查。')
      break
    }
    const selected = [...advice.selected, row.id]
    const result = solve(selected, advice.choices)
    if (!result.plan) {
      advice.skipped.push(row.modId + ' · ' + result.reason)
      continue
    }
    advice.selected = selected
    advice.choices = result.plan.choices
    advice.items = result.plan.items
  }
  return advice
}
