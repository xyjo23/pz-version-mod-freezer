import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { analyzeMapDiagnostics } from './map-diagnostics'
import { AnimationIndex } from './animation-diagnostics'
import { buildModCatalog } from './mod-catalog'
import { discoverLocalMods } from './mod-resolver'
import { ScanDigests } from './scan-digests'
import type { MapLogScope } from './map-log-sources'

const fixture = async (t: TestContext, lines: string[] = []) => {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-vault-map-'))
  t.after(() => fs.rm(cache, { recursive: true, force: true }))
  const file = path.join(cache, 'console.txt')
  const write = (entries: string[]) => fs.writeFile(file, entries.join('\r\n'))
  if (lines.length) await write(lines)
  return { cache, file, write, scan: (game = '42.21.0', scope?: MapLogScope) => analyzeMapDiagnostics(cache, game, scope) }
}

const version = 'LOG  : General      f:0> version=42.21.0 4a0e9546ec demo=false'
const start = 'LOG  : General      f:0> IsoMetaGrid.Create: begin loading'
const save = 'LOG  : General      f:0> Loading WorldDictionary:X:\\Saves\\Sandbox\\PrivateName\\WorldDictionary.bin'
const end = 'LOG  : General      f:0> STATE: exit zombie.gameStates.GameLoadingState'
const prefix = 'ERROR: General      f:0 at '
const mismatch = prefix + 'BuildingRoomsEditor.checkBuildingAndRoomIDs> buildingDef.ID='
const mapRoom = prefix + 'IsoMetaGrid$MetaGridLoaderThread.loadCell> duplicate RoomDef.metaID for room at x=6784, y=10293, level=0, filename=26_40.lotheader'
const basement = prefix + 'Basements.mergeRoomsOntoMetaCell    > duplicate RoomDef.metaID for room at 10707,9484,0'
const invalid = (kind: string, id: number) => prefix + 'IsoMetaGrid.load    > invalid ' + kind + ' metaID #' + id + ' in cell 25,33 while reading map_meta.bin'

const menuExit = 'LOG  : General      f:0> STATE: exit zombie.gameStates.MainScreenState'
const loading = (id: string) => 'LOG  : Mod          f:0> loading ' + id
const files = (modId: string, paths: string[], active = true) => ({
  modId, active, content: { files: paths.map(relativePath => ({ relativePath })) }
})
const sourceRule = 'MAP-LOG-CELL-SOURCES'
const mapFixture = async (t: TestContext, ids: string[]) => {
  const { scan, write, cache } = await fixture(t)
  const world = path.join(cache, 'Saves', 'Sandbox', 'PrivateName')
  const dictionary = 'LOG  : General      f:0> Loading WorldDictionary:' + path.join(world, 'WorldDictionary.bin')
  const scope: MapLogScope = {
    context: { kind: 'save', path: path.join(world, 'mods.txt'), modIds: ids },
    identity: { source: 'binary', revision: '4a0e9546ec' },
    mods: ids.map(id => files(id, ['media/maps/Map/26_40.lotheader']))
  }
  const replay = async (lines: string[], target = scope) => {
    await write(lines)
    return scan('42.21.0', target)
  }
  return { replay, scope, dictionary, cache }
}

