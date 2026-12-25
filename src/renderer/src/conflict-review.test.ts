import assert from 'node:assert/strict'
import test from 'node:test'
import type { CompatibilityContext, ModCenterEntry, ModCenterSnapshot } from '../../shared/types'
import type { WorldRow } from '../../shared/world-library'
import { indexMods, parseDraft, serializeDraft } from './mod-workbench'
import { conflictKey, planTrials, recordFinding, restoreInvestigation, startInvestigation, trialIdentity, undoFinding } from './conflict-review'

const mod = (id: string, require: string[] = [], map = 0): ModCenterEntry => ({
  name: id, modId: id, catalogId: id, source: 'Local', workshopId: null, rootPath: 'Test/' + id, active: true,
  version: { selected: '42', variants: ['42'], resolutionIssue: null, minimum: null, maximum: null },
  dependencies: { loadAfter: [], loadBefore: [], require, incompatible: [] },
  content: { contentDigest: id + '-content', kindCounts: { map }, jars: 0, nativeBinaries: 0 }
} as unknown as ModCenterEntry)
const fixture = () => {
  const mods = [mod('Core'), mod('Engine', ['Core']), mod('Island', ['Core'], 4), mod('Camera', ['Engine']),
    mod('Dogs'), mod('Vehicles'), mod('Weapons'), mod('ZombieBuddy')]
  const snapshot = {
    source: 'Frozen', game: { version: '42.23', buildId: '100', jarSha256: 'A'.repeat(64), status: 'verified' },
    completeness: 'complete', mods
  } as ModCenterSnapshot
  const context: CompatibilityContext = {
    path: 'Test/Cache/Saves/Sandbox/Trial/mods.txt', kind: 'save', name: 'Trial',
    modIds: mods.map(m => m.modId!), workshopIds: [], missingModIds: [], missingWorkshopIds: []
  }
  const state = startInvestigation(snapshot, context)
  const plan = () => planTrials(state, snapshot, context, indexMods(mods))
  return { context, snapshot, mods, state, plan }
}

test('groups protect maps, base components and transitive hard dependencies without modifying the original order', () => {
  const { context, mods, state, plan } = fixture()
  const before = JSON.stringify(context)
  mods[3].dependencies.loadAfter = ['Weapons']
  assert.deepEqual(plan().control.ids, ['Core', 'Engine', 'Island', 'ZombieBuddy'])
  assert.deepEqual(plan().candidates, ['Camera', 'Dogs', 'Vehicles', 'Weapons'])
  assert.deepEqual(plan().a.ids, ['Core', 'Engine', 'Island', 'Camera', 'Dogs', 'ZombieBuddy'])
  state.current.foundations = false
  state.current.maps = false
  state.current.focus = ['Camera', 'Dogs']
  assert.deepEqual(plan().a.dependencies, ['Engine', 'Core'])
  assert.deepEqual(plan().a.ids, ['Core', 'Engine', 'Camera'])
  assert.deepEqual(plan().b.ids, ['Dogs'])
  assert.ok(!plan().a.ids.includes('Weapons'), 'soft order must not enable a missing candidate')
  state.current.fixed = ['Camera']
  assert.deepEqual(plan().control.ids, ['Core', 'Engine', 'Camera'])
  assert.deepEqual(plan().candidates, ['Dogs'])
  assert.equal(JSON.stringify(context), before)
})

test('missing IDs, external dependencies, duplicate sources, mutual exclusion and cycles block affected trial drafts', () => {
  const { mods, plan } = fixture()
  mods[3].dependencies.require = ['Uninstalled']
  assert.match(plan().a.blocks.join(' '), /缺少必需/)
  mods.push(mod('Uninstalled'))
  assert.match(plan().a.blocks.join(' '), /起始清单缺少前置/)
  mods[3].dependencies.require = ['Engine']
  mods.push(mod('Camera'))
  assert.match(plan().a.blocks.join(' '), /2 个来源/)
  mods.pop()
  mods[3].dependencies.incompatible = ['Dogs']
  assert.match(plan().a.blocks.join(' '), /互斥/)
  assert.deepEqual(plan().b.blocks, [])
  mods[3].dependencies.incompatible = []
  mods[1].dependencies.require = ['Camera']
  assert.match(plan().combined.blocks.join(' '), /循环/)
})

