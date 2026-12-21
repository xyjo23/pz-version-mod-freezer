import assert from 'node:assert/strict'
import test from 'node:test'
import type { CompatibilityContext, ModCenterEntry, ModCenterSnapshot } from '../../shared/types'
import { checkDraft, diffOrder, draftKey, editHistory, indexMods, initialDraft, parseDraft, readDraft, serializeDraft } from './mod-workbench'
import { planModLoadout } from '../../main/mod-loadout-planner'

const context: CompatibilityContext = {
  path: 'fixture/Saves/Apocalypse/River/mods.txt', kind: 'save', name: 'River',
  modIds: ['Map', 'Road'], workshopIds: [], missingModIds: [], missingWorkshopIds: []
}
const snapshot = {
  source: 'Frozen', game: { version: '42.23', buildId: 'sample', jarSha256: 'A'.repeat(64), status: 'verified' }, completeness: 'complete'
} as ModCenterSnapshot
const mod = (id: string, deps: Partial<ModCenterEntry['dependencies']> = {}, extra: Partial<ModCenterEntry> = {}): ModCenterEntry => ({
  name: id, modId: id, catalogId: id, source: 'Local', workshopId: null, rootPath: 'sample/' + id, active: false,
  dependencies: { loadAfter: [], loadBefore: [], require: [], incompatible: [], ...deps },
  version: { selected: '42', variants: ['42'], resolutionIssue: null, minimum: null, maximum: null },
  ...extra
} as ModCenterEntry)

test('草稿实时递归补齐前置，加载顺序与最终规划器相同', () => {
  const index = indexMods([mod('Road', { loadBefore: ['Map'] }), mod('Map', { require: ['Bridge'] }),
    mod('Bridge', { require: ['Lib'] }), mod('Lib')])
  const draft = initialDraft(context)
  const result = checkDraft(index, snapshot, context, draft)
  assert.equal(result.canRepair, true)
  assert.equal(result.blocked, 0)
  assert.deepEqual(result.plan.autoAddedDependencies, ['Bridge', 'Lib'])
  assert.deepEqual(result.issues.find(issue => issue.kind === 'order')?.ids, ['Road', 'Map'])
  assert.deepEqual(result.plan.orderedModIds, ['Road', 'Lib', 'Bridge', 'Map'])
  assert.deepEqual(draft.ids, context.modIds)
  const after = checkDraft(index, snapshot, context, { ...draft, ids: result.plan.orderedModIds })
  assert.deepEqual(after.issues, [])
  assert.deepEqual(after.plan.orderedModIds, planModLoadout(index.records, context.modIds, draft.ids, null, '42.23').orderedModIds)
})

test('仅检查草稿中的声明互斥，双方均可定位，停用后实时消失', () => {
  const index = indexMods([mod('Map', { incompatible: ['Road', 'Bike'] }), mod('Road', { incompatible: ['Map'] }), mod('Bike')])
  const result = checkDraft(index, snapshot, context, initialDraft(context))
  assert.equal(result.blocked, 1)
  assert.equal(result.byIssue.get('Road')?.[0].kind, 'conflict')
  assert.equal(result.byIssue.get('Map')?.[0].kind, 'conflict')
  assert.equal(result.byIssue.has('Bike'), false)
  assert.equal(checkDraft(index, snapshot, context, { ids: ['Road'], choices: new Map() }).blocked, 0)
})

test('不适用的旧版不会满足依赖。缺失前置与循环顺序可定位，均不自动修复', () => {
  const old = mod('Lib')
  old.version.resolutionIssue = '仅旧版可用'
  const index = indexMods([mod('Map', { require: ['Lib'], loadAfter: ['Road'] }), mod('Road', { loadAfter: ['Map'] }), old])
  const result = checkDraft(index, snapshot, context, initialDraft(context))
  assert.equal(result.blocked, 2)
  assert.equal(result.canRepair, false)
  assert.deepEqual(result.issues.find(issue => issue.kind === 'missing')?.ids, ['Map', 'Lib'])
  assert.deepEqual(result.issues.find(issue => issue.kind === 'cycle')?.ids, ['Map', 'Road'])
  assert.deepEqual(result.plan.autoAddedDependencies, [])
})

test('重复来源可模拟具体前置，模拟不能解除写入阻断，候选失效后不套用其他来源', () => {
  const index = indexMods([mod('Map', { require: ['First'] }, { catalogId: 'a' }),
    mod('Map', { require: ['Second'] }, { catalogId: 'b' }), mod('Road'), mod('First')])
  for (const [key, blocked, added] of [['a', 1, ['First']], ['b', 2, []], ['unavailable', 1, []]] as const) {
    const result = checkDraft(index, snapshot, context, { ids: context.modIds, choices: new Map([['Map', key]]) })
    assert.equal(result.blocked, blocked)
    assert(result.issues.some(issue => issue.kind === 'duplicate'))
    assert.deepEqual(result.plan.autoAddedDependencies, added)
    assert.equal(result.canRepair, false)
  }
  assert(planModLoadout(index.records, context.modIds, context.modIds).blockers.some(text => text.includes('2 个来源')))
})