test('matches the complete world and MOD order, showing effective same-cell headers as advisory evidence only', async t => {
  const ids = ['Map Two', 'MapOne', 'NotActive', 'Other', 'Private/Path', '76561199999999999']
  const { replay, scope, dictionary } = await mapFixture(t, ids)
  scope.mods = [
    files('MapOne', ['media/maps/PrivateDirectory/26_40.lotheader', 'MEDIA\\MAPS\\Overlay\\26_40.LOTHEADER', 'media/maps/Map/25_33.lotheader']),
    files('Map Two', ['media/maps/Map/26_40.lotheader', 'media/maps/Map/38_36.lotheader']),
    files('NotActive', ['media/maps/Map/26_40.lotheader'], false),
    files('Other', ['media/maps/Map/26_40.lotpack', 'media/maps/Map/26_40.lotheader.bak', 'media/maps/Map/sub/26_40.lotheader',
      'media/maps/../26_40.lotheader', 'backup/media/maps/Map/26_40.lotheader', 'media/maps/Map/41_37.lotheader']),
    files('NotSelected', ['media/maps/Map/26_40.lotheader']),
    ...scope.mods.slice(4)
  ]
  const issues = await replay([version, ...ids.map(loading), menuExit, start, mapRoom,
    dictionary.replaceAll('\\', '/').replace('PrivateName', 'privatename'), basement, invalid('room', 231),
    mismatch + '10133262370340864 expected=10133262370340868', end])
  assert.equal(issues.length, 4)
  assert.ok(issues.every(issue => !issue.appliesToScope && issue.modIds.length === 0 && issue.severity !== 'blocker'))
  const candidate = issues.find(issue => issue.rule === sourceRule)!
  assert.equal(candidate.confidence, 'unverified')
  assert.equal(candidate.severity, 'unknown')
  assert.match(candidate.summary, /当前存档路径和 6 项 MOD 顺序匹配.*3 个地块.*2 个候选 MOD/)
  assert.match(candidate.impact, /原版地图/)
  assert.deepEqual(candidate.evidence, [
    '日志地块 26_40.lotheader · #1 Map Two、#2 MapOne',
    '日志地块 25_33.lotheader · #2 MapOne',
    '建筑编号推算 38_36.lotheader · #1 Map Two'
  ])
  assert.doesNotMatch(JSON.stringify(issues), /Private|NotSelected|NotActive|Other|765611|WorldDictionary|pz-vault-map-|4a0e9546ec/i)
})

test('preserves actual B42 punctuation but never copies private or control-bearing MOD labels', async t => {
  const ids = [`[B42] Farmer's Map (East)+`, '"小镇"', 'X:\\Home\\Private', 'Private\u0007', '76561199999999999', 'Private@host']
  const { replay, dictionary } = await mapFixture(t, ids)
  const issues = await replay([version, ...ids.map(loading), menuExit, start, mapRoom, dictionary, end])
  const candidate = issues.find(issue => issue.rule === sourceRule)!
  assert.deepEqual(candidate.evidence, [`日志地块 26_40.lotheader · #1 [B42] Farmer's Map (East)+、#2 "小镇"`])
  assert.doesNotMatch(JSON.stringify(issues), /Private|765611/)
})

test('does not associate a different save, incomplete load, server, version drift, or stale MOD order', async t => {
  const { replay, scope, dictionary } = await mapFixture(t, ['MapPackage', 'Library'])
  const ordered = [loading('MapPackage'), loading('Library'), menuExit]
  const complete = [version, ...ordered, start, mapRoom, dictionary, end]
  const different = dictionary.replace('Sandbox', 'Apocalypse')
  for (const lines of [
    [version, ...ordered, start, mapRoom, different, end],
    [version, ...ordered, start, mapRoom, different, dictionary, end],
    [version, ...ordered, start, mapRoom, dictionary + 'x'.repeat(2090), dictionary, end],
    [version, ...ordered, start, mapRoom, 'LOG  : General f:0> Loading WorldDictionary:PrivateName/WorldDictionary.bin', end],
    [version, ...ordered, mapRoom, dictionary, end],
    complete.slice(0, -1),
    [version.replace('42.21.0', '42.21.1'), ...complete.slice(1)],
    [version.replace('4a0e9546ec', 'abcd123'), ...complete.slice(1)],
    [version, loading('Library'), loading('MapPackage'), menuExit, start, mapRoom, dictionary, end],
    [version, loading('MapPackage'), ...ordered, start, mapRoom, dictionary, end],
    [version, ...ordered, start, loading('Extra'), mapRoom, dictionary, end],
    [version, loading('MapPackage'), menuExit, start, mapRoom, dictionary, end],
    [version, start, mapRoom, dictionary, end],
    [...complete, start, mapRoom, dictionary, end],
    ['x'.repeat(8 * 1024 * 1024), ...complete]
  ]) {
    const issues = await replay(lines)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].rule, 'MAP-LOG-DUPLICATE-ROOMS')
    assert.equal(issues[0].confidence, 'unverified')
    assert.doesNotMatch(JSON.stringify(issues), /MapPackage|Library|PrivateName/)
  }
  for (const target of [
    { ...scope, identity: { source: 'cache' as const, revision: null } },
    { ...scope, context: null },
    { ...scope, context: { ...scope.context!, kind: 'server' as const } }
  ]) {
    const issues = await replay(complete, target)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].confidence, 'unverified')
  }
})

