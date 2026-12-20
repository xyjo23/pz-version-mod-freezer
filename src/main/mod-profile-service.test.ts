import assert from 'node:assert/strict'
import test from 'node:test'

import type { CompatibilityModRecord, ModProfile } from '../shared/types'
import { digestModProfile, rewriteSaveMods, rewriteServerLoadout, validateModProfile } from './mod-profile-format'
import { compareProfileSources, deriveWorkshopIds, resolveLoadoutSources } from './mod-profile-sources'

const signedProfile = (): ModProfile => {
  const base: Omit<ModProfile, 'profileDigest'> = {
    format: 'pz-vault-mod-profile', schemaVersion: 1, id: '11111111-1111-4111-8111-111111111111', name: 'Fixture',
    createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T00:00:00.000Z',
    game: { source: 'Frozen', sourceLabel: 'Fixture', version: '42.21.0', buildId: 'fixture', revision: 'revision', jarSha256: 'A'.repeat(64) },
    binding: { kind: 'save', name: 'Save', sourcePath: null },
    loadout: { modIds: ['Base.Mod', 'Vehicle Mod'], workshopIds: ['123456789'] },
    catalog: { digest: 'B'.repeat(64), completeness: 'complete' }, digestAlgorithm: 'SHA-256'
  }
  return { ...base, profileDigest: digestModProfile(base) }
}

