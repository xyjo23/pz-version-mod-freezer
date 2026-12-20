import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { analyzeMapDiagnostics } from './map-diagnostics'

const fixture = async (t: TestContext, lines: string[] = []) => {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-vault-map-'))
  t.after(() => fs.rm(cache, { recursive: true, force: true }))
  const file = path.join(cache, 'console.txt')
  const write = (entries: string[]) => fs.writeFile(file, entries.join('\r\n'))
  if (lines.length) await write(lines)
  return { file, write, scan: (game = '42.21.0') => analyzeMapDiagnostics(cache, game) }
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