test('latest load independently matches the list, does not infer basement cells or blame the base game on a miss', async t => {
  const { replay, dictionary } = await mapFixture(t, ['MapPackage'])
  const first = [version, loading('Other'), menuExit, start, mapRoom, dictionary, end]
  const second = [loading('MapPackage'), menuExit, start, basement, dictionary]
  const basementOnly = await replay([...first, ...second, end])
  assert.equal(basementOnly.length, 1)
  const issues = await replay([...first, ...second, invalid('room', 231), end])
  const candidate = issues.find(issue => issue.rule === sourceRule)!
  assert.match(candidate.summary, /第 2 次载入.*1 项 MOD 顺序匹配.*未发现同格/)
  assert.deepEqual(candidate.evidence, ['日志地块 25_33.lotheader · 未匹配到候选 MOD'])
  assert.doesNotMatch(JSON.stringify(candidate), /26_40|MapPackage|41_37/)
})

test('bounds source evidence without inflating the number of affected cells or MODs', async t => {
  const ids = Array.from({ length: 6 }, (_, n) => 'Map' + n)
  const { replay, dictionary, scope } = await mapFixture(t, ids)
  const cells = Array.from({ length: 70 }, (_, n) => n)
  scope.mods = ids.map(id => files(id, cells.map(x => 'media/maps/Map/' + x + '_33.lotheader')))
  const refs = cells.map(x => invalid('room', x).replace('25,33', x + ',33'))
  const issues = await replay([version, ...ids.map(loading), menuExit, start, dictionary, ...refs, ...refs, end])
  const candidate = issues.find(issue => issue.rule === sourceRule)!
  assert.match(candidate.summary, /70 个地块有同名文件，涉及 6 个候选 MOD.*前 64 个地块/)
  assert.equal(candidate.evidence.length, 64)
  assert.ok(candidate.evidence.every(line => line.endsWith('#4 Map3 等 6 项')))
})

test('reports building pairs without IEEE-754 rounding or duplicate line inflation', async (t) => {
  const a = mismatch + '10133262370340864 expected=10133262370340868'
  const b = mismatch + '10133262370340865 expected=10133262370340869'
  const c = mismatch + '9007323808792576 expected=9007323808792586'
  const { scan } = await fixture(t, [version, start, save, ...Array(6).fill([a, b, c]).flat(), end])
  const issues = await scan('42.21')
  assert.equal(issues.length, 1)
  const [issue] = issues
  assert.equal(issue.rule, 'MAP-LOG-BUILDING-IDS')
  assert.match(issue.summary, /18 行.*3 组.*2 个地块/)
  assert.match(issue.evidence.join('\n'), /38_36.*序号 1 → 5.*10133262370340865 → 10133262370340869/)
  assert.match(issue.evidence.join('\n'), /29_32.*序号 0 → 10/)
  assert.equal(issue.severity, 'warning')
  assert.equal(issue.appliesToScope, false)
  assert.deepEqual(issue.modIds, [])
})

test('deduplicates map and basement room errors by phase, coordinate and level', async (t) => {
  const { scan } = await fixture(t, [version, start, mapRoom, mapRoom, save, basement, basement, basement.replace('9484,0', '9484,-1'), end])
  const issues = await scan()
  assert.equal(issues.length, 1)
  assert.equal(issues[0].rule, 'MAP-LOG-DUPLICATE-ROOMS')
  assert.match(issues[0].summary, /地图文件载入时有 1 处.*地下室合并时有 2 处/)
  assert.match(issues[0].evidence.join('\n'), /第 3 行.*26_40\.lotheader.*6784, 10293, 0/)
  assert.match(issues[0].evidence.join('\n'), /第 8 行.*地下室.*10707, 9484, -1/)
})

test('uses the final load only and compares the preceding load only when its save matches', async (t) => {
  const first = [version, start, save, mapRoom, invalid('room', 1), invalid('building', 2), end]
  const second = [start, save, invalid('room', -4285071174), end]
  const { file, scan, write } = await fixture(t, [...first, ...second])
  const before = await fs.readFile(file)
  const issues = await scan()
  assert.equal(issues.length, 1)
  assert.equal(issues[0].rule, 'MAP-LOG-INVALID-REFERENCES')
  assert.match(issues[0].summary, /第 2 次载入.*1 条房间、0 条建筑.*同一存档.*1 条房间、1 条建筑/)
  assert.match(issues[0].evidence.join('\n'), /25_33.*-4285071174/)
  assert.doesNotMatch(JSON.stringify(issues), /PrivateName/)
  assert.deepEqual(await fs.readFile(file), before)
  await write([...first, start, save.replace('PrivateName', 'Other'), invalid('building', 123), end])
  assert.doesNotMatch((await scan())[0].summary, /同一存档/)
  await write([...first, start, save, end])
  assert.deepEqual(await scan(), [])
  await write([...first, version])
  assert.deepEqual(await scan(), [])
})

