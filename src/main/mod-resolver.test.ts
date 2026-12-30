import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { discoverLocalMods, discoverWorkshopMods } from './mod-resolver.ts'
import { groupModCandidates } from './mod-sources'
import { planModLoadout } from './mod-loadout-planner'
import { deriveWorkshopIds } from './mod-profile-sources'
import { watchScan } from './scan-activity'

const write = async (filePath: string, contents: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, contents, 'utf8')
}

test('启动检查并发发现多个 MOD 时保留原顺序与清单内容，并限制在途读取', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-guard-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('pz-mod-guard-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 36; i++) {
    const project = i < 32 ? path.join(root, String(100 + i % 16), 'mods') : root
    await write(path.join(project, 'Mod' + i, '42', 'mod.info'), 'id=Game.' + i)
  }
  const serial = await discoverLocalMods(root, '42.23.0')
  const workshop = await discoverWorkshopMods(root, '42.23.0')
  const original = fs.readFile
  let inFlight = 0, peak = 0
  t.mock.method(fs, 'readFile', async (name: string) => {
    peak = Math.max(peak, ++inFlight)
    try {
      await new Promise(resolve => setTimeout(resolve, name.includes('Mod0') ? 15 : 2))
      return await original(name)
    } finally { inFlight-- }
  })
  const concurrent = await watchScan(() => discoverLocalMods(root, '42.23.0'))
  assert.deepEqual(concurrent, serial)
  assert.deepEqual(await watchScan(() => discoverWorkshopMods(root, '42.23.0')), workshop)
  assert.ok(peak > 1 && peak <= 16)
  assert.equal(inFlight, 0)
})