test('存档 mods.txt 只替换 mods 区块并保留其他内容、BOM 和换行', () => {
  const source = '\uFEFFVERSION = 1,\r\n\r\nmods\r\n{\r\n    # retained comment\r\n    mod = Old.One,\r\n    mod = Old.Two,\r\n}\r\n\r\nmaps\r\n{\r\n    map = Existing,\r\n}\r\n'
  const next = rewriteSaveMods(source, ['New.One', 'New Two'])
  assert(next.startsWith('\uFEFF'))
  assert(next.includes('\r\n'))
  assert.match(next, /# retained comment/)
  assert.match(next, /mod = New\.One,\r\n\s*mod = New Two,/)
  assert.doesNotMatch(next, /Old\.One|Old\.Two/)
  assert.match(next, /maps\r\n\{\r\n    map = Existing,/)
})

test('服务器配置只替换 Mods 与 WorkshopItems', () => {
  const source = 'PublicName=Fixture\r\nMods=Old.One;Old.Two\r\nPauseEmpty=true\r\nWorkshopItems=111;222\r\n'
  const next = rewriteServerLoadout(source, ['New.One', 'New Two'], ['333', '444'])
  assert.equal(next, 'PublicName=Fixture\r\nMods=New.One;New Two\r\nPauseEmpty=true\r\nWorkshopItems=333;444\r\n')
  assert.throws(() => rewriteServerLoadout('Mods=A\nMods=B\nWorkshopItems=1', ['C'], ['2']), /多个 Mods/)
})

test('配置档案拒绝隐藏字段、摘要篡改和换行注入', () => {
  const valid = signedProfile()
  assert.equal(validateModProfile(valid).id, valid.id)
  assert.throws(() => validateModProfile({ ...valid, hidden: true }), /字段不符合/)
  assert.throws(() => validateModProfile({ ...valid, name: 'Changed' }), /摘要校验失败/)
  const injected = { ...valid, loadout: { ...valid.loadout, modIds: ['Safe\nWorkshopItems=evil'] } }
  assert.throws(() => validateModProfile(injected), /Mod ID 清单.*无效/)
})

const mod = (modId: string, workshopId: string | null, overrides: Partial<CompatibilityModRecord> = {}): CompatibilityModRecord => ({
  key: modId, name: modId, modId, workshopId, source: workshopId ? 'Workshop' : 'Local',
  rootPath: [workshopId ?? 'local', modId].join('/'), selectedVersion: '42.17', variants: ['42.17'],
  versionMin: null, versionMax: null, require: [], incompatible: [], loadAfter: [], loadBefore: [],
  active: false, ...overrides
})

const save = { kind: 'save' as const, modIds: ['Base.Mod', 'Vehicle Mod'], workshopIds: [] }
const current = mod('Base.Mod', '123456789')
const legacy = mod('Base.Mod', '999', { sourceIssue: '不支持根目录清单', selectedVersion: null, variants: [] })
const local = mod('Vehicle Mod', null)

test('存档档案捕获始终使用唯一可用项，按启用顺序去重且保留仅 common 的来源', () => {
  const context = { ...save, modIds: [...save.modIds, 'Other', 'Shared'] }
  const inventory = [legacy, local, mod('Other', '100', { selectedVersion: null, variants: [], hasCommon: true }), current, mod('Shared', '123456789')]
  assert.deepEqual(deriveWorkshopIds(inventory, context), ['123456789', '100'])
  assert.deepEqual(deriveWorkshopIds([...inventory].reverse(), context), ['123456789', '100'])
  assert.deepEqual(compareProfileSources(inventory, signedProfile()).blockers, [])
})

test('缺失、仅有旧版、两个有效来源和无法验证的项均禁止存档档案静默推导或应用', () => {
  for (const items of [[], [legacy], [current, mod('Base.Mod', '100')], [current, mod('Base.Mod', null)], [mod('Base.Mod', '100', { sourceUncertainty: '元数据不可读' })]]) {
    const inventory = [...items, local]
    assert.throws(() => deriveWorkshopIds(inventory, save), /Base\.Mod/)
    assert(compareProfileSources(inventory, signedProfile()).blockers.some((message) => message.includes('Base.Mod')))
  }
  const missing = compareProfileSources([legacy, local], signedProfile())
  assert.deepEqual(missing.missingInstalledModIds, ['Base.Mod'])
  assert.deepEqual(missing.missingWorkshopIds, ['123456789'])
})

test('旧档案的错误工坊号即使还提供另一个 MOD 也不能满足存档来源检查', () => {
  const profile = signedProfile()
  profile.loadout.workshopIds = ['999']
  const result = compareProfileSources([legacy, current, local, mod('Unrelated', '999')], profile)
  assert.deepEqual(result.missingWorkshopIds, [])
  assert.match(result.blockers.join(' '), /来源不一致.*999.*123456789/)
  profile.loadout.workshopIds = []
  assert.match(compareProfileSources([current, local], profile).blockers.join(' '), /来源不一致.*原为 无.*123456789/)
})

test('无法读取 ID 的候选阻断推导与比较，已确认被版本排除的目录不影响唯一来源', () => {
  const unknown = mod('Unknown', '400', { modId: null, sourceUncertainty: '元数据不可读' })
  const inventory = [current, local, unknown]
  assert.throws(() => deriveWorkshopIds(inventory, save), /Unknown/)
  assert.match(compareProfileSources(inventory, signedProfile()).blockers.join(' '), /Unknown/)
  const excluded = [current, local, { ...unknown, sourceIssue: '旧版布局' }]
  assert.deepEqual(deriveWorkshopIds(excluded, save), ['123456789'])
  assert.deepEqual(compareProfileSources(excluded, signedProfile()).blockers, [])
})

test('服务器显式清单按原顺序捕获，避免被反推结果替换，比较时仍检查同名来源', () => {
  const profile = signedProfile()
  profile.binding.kind = 'server'
  profile.loadout.workshopIds = ['777', '123456789']
  const inventory = [local, current, legacy, mod('Extra', '777')]
  const context = { kind: profile.binding.kind, ...profile.loadout }
  const derived = deriveWorkshopIds(inventory, context)
  assert.deepEqual(derived, ['777', '123456789'])
  assert.notEqual(derived, context.workshopIds)
  assert.deepEqual(compareProfileSources(inventory, profile).blockers, [])
  const ambiguous = [...inventory, mod('Base.Mod', '100')]
  assert.deepEqual(deriveWorkshopIds(ambiguous, context), derived)
  assert.match(compareProfileSources(ambiguous, profile).blockers.join(' '), /2 个来源/)
  assert.throws(() => deriveWorkshopIds(ambiguous, { ...context, workshopIds: [] }), /2 个来源/)
})

test('显式空 WorkshopItems 原样保留，允许本地安装，缺少必需工坊来源时阻断应用', () => {
  const inventory = [current, local]
  const explicit = { ...save, kind: 'server' as const, workshopItemsDeclared: true }
  assert.deepEqual(deriveWorkshopIds(inventory, explicit), [])
  assert.deepEqual(deriveWorkshopIds(inventory, { ...explicit, workshopItemsDeclared: false }), ['123456789'])
  const profile = signedProfile()
  profile.binding.kind = 'server'
  profile.loadout.workshopIds = []
  assert.match(compareProfileSources(inventory, profile).blockers.join(' '), /WorkshopItems.*Base\.Mod.*123456789/)
  profile.loadout.modIds = ['Vehicle Mod']
  assert.deepEqual(compareProfileSources(inventory, profile).blockers, [])
})

test('服务器旧工坊号提供其他 MOD 时仍须核对实际启用的来源', () => {
  const inventory = [legacy, current, local, mod('Unrelated', '999')]
  const profile = signedProfile()
  profile.binding.kind = 'server'
  profile.loadout.workshopIds = ['999']
  const comparison = compareProfileSources(inventory, profile)
  assert.deepEqual(comparison.missingWorkshopIds, [])
  assert.match(comparison.blockers.join(' '), /WorkshopItems.*Base\.Mod.*123456789/)
  assert.deepEqual(profile.loadout.workshopIds, ['999'])
})

test('预览绑定当前选择的 MOD 目录与版本层，不受无关候选和目录枚举顺序影响', () => {
  const bindings = (inventory: CompatibilityModRecord[]) => resolveLoadoutSources(inventory, ['Base.Mod']).bindings
  const original = bindings([current, legacy])
  assert.deepEqual(original, bindings([legacy, local, current]))
  assert.notDeepEqual(original, bindings([{ ...current, rootPath: 'different/root' }]))
  assert.notDeepEqual(original, bindings([{ ...current, selectedVersion: '42.21' }]))
  assert.notDeepEqual(original, bindings([{ ...current, hasCommon: true }]))
})