test('keeps mismatched versions, missing provenance and interrupted loads out of the active verdict', async (t) => {
  const { scan, write } = await fixture(t, [version, start, save, mapRoom, end])
  const [stale] = await scan('42.23.0')
  assert.match(stale.summary, /42\.21\.0.*42\.23\.0 不同/)
  assert.equal(stale.appliesToScope, false)
  assert.equal(stale.confidence, 'unverified')
  assert.match((await scan('unknown'))[0].summary, /目标版本未知/)
  await write([start, invalid('room', 231)])
  const [partial] = await scan()
  assert.match(partial.summary, /缺少日志版本.*未见载入结束标记.*未确认存档归属/)
  assert.equal(partial.appliesToScope, false)
  assert.equal(partial.severity, 'unknown')
})

test('bounds log reads, ignores partial first lines and limits evidence in oversized logs', async (t) => {
  const tail = [start, save, ...Array.from({ length: 40 }, (_, i) => invalid('room', i)), invalid('building', 421), end].join('\n')
  const { scan } = await fixture(t, [version, 'x'.repeat(8 * 1024 * 1024), tail])
  const [issue] = await scan()
  assert.match(issue.summary, /仅查看日志末尾 8 MiB.*缺少日志版本.*40 条房间、1 条建筑/)
  assert.ok(issue.evidence.length <= 12)
  assert.match(issue.evidence.join('\n'), /建筑 ID 421/)
  assert.doesNotMatch(issue.evidence.join('\n'), /第 \d+ 行/)
  assert.equal(issue.appliesToScope, false)
})

test('rejects out-of-range long values and preserves negative cell coordinates', async (t) => {
  const { scan } = await fixture(t, [version, start, save,
    mismatch + '-4294967296 expected=-4294967295',
    invalid('room', 1).replace('#1', '#9223372036854775808'), end])
  const issues = await scan()
  assert.equal(issues.length, 1)
  assert.match(issues[0].evidence.join('\n'), /地块 -1_-1 · 序号 0 → 1/)
})

test('ignores absent logs, non-files, unrelated text, malformed IDs and other log channels', async (t) => {
  const { file, scan, write } = await fixture(t)
  assert.deepEqual(await scan(), [])
  await write([version, start, save, 'ignored ' + mapRoom, mapRoom.replace('General', 'Lua'), invalid('zone', 12),
    mismatch + '9223372036854775808 expected=1', mismatch + '123 expected=123', mismatch + '1 expected=2BAD', end])
  assert.deepEqual(await scan(), [])
  await fs.unlink(file)
  await fs.mkdir(file)
  assert.deepEqual(await scan(), [])
})

test('map overlap only compares full SHA-256 of effective headers, reporting unequal, identical and unknown separately', async t => {
  const ids = ['Overlay', 'Town']
  const { replay, dictionary, scope } = await mapFixture(t, ids)
  const cells = ['25_33', '26_40', '38_36']
  const a = 'a'.repeat(64)
  const hashes = [[a, a, 'bad'], ['b'.repeat(64), a.toUpperCase(), a]]
  scope.mods = ids.map((modId, i) => ({
    modId, active: true, content: { files: cells.map((cell, j) => ({
      relativePath: 'media/maps/Map/' + cell + '.lotheader', sha256: hashes[i][j]
    })) }
  }))
  const issues = await replay([version, ...ids.map(loading), menuExit, start, mapRoom, dictionary, invalid('room', 1),
    mismatch + '10133262370340864 expected=10133262370340868', end])
  const candidate = issues.find(issue => issue.rule === sourceRule)!
  assert.match(candidate.summary, /1 格内容不同，1 格相同，1 格无法比较/)
  assert.match(candidate.evidence[0], /26_40.lotheader · 同格文件内容相同/)
  assert.match(candidate.evidence[1], /25_33.lotheader · 同格文件内容不同/)
  assert.doesNotMatch(candidate.evidence[2], /同格文件/)
  assert.equal(candidate.appliesToScope, false)
})