test('B42 目录选择 common 加不高于游戏版本的最高变体', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-resolver-'))
  try {
    const modRoot = path.join(root, 'VersionedMod')
    await write(path.join(modRoot, 'common', 'media', 'lua', 'shared.lua'), 'return "common"')
    await write(path.join(modRoot, '42.19', 'mod.info'), 'name=Old\nid=Versioned.Old')
    await write(path.join(modRoot, '42.20.1', 'mod.info'), [
      'name=Selected',
      'id=\\+Versioned.Selected',
      'require=\\+Base.One; Base.Two',
      'incompatible=Bad.One,Bad.Two',
      'loadModAfter=Base.One',
      'loadModBefore=Patch.One',
      'versionMin=42.20.1',
      'tiledef=selected_tiles 2048'
    ].join('\n'))
    await write(path.join(modRoot, '42.23', 'mod.info'), 'name=Future\nid=Versioned.Future')
    await write(path.join(modRoot, '41.78', 'mod.info'), 'name=B41\nid=Versioned.B41')

    const [resolved] = await discoverLocalMods(root, '42.22.2')
    assert.equal(resolved.record.selectedVersion, '42.20.1')
    assert.deepEqual(resolved.layers, [path.join(modRoot, 'common'), path.join(modRoot, '42.20.1')])
    assert.deepEqual(resolved.record.variants, ['42.19', '42.20.1', '42.23'])
    assert.equal(resolved.record.modId, 'Versioned.Selected')
    assert.deepEqual(resolved.record.require, ['Base.One', 'Base.Two'])
    assert.deepEqual(resolved.record.incompatible, ['Bad.One', 'Bad.Two'])
    assert.deepEqual(resolved.record.loadAfter, ['Base.One'])
    assert.deepEqual(resolved.record.loadBefore, ['Patch.One'])
    assert.deepEqual(resolved.tileDefinitions, [{ name: 'selected_tiles', number: 2048 }])
    assert.equal(resolved.resolutionIssue, null)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('只有未来版本目录时不会误选为当前 B42 内容', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-future-'))
  try {
    await write(path.join(root, 'FutureOnly', '42.23', 'mod.info'), 'name=Future only\nid=Future.Only')
    const [resolved] = await discoverLocalMods(root, '42.22.2')
    assert.equal(resolved.record.selectedVersion, null)
    assert.deepEqual(resolved.layers, [])
    assert.match(resolved.resolutionIssue ?? '', /没有适用于游戏 42\.22\.2/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('选中层不可读或缺少 ID 时禁止从低层悄悄改用另一个 ID', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-bad-manifest-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await write(path.join(root, 'Unreadable', 'common', 'mod.info'), 'id=Fallback')
  await fs.mkdir(path.join(root, 'Unreadable', '42', 'mod.info'), { recursive: true })
  await write(path.join(root, 'Empty', 'common', 'mod.info'), 'id=Fallback')
  await write(path.join(root, 'Empty', '42', 'mod.info'), '')
  const mods = await discoverLocalMods(root, '42.23.0')
  assert(mods.every((m) => !m.record.modId && !m.record.sourceIssue))
  assert(mods.some((m) => m.metadataError && m.record.sourceUncertainty))
  assert.throws(() => deriveWorkshopIds(mods.map((m) => m.record), { kind: 'save', modIds: ['Fallback'], workshopIds: [] }), /无法确认/)
})

test('本地化 Workshop 目录保留 Workshop ID', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-workshop-'))
  try {
    await write(path.join(root, 'WS123456__Example', 'mod.info'), 'name=Example\nid=Example.Mod')
    const [resolved] = await discoverLocalMods(root, '42.22.2')
    assert.equal(resolved.record.workshopId, '123456')
    assert.equal(resolved.record.source, 'Workshop')
    assert.equal(resolved.record.modId, 'Example.Mod')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('同名旧根与 B42 并存时，库存、启用与档案推导区分来源，且不依赖扫描次序', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-source-order-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const old = path.join(root, '100', 'mods', 'Old')
  const current = path.join(root, '200', 'mods', 'Current')
  await write(path.join(old, 'mod.info'), 'name=Legacy\nid=Library\nversionMin=41.73\nrequire=LegacyDependency')
  const legacy = (await discoverWorkshopMods(root, '42.23.0'))[0]
  assert(legacy.record.sourceIssue)
  assert.equal(groupModCandidates([legacy.record]).size, 0)
  assert.equal(planModLoadout([legacy.record], [], ['Library'], null, '42.23.0').blockers.length, 1)
  await write(path.join(current, 'common', 'mod.info'), 'name=Current\nid=Library')
  await fs.mkdir(path.join(current, '42.17'))
  await fs.mkdir(path.join(current, '42.23'))
  for (const [target, expected] of [['42.23.0', '42.23'], ['42.21.0', '42.17']]) {
    const records = (await discoverWorkshopMods(root, target)).map((mod) => mod.record)
    assert.equal(records.length, 2)
    for (const mods of [records, [...records].reverse()]) {
      assert.deepEqual(groupModCandidates(mods).get('Library')?.map((m) => m.selectedVersion), [expected])
      const plan = planModLoadout(mods, [], ['Library'], null, target)
      assert.deepEqual(plan.blockers, [])
      assert.deepEqual(plan.workshopIds, ['200'])
      assert.deepEqual(deriveWorkshopIds(mods, { kind: 'save', modIds: ['Library'], workshopIds: [] }), ['200'])
    }
  }
  await write(path.join(old, '42', 'mod.info'), 'name=Second B42\nid=Library\nversionMax=42.10')
  const both = (await discoverWorkshopMods(root, '42.23.0')).map((m) => m.record)
  assert.equal(groupModCandidates(both).get('Library')?.length, 2)
  assert(planModLoadout(both, [], ['Library'], null, '42.23.0').blockers.some((b) => b.includes('2 个来源')))
})

test('common 独立生效、根清单不冒充版本层、B41 使用根清单，无法识别版本时不推导', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-source-layers-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await write(path.join(root, 'Mixed', 'mod.info'), 'id=Mixed41')
  await write(path.join(root, 'Mixed', 'common', 'mod.info'), 'id=Mixed42')
  await write(path.join(root, 'Future', 'common', 'mod.info'), 'id=Common')
  await write(path.join(root, 'Future', '42.99', 'mod.info'), 'id=Future')
  await write(path.join(root, 'Legacy', 'mod.info'), 'id=Root')
  await fs.mkdir(path.join(root, 'Legacy', '42'))
  const discover = async (target: string) => (await discoverLocalMods(root, target)).map((m) => m.record)
  const game42 = await discover('42.23.0')
  const game41 = await discover('41.78')
  assert.deepEqual([...groupModCandidates(game42).keys()].sort(), ['Common', 'Mixed42'])
  assert.deepEqual([...groupModCandidates(game41).keys()].sort(), ['Mixed41', 'Root'])
  assert.deepEqual(planModLoadout(game42, [], ['Common', 'Mixed42'], null, '42.23.0').blockers, [])
  assert.deepEqual(planModLoadout(game41, [], ['Mixed41', 'Root'], null, '41.78').blockers, [])
  assert.throws(() => deriveWorkshopIds([], { kind: 'save', modIds: ['Missing'], workshopIds: [] }), /没有适用/)
  const unknown = await discover('unknown')
  assert.throws(() => deriveWorkshopIds(unknown, { kind: 'save', modIds: ['Mixed42'], workshopIds: [] }), /版本未知/)
})