test('negative halves do not exonerate either half, combined recurrence highlights cross-group candidates, marks are undoable', () => {
  const { snapshot, context, state, plan } = fixture()
  const { combined, a, b } = plan()
  const first = recordFinding(state, 'clean', a.ids, 'A 无异常')
  const second = recordFinding(first, 'clean', b.ids, 'B 无异常')
  assert.equal(planTrials(second, snapshot, context, indexMods(snapshot.mods)).cross, false)
  const both = recordFinding(second, 'reproduced', combined.ids, '合组出现闪退')
  assert.equal(planTrials(both, snapshot, context, indexMods(snapshot.mods)).cross, true)
  assert.deepEqual(both.current, state.current)
  const mark = recordFinding(both, 'marked', ['Camera', 'Weapons'], '只有同时启用才观察到')
  assert.throws(() => recordFinding(mark, 'marked', ['Camera'], '仅一项'), /至少/)
  assert.deepEqual(undoFinding(mark), both)
  const focused = recordFinding(mark, 'split', ['Camera', 'Weapons'], '手动缩小', { ...mark.current, focus: ['Camera', 'Weapons'] })
  assert.deepEqual(undoFinding(focused), mark)
  assert.throws(() => recordFinding(mark, 'clean', a.ids, '  '), /实际现象/)
})

test('restoring evidence accepts only the original list or recorded staged orders, including after undoing a draft note', () => {
  const { snapshot, context, state, plan } = fixture()
  const draft = plan().a.ids
  const prepared = recordFinding(state, 'draft', draft, 'A')
  const next = { ...context, modIds: draft }
  snapshot.mods[6].active = false
  assert.deepEqual(restoreInvestigation(JSON.stringify(prepared), snapshot, next), prepared)
  assert.deepEqual(restoreInvestigation(JSON.stringify(undoFinding(prepared)), snapshot, next).base, context.modIds)
  assert.notEqual(conflictKey(snapshot, context), conflictKey(snapshot, { ...context, path: 'Test/Other' }))
  assert.throws(() => restoreInvestigation(JSON.stringify(prepared), snapshot, { ...next, modIds: draft.slice(1) }), /均不同/)
  snapshot.mods[0].content.contentDigest = 'replaced'
  assert.throws(() => restoreInvestigation(JSON.stringify(prepared), snapshot, context), /来源或声明/)
})

test('staging, preview and apply require the same identified trial copy; ordinary saves and restored copies fail closed', () => {
  const { snapshot, context } = fixture()
  const trial = { contextPath: context.path, saveId: 'a'.repeat(64), mode: 'Sandbox', copy: 'trial', version: '42.23.0',
    buildId: '100', modCount: context.modIds.length } as WorldRow
  const trialId = trialIdentity([trial], snapshot, context)
  assert.equal(trialId, trial.saveId)
  const raw = serializeDraft(context, { choices: new Map(), ids: ['Core'], trialId })
  assert.equal(parseDraft(context, raw)?.trialId, trialId)
  assert.throws(() => parseDraft(context, raw!.replace(trialId, '../path')), /标识无效/)
  for (const bad of [{ copy: undefined }, { copy: 'restore' as const }, { contextPath: 'Elsewhere' }, { mode: 'Multiplayer' },
    { saveId: 'b'.repeat(64) }, { buildId: 'old' }, { modCount: 1 }]) {
    assert.throws(() => trialIdentity([{ ...trial, ...bad }], snapshot, context, trialId), /试运行副本/)
  }
  assert.throws(() => trialIdentity([trial, trial], snapshot, context), /试运行副本/)
  assert.throws(() => trialIdentity([trial], { ...snapshot, source: 'Steam' }, context), /试运行副本/)
})