test('服务器追加项目且保留原工坊顺序，启用、停用和移动均列出差异', () => {
  const server = { ...context, kind: 'server' as const, workshopIds: ['40', '10'], workshopItemsDeclared: true }
  const index = indexMods([mod('Map', {}, { workshopId: '10' }), mod('Bike', {}, { workshopId: '20' })])
  const result = checkDraft(index, snapshot, server, { ids: ['Bike', 'Map'], choices: new Map() })
  assert.deepEqual(result.plan.workshopIds, ['40', '10', '20'])
  assert.deepEqual(diffOrder(server.modIds, result.plan.orderedModIds), [
    { id: 'Bike', before: undefined, after: 1 }, { id: 'Map', before: 1, after: 2 }, { id: 'Road', before: 2, after: undefined }
  ])
  assert.deepEqual(diffOrder(server.workshopIds, result.plan.workshopIds), [{ id: '20', before: undefined, after: 3 }])
})

test('草稿按游戏和完整清单路径隔离，排除预览凭据，拒绝损坏数据及过期原清单', () => {
  const key = draftKey(snapshot, context)
  assert.notEqual(key, draftKey(snapshot, { ...context, path: context.path.replace('Apocalypse', 'Sandbox') }))
  assert.notEqual(key, draftKey({ ...snapshot, game: { ...snapshot.game, buildId: 'next' } }, context))
  const draft = { ids: ['Map'], choices: new Map([['Map', 'a']]) }
  assert.equal(serializeDraft(context, initialDraft(context)), null)
  const payload = serializeDraft(context, draft)!
  assert.deepEqual(Object.keys(JSON.parse(payload)).sort(), ['base', 'choices', 'ids'])
  assert.deepEqual(parseDraft(context, payload), draft)
  assert.throws(() => parseDraft({ ...context, modIds: ['Road', 'Map'] }, payload), /原清单已变更/)
  assert.throws(() => parseDraft({ ...context, workshopIds: ['90'] }, payload), /原清单已变更/)
  assert.throws(() => parseDraft(context, payload.replace('["Map"]', '["Map","Map"]')), /格式无效/)
  assert.throws(() => parseDraft(context, '{}'), /格式无效/)
})

test('原清单切换和还原时各自找回草稿，兼容旧键且不会覆盖另一份', () => {
  const modified = { ...context, modIds: ['Road', 'Map'] }
  const first = { ids: ['Road'], choices: new Map<string, string>() }
  const second = { ids: ['Map'], choices: new Map<string, string>() }
  const legacy = 'vault.mods.draft.v1.' + JSON.stringify(['Frozen', '42.23', 'sample', 'A'.repeat(64), 'save', context.path.toLowerCase()])
  const entries = new Map([[legacy, serializeDraft(context, first)!]])
  const storage = { getItem: (key: string) => entries.get(key) ?? null }
  assert.deepEqual(readDraft(storage, snapshot, context), { key: legacy, draft: first })
  assert.throws(() => readDraft(storage, snapshot, modified), /原清单已变更/)
  const modifiedKey = draftKey(snapshot, modified)
  entries.set(modifiedKey, serializeDraft(modified, second)!)
  assert.deepEqual(readDraft(storage, snapshot, modified), { key: modifiedKey, draft: second })
  assert.deepEqual(readDraft(storage, snapshot, context).draft, first)
  entries.delete(legacy)
  const originalKey = draftKey(snapshot, context)
  assert.notEqual(originalKey, modifiedKey)
  assert.notEqual(originalKey, draftKey(snapshot, { ...context, workshopIds: ['42'] }))
  assert.notEqual(originalKey, draftKey(snapshot, { ...context, workshopItemsDeclared: true }))
  entries.set(originalKey, serializeDraft(context, first)!)
  assert.deepEqual(readDraft(storage, snapshot, context).draft, first)
  assert.deepEqual(readDraft(storage, snapshot, modified).draft, second)
})

test('撤销和重做还原来源选择，回退后另做修改会清空旧分支', () => {
  const before = initialDraft(context)
  const after = { ids: ['Map'], choices: new Map([['Map', 'copy-2']]) }
  const edited = editHistory({ past: [], current: before, future: [] }, after)
  const undo = editHistory(edited, 'undo')
  assert.deepEqual(undo.current, before)
  assert.deepEqual(editHistory(undo, 'redo').current, after)
  const newEdit = editHistory(undo, { ids: [], choices: new Map() })
  assert.equal(editHistory(newEdit, 'redo'), newEdit)
})