test('only matched complete loads can associate GLB channel targets, without copying node text or old load evidence', async t => {
  const ids = ['Mounts', 'Clothing', 'Unused']
  const { replay, scope, dictionary, cache } = await mapFixture(t, ids)
  const bone = (name: string) => prefix + 'ImportedSkeleton.collectBoneFrames > Could not find bone index for node name: "' + name + '"'
  const animations = scope.animations = new AnimationIndex()
  const json = JSON.stringify({
    asset: { version: '2.0' }, nodes: [{ name: 'Bip01_Root' }, { name: 'Cat_Rig' }, { name: 'Secret' }],
    animations: [{ channels: [{ target: { node: 0 } }, { target: { node: 0 } }, { target: { node: 2 } }] }]
  })
  const data = Buffer.alloc(20 + Math.ceil(json.length / 4) * 4, 32)
  data.write('glTF')
  data.writeUInt32LE(2, 4)
  data.writeUInt32LE(data.length, 8)
  data.writeUInt32LE(data.length - 20, 12)
  data.write('JSON', 16)
  data.write(json, 20)
  const modsRoot = path.join(cache, 'mods')
  const mod = path.join(modsRoot, 'Mounts', '42')
  const asset = path.join(mod, 'media/anims_X/private/test.glb')
  await fs.mkdir(path.dirname(asset), { recursive: true })
  await fs.writeFile(path.join(mod, 'mod.info'), 'id=Mounts\n')
  await fs.writeFile(asset, data)
  const mods = await discoverLocalMods(modsRoot, '42.21.0')
  mods[0].record.active = true
  const options = { mods, source: 'Frozen' as const, sourceLabel: 'test', catalogPath: path.join(cache, 'catalog.json'),
    game: { version: '42.21.0', revision: '4a0e9546ec', buildId: '1234', jarSha256: 'TEST', status: 'verified' as const,
      source: 'binary' as const, cachedVersion: null, cachedRevision: null, evidence: [] } }
  const manual = await buildModCatalog({ ...options, animations })
  const file = manual.mods[0].content.files.find(entry => entry.sourcePath === asset)!
  const guardIndex = new AnimationIndex()
  const guard = await buildModCatalog({ ...options, scan: new ScanDigests(), animations: guardIndex })
  assert.equal(guard.catalogDigest, manual.catalogDigest)
  assert.deepEqual(guard.mods, manual.mods)
  assert.equal(guardIndex.lookup(file.sha256), undefined)
  assert.deepEqual([...(animations.lookup(file.sha256) ?? [])], ['Bip01_Root'])
  assert.equal(animations.inspect(file.relativePath, data.subarray(0, data.length - 1), BigInt(data.length)), undefined)
  assert.equal(animations.inspect(file.relativePath, data, BigInt(data.length + 1)), undefined)
  data[20] = 0xff
  assert.equal(animations.inspect(file.relativePath, data, BigInt(data.length)), undefined)
  scope.mods = ids.map((modId, index) => ({ modId, active: index !== 2, content: {
    files: [{ ...file, sha256: index === 1 ? 'unread' : file.sha256 }]
  } }))
  const lines = [version, ...ids.map(loading), bone('Bip01_Root'), bone('Cat_Rig'), menuExit, start, dictionary,
    bone('Bip01_Root'), bone('Secret'), bone('C:/Private'), end, bone('Bip01_Root')]
  const [issue] = await replay(lines)
  assert.equal(issue.rule, 'ANIMATION-LOG-TARGETS')
  assert.equal(issue.appliesToScope, false)
  assert.deepEqual(issue.modIds, [])
  assert.match(issue.summary, /5 行.*2 种节点名.*1 份 GLB.*1 份未解析/)
  assert.match(issue.evidence.join(' '), /2 行.*#1 Mounts（1 份）.*Cat_Rig.*未匹配.*其他节点 2 行/)
  assert.doesNotMatch(JSON.stringify(issue), /Clothing|Unused|Secret|Private/i)
  assert.deepEqual(await replay([...lines, ...ids.map(loading), menuExit, start, dictionary, end]), [])
  assert.deepEqual(await replay(lines.slice(0, -2)), [])
  assert.deepEqual(await replay(lines.map(line => line.replace('PrivateName', 'Other'))), [])
  assert.deepEqual(await replay(lines, { ...scope, animations: undefined }), [])
})
