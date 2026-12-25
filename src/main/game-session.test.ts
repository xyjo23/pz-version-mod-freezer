import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import type { GameSession, GameSessionContext } from '../shared/game-session'
import { storageReview } from '../shared/storage-review'
import { GameSessionTracker, isSessionRunning, listGameSessions, recordLaunchFailure } from './game-session'
import { consoleDelta } from './game-session-log'
import { monitorExternalLaunch, monitorSpawnedLaunch, snapshotConsole } from './launch-monitor'
import { liveVramWarning, recordVram, validSessionVram, vramHistoryText, vramPressure, vramSampleInterval, type VramReading } from '../shared/vram'

const fixture = async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-session-'))
  const directory = path.join(root, 'history')
  const cache = path.join(root, 'cache')
  await fs.mkdir(cache)
  const log = path.join(cache, 'console.txt')
  const session: GameSessionContext = {
    directory, context: 'save', contextPath: path.join(root, 'personal-world', 'mods.txt'), modIds: ['Library', 'Tool', 'Legacy']
  }
  const options = {
    source: 'Frozen' as const, expectedVersion: '42.21', expectedBuildId: '1234', cachePath: cache,
    executable: path.join(root, 'synthetic.exe'), session, sessionPollMs: 15, survivalMs: 40, pollMs: 10,
    args: ['-password', 'secret-param', '-token=concealed-param'], reportRoot: path.join(root, 'reports')
  }
  const steam = { ...options, source: 'Steam' as const, imageName: 'synthetic.exe', detectionMs: 40 }
  const history = () => listGameSessions(directory)
  const until = async (check: (row: GameSession) => boolean): Promise<GameSession> => {
    for (let i = 0; i < 150; i++) {
      const found = (await history()).find(check)
      if (found) return found
      await delay(20)
    }
    throw new Error('Timed out observing ' + JSON.stringify(await history()))
  }
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('pz-session-'))
    await fs.rm(root, { force: true, recursive: true, maxRetries: 4 })
  })
  return { root, cache, directory, log, session, options, steam, history, until }
}

test('the verified ZombieBuddy Lua menu event counts as menu evidence, agent startup alone does not', async t => {
  const { cache, log, options, history } = await fixture(t)
  const startup = new GameSessionTracker(options, await snapshotConsole(cache), 401)
  await fs.writeFile(log, '[ZB] activating ZombieBuddy v2.3.4\nWaiting for Java mods approval…\n')
  await startup.finish('exit', 0)
  assert.equal((await history())[0].menuSeen, false)
  const menu = new GameSessionTracker(options, await snapshotConsole(cache), 402)
  await fs.appendFile(log, 'LOG  : Lua          f:0> [ZombieBuddy] ZombieBuddy.getVersion() = 2.3.4\r\n')
  await menu.finish('exit', 0)
  const result = (await history()).find(row => row.pid === 402)!
  assert.equal(result.menuSeen, true)
  assert.equal(result.worldSeen, false)
})

test('older ZombieBuddy and the disabled loader notification establish menu arrival without world entry', async t => {
  const { cache, log, options, history } = await fixture(t)
  for (const [pid, message] of [[403, 'ZombieBuddy.getVersion() = 2.3.3'], [404, 'showing installation notification.']] as const) {
    const tracker = new GameSessionTracker(options, await snapshotConsole(cache), pid)
    await fs.appendFile(log, 'LOG  : Lua          f:0> [ZombieBuddy] ' + message + '\r\nGameThread exited\n')
    await tracker.finish('exit', 0)
    const result = (await history()).find(row => row.pid === pid)!
    assert.equal(result.menuSeen, true)
    assert.equal(result.worldSeen, false)
    assert.equal(result.status, 'normal')
  }
})

test('42.23 re-tagged menu callback survives a MOD-requested restart without implying world entry', async t => {
  const { cache, log, options, history } = await fixture(t)
  for (const [pid, tag, seen] of [[405, 'ZombieBuddy', true], [406, 'Other', false]] as const) {
    const tracker = new GameSessionTracker(options, await snapshotConsole(cache), pid)
    await fs.appendFile(log, 'LOG  : General      f:0> [' + tag + ']     [ZombieBuddy] ZombieBuddy.getVersion() = 2.3.4\r\nGameThread exited.\r\n')
    await tracker.finish('exit', 0)
    const result = (await history()).find(row => row.pid === pid)!
    assert.equal(result.menuSeen, seen)
    assert.equal(result.worldSeen, false)
    assert.equal(result.status, 'normal')
  }
})

test('native process remains observed beyond launch, reports stages, links only known MOD IDs and masks sensitive data', async t => {
  const { cache, directory, log, options, until } = await fixture(t)
  await fs.writeFile(log, 'FATAL: stale crash\nSTATE: exit zombie.gameStates.MainScreenState\n')
  const before = await snapshotConsole(cache)
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume();process.stdin.once("end", () => process.exit(7))'])
  t.after(() => { if (child.exitCode === null) child.kill() })
  const result = await monitorSpawnedLaunch(child, options, before)
  assert.equal(result.status, 'running')
  assert.doesNotMatch(result.output, /secret-param|concealed-param/)
  assert.equal(isSessionRunning(), true)
  const started = await until(s => s.status === 'running')
  assert.equal(started.menuSeen, false)
  assert.equal(started.evidence.length, 0)
  await fs.appendFile(log, 'STATE: exit zombie.gameStates.MainScreenState\nSTATE: exit zombie.gameStates.GameLoadingState\n1 players found\n')
  await until(s => s.menuSeen && s.worldSeen)
  await fs.appendFile(log, 'ERROR: Lua [Tool] failed username=John 192.0.2.1\nERROR: Lua [Tool] failed SteamID=99999999999999999\njava.lang.NullPointerException: [UnknownMod] C:\\Users\\John\\file.txt\n')
  const during = await until(s => s.evidence.length === 2)
  assert.deepEqual(during.evidence.map(r => [r.kind, r.modId, r.count]), [['lua', 'Tool', 2], ['java', null, 1]])
  child.stdin.end()
  const ended = await until(s => s.status === 'crash' && !isSessionRunning())
  assert.equal(ended.exitCode, 7)
  assert.equal(ended.id, started.id)
  assert.ok(ended.endedAt)
  const data = await fs.readFile(path.join(directory, ended.id + '.json'), 'utf8')
  assert.doesNotMatch(data, /stale|UnknownMod|192\.0\.2\.1|99999999999999999|John|secret-param|Users|personal-world/)
  assert.equal(ended.evidence[0].count, 2)
})

const general = (line: string) => 'LOG  : General      f:0> ' + line
const loadMod = (id: string) => 'LOG  : Mod          f:0> loading ' + id
const departMenu = general('STATE: exit zombie.gameStates.MainScreenState')
const loadDone = general('STATE: exit zombie.gameStates.GameLoadingState')
const saveStart = general('Saving GlobalModData')
const requested = general('    PZVAULT_CONTINUE_REQUESTED')

const workshopScript = 'E:/Users/private/SteamApps/workshop/content/108600/1234567890/mods/Talis New Music/42/media/lua/client/options.lua'
const scriptCall = (id: string, file: string, write = false) =>
  'LOG  : Mod          f:152> mod ' + id + ' calls ' + (write ? 'getFileWriter' : 'getFileReader') +
  ' at ' + file + ':846; use getModStorage():' + (write ? 'writer(name) or appender(name)' : 'reader(name)') + ' instead'

test('Lua callers are unique by exact preflight ID and source across partial samples, without paths or storage destinations', async t => {
  const { options, cache, log, session, history, directory } = await fixture(t)
  const local = path.join(cache, 'mods', 'WS1234567890__private', 'common', 'media', 'lua', 'shared', 'Fatal.lua')
  session.installedIds = ['Tool', 'Tool', '测试 模组', 'Case', 'case', '99999999999999999']
  await fs.writeFile(log, scriptCall('Library', workshopScript) + '\n')
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 621)
  const events = [
    scriptCall('Tool', workshopScript), scriptCall('Tool', workshopScript.replaceAll('/', '\\'), true),
    scriptCall('测试 模组', workshopScript), scriptCall('Tool', local), scriptCall('Legacy', local),
    ...['Unknown', 'tool', 'Case', '99999999999999999'].map(id => scriptCall(id, workshopScript))
  ].join('\r\n')
  const split = events.indexOf('测试') + 1
  await fs.appendFile(log, events.slice(0, split))
  await tracker.running()
  assert.deepEqual((await history())[0].luaSources?.workshop.mods, ['Tool'])
  await fs.appendFile(log, events.slice(split))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.luaSources, {
    workshop: { mods: ['Tool', '测试 模组'], unlistedLines: 4 },
    cache: { mods: ['Tool', 'Legacy'], unlistedLines: 0 }
  })
  assert.equal(row.status, 'normal')
  assert.deepEqual(row.evidence, [])
  assert.doesNotMatch(await fs.readFile(path.join(directory, row.id + '.json'), 'utf8'),
    /private|Unknown|Case|99999999999999999|1234567890|WS123|Talis|SteamApps|options\.lua|Fatal/)
})

test('inventory paths, other games, mixed text and malformed Lua calls cannot establish runtime sources', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 622)
  const sample = scriptCall('Tool', workshopScript)
  await fs.writeFile(log, [
    general(workshopScript), 'LOG  : Mod f:0> loading ' + workshopScript, general(sample),
    'WARN : Mod f:0 at ChooseGameInfo.readModInfoAux > broken modid "Tool" in ' +
      workshopScript.replace('media/lua/client/options.lua', 'mod.info') + ': cannot use mod storage',
    sample.replace('Mod ', 'Lua '), sample.replace('108600/', '108601/'), sample.replace('1234567890/', 'id/'),
    sample.replace('/SteamApps/', '/otherSteamApps/'), sample.replace('42/media', '../media'),
    sample.replace('media/lua/client', 'extras'), sample.replace('options.lua', 'mod.info'),
    sample.replace('getFileReader', 'getFileWriter'), sample + ' in a message', sample.slice(0, -1),
    scriptCall('Tool', 'C:/other/cache/mods/Tool/media/lua/shared/another.lua')
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.luaSources, { workshop: { mods: [], unlistedLines: 0 }, cache: { mods: [], unlistedLines: 0 } })
  assert.equal(row.storageWarnings?.total, 1)
})

const sourceLine = 'PZVAULT_SOURCE_COUNTS local=2 external=0 unknown=1 total=3'
const worldLine = 'PZVAULT_WORLD_SOURCE_COUNTS local=1 external=2 unknown=0 total=3'

test('menu and entry reports stay distinct, bounded and scoped to fresh, complete game log records', async t => {
  const { cache, log, options, history } = await fixture(t)
  await fs.writeFile(log, general(worldLine) + '\n')
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 623)
  await fs.appendFile(log, [
    general('  ' + sourceLine), worldLine, general('chat ' + worldLine), general(worldLine + ' comment'),
    general(worldLine.replace('total=3', 'total=4')), general(worldLine.replace('local=1', 'local=-1')),
    general('PZVAULT_WORLD_SOURCE_COUNTS local=20001 external=0 unknown=0 total=20001')
  ].join('\n') + '\n')
  await tracker.running()
  const [menu] = await history()
  assert.deepEqual(menu.sourceCounts, { local: 2, external: 0, unknown: 1, total: 3 })
  assert.equal(menu.worldSourceCounts, undefined)
  await fs.appendFile(log, general(worldLine).replace('General', 'Lua') + '\n')
  await tracker.running()
  const [entry] = await history()
  assert.deepEqual(entry.sourceCounts, menu.sourceCounts)
  assert.deepEqual(entry.worldSourceCounts, { local: 1, external: 2, unknown: 0, total: 3 })
  assert.equal(entry.worldSeen, false)
  await fs.writeFile(log, general('PZVAULT_SOURCE_UNAVAILABLE') + '\n')
  await tracker.running()
  const [reset] = await history()
  assert.equal(reset.sourceCounts, null)
  assert.equal(reset.worldSourceCounts, undefined)
  await fs.appendFile(log, general('PZVAULT_WORLD_SOURCE_UNAVAILABLE'))
  await tracker.finish('exit', 0)
  assert.equal((await history())[0].worldSourceCounts, null)
})

test('source history rejects invalid counts, duplicate labels and arbitrary embedded paths, preserves older sessions', async t => {
  const { options, cache, log, session, history, directory } = await fixture(t)
  session.context = 'installed'
  session.installedIds = Array.from({ length: 513 }, (_, i) => 'Item' + i)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 624)
  await fs.writeFile(log, [general(sourceLine), ...session.installedIds.map(id => scriptCall(id, workshopScript))].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.sourceCounts, undefined)
  assert.equal(row.luaSources?.workshop.mods.length, 512)
  assert.equal(row.luaSources?.workshop.unlistedLines, 1)
  const file = path.join(directory, row.id + '.json')
  const stored = JSON.parse(await fs.readFile(file, 'utf8'))
  const valid = { local: 2, external: 0, unknown: 1, total: 3 }
  const invalidCounts = [false, { ...valid, total: 4 }, { ...valid, external: -1, total: 2 },
    { ...valid, unknown: 0.1, total: 2.1 }, { ...valid, path: 'C:/private' }]
  for (const bad of [...invalidCounts.flatMap(value => [{ sourceCounts: value }, { worldSourceCounts: value }]),
    ...[null, { path: 'C:/private' }, { mods: ['C:/private'] }, { mods: ['A', 'a'] }, { mods: session.installedIds },
      { unlistedLines: -1 }].map(value => ({ luaSources: { ...row.luaSources,
        workshop: value && { ...row.luaSources!.workshop, ...value } } }))]) {
    await fs.writeFile(file, JSON.stringify({ ...stored, session: { ...stored.session, ...bad } }))
    assert.equal((await history()).length, 0)
  }
  delete stored.session.luaSources
  await fs.writeFile(file, JSON.stringify(stored))
  assert.equal((await history()).length, 1)
})

test('only the explicit external MOD stop marks auto-continue as blocked and excludes that process from comparisons', async t => {
  const { options, cache, log, history } = await fixture(t)
  const stop = 'PZVAULT_CONTINUE_EXTERNAL_MOD'
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 625)
  await fs.writeFile(log, [general('PZVAULT_SOURCE_COUNTS local=2 external=1 unknown=0 total=3'),
    stop, general('chat ' + stop)].join('\n') + '\n')
  await tracker.running()
  assert.equal((await history())[0].continueBlockedExternal, undefined)
  await fs.appendFile(log, general('    ' + stop) + '\n')
  await tracker.running()
  assert.match((await history())[0].suggestion, /停止自动继续/)
  await tracker.finish('exit', 0)
  const [blocked] = await history()
  assert.equal(blocked.continueBlockedExternal, true)
  assert.equal(blocked.continueRequested, undefined)
  assert.equal(blocked.status, 'normal')
  assert.match(blocked.summary, /自动继续已停止/)
  const later = new GameSessionTracker(options, await snapshotConsole(cache), 626)
  await later.finish('exit', 0)
  assert.equal((await history()).find(row => row.pid === 626)?.comparison, null)
})

test('B42 matches the selected world and 246 ordered MODs on both loads without persisting save paths', async t => {
  const { root, cache, options, session, history, log, directory } = await fixture(t)
  session.modIds = Array.from({ length: 246 }, (_, i) => 'Mod-' + i)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 423)
  const round = (seconds: number) => [
    ...session.modIds.map(loadMod), departMenu,
    general('Loading WorldDictionary:' + path.join(root, 'personal-world', 'WorldDictionary.bin')),
    general('game loading took ' + seconds + ' seconds'), loadDone, general('    1 players found'), saveStart
  ]
  await fs.writeFile(log, [requested, ...round(246), general('STATE: exit zombie.gameStates.IngameState'), ...round(29)].join('\r\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.continueRequested, true)
  assert.equal(row.worldSeen, true)
  const { sessionEvidence } = await import('../shared/session-evidence')
  const actual = sessionEvidence(row)
  assert.equal(actual.reloaded, true)
  assert.equal(actual.saves, 2)
  assert.equal(actual.entered, 2)
  assert.equal(actual.normal, true)
  assert.ok(row.loads!.every(r => r.enteredMs! >= 0 && r.savedMs! >= r.enteredMs!))
  assert.deepEqual(row.loads?.map(({ enteredMs, savedMs, ...facts }) => facts), [246, 29].map(seconds => ({
    seconds, mods: 246, target: 'matched', order: 'matched', entered: true, saveSeen: true
  })))
  assert.doesNotMatch(await fs.readFile(path.join(directory, row.id + '.json'), 'utf8'), /personal-world|WorldDictionary/)
})

test('resource load time, player count before GameLoadingState and save start alone cannot prove entry', async t => {
  const { root, cache, options, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 424)
  await fs.writeFile(log, [
    requested, ...['Tool', 'Library', 'Legacy'].map(loadMod), departMenu,
    general('Loading WorldDictionary:' + path.join(root, 'another-world', 'WorldDictionary.bin')),
    general('game loading took 31 seconds'), general('1 players found'), loadDone, saveStart
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.loads, [{ seconds: 31, mods: 3, order: 'different', target: 'different', entered: false, saveSeen: false }])
  assert.equal(row.worldSeen, false)
  const { sessionEvidence } = await import('../shared/session-evidence')
  assert.equal(sessionEvidence(row).reloaded, false)
  assert.equal(sessionEvidence(row).longestMs, undefined)
  assert.match(row.summary, /未确认进入所选世界/)
})

test('menu audio failure with a clean exit gives a specific hint and cannot become a successful resume baseline', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 425)
  await fs.writeFile(log, requested + '\nERROR: Lua f:0> Object tried to call nil in CrossedStopMenuAudio\n')
  await tracker.finish('exit', 0)
  const [failed] = await history()
  assert.equal(failed.status, 'normal')
  assert.match(failed.summary, /未确认进入所选世界/)
  assert.match(failed.suggestion, /Crossed.*-nosound/)
  const next = new GameSessionTracker(options, await snapshotConsole(cache), 426)
  await next.finish('exit', 0)
  assert.equal((await history()).find(row => row.pid === 426)?.comparison, null)
})

test('translation warnings stay distinct from JVM errors and map, model and storage findings', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 427)
  await fs.writeFile(log, [
    ...Array(14).fill('WARN : General f:0 at Translator.reportMissingArgumentsFromPastAbuse> Exception thrown java.util.IllegalFormatConversionException: a'),
    'WARN : Mod f:0 at ChooseGameInfo.readModInfoAux > broken modid x cannot use mod storage',
    'ERROR: General f:0 at BuildingRoomsEditor.checkBuildingAndRoomIDs> buildingDef.ID=12',
    'ERROR: General f:0 at ImportedSkeleton.collectBoneFrames > Could not find bone index'
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.evidence.map(e => [e.kind, e.count]), [['warning', 14], ['warning', 1], ['error', 1], ['error', 1]])
  assert.deepEqual(row.storageWarnings, { total: 1, unmatched: 1, omitted: 0, mods: [] })
  assert.match(row.suggestion, /地图/)
})

const storageLine = (id: string) => 'WARN : Mod          f:0 at ChooseGameInfo.readModInfoAux       > broken modid "' +
  id + '" in C:\\Users\\private\\mods\\[Tool]\\42\\mod.info: remove " "; only A-Z, a-z, 0-9 and the separators _ . - are allowed. Until then this mod cannot use mod storage'

test('storage review only links repeated selected IDs and save/re-entry observations with matching worlds, builds and ordered loads', async t => {
  const { cache, session, root, options, log, history } = await fixture(t)
  session.modIds = ['Tool+', '地图 A']
  session.installedIds = [...session.modIds, 'Inventory Only']
  const round = async (pid: number, save: boolean) => {
    const tracker = new GameSessionTracker(options, await snapshotConsole(cache), pid)
    await fs.appendFile(log, [...session.installedIds!.map(storageLine).reverse(), ...session.modIds.map(loadMod), departMenu,
      general('Loading WorldDictionary:' + path.join(root, 'personal-world', 'WorldDictionary.bin')),
      loadDone, general('    1 players found'), ...(save ? [saveStart] : []), ''].join('\n'))
    await tracker.finish('exit', 0)
    return (await history()).find(row => row.pid === pid)!
  }
  const before = await round(443, true)
  const after = await round(444, false)
  assert.match(storageReview(before).steps, /尚未确认/)
  const linked = storageReview(after, before)
  assert.equal(linked.repeats, 2)
  assert.deepEqual(linked.rows.map(row => [row.order, row.reason, row.repeated]),
    [[1, '符号', true], [2, '空格、非 ASCII 字符', true], [undefined, '空格', false]])
  assert.match(linked.steps, /再次入场/)
  for (const other of [{ ...before, buildId: 'other' }, { ...before, id: 'other' }, { ...before, modIds: [...before.modIds].reverse() },
    { ...before, loads: [{ ...before.loads![0], target: 'different' as const }] }]) {
    const review = storageReview(after, other)
    assert.equal(review.repeats, 0)
    assert.doesNotMatch(review.steps, /再次入场/)
  }
  const reload = { ...before, loads: [...before.loads!, ...after.loads!] }
  assert.match(storageReview(reload).steps, /再次入场/)
})

test('storage warnings group exact inventory IDs across rescans, independently of the active list and path tags', async t => {
  const { options, cache, log, session, history } = await fixture(t)
  const ids = ["[B42] Writer's Pack (items)+", '测试 模组', ...Array.from({ length: 16 }, (_, i) => 'Other ' + i)]
  session.installedIds = [...ids, ids[0], 'Tool']
  session.modIds = ['Tool', ids[0]]
  await fs.writeFile(log, storageLine(ids[0]) + '\r\n')
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 430)
  const events = [...ids, ...ids, ...ids, ids[0], ids[0], ids[1], ids[1]].map(storageLine).join('\r\n')
  const split = events.indexOf('测试') + 1
  await fs.appendFile(log, events.slice(0, split))
  await tracker.running()
  assert.equal((await history())[0].storageWarnings?.total, 1)
  await fs.appendFile(log, events.slice(split))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.storageWarnings, {
    total: 58, unmatched: 0, omitted: 0,
    mods: ids.map((modId, index) => ({ modId, selected: index === 0, count: index < 2 ? 5 : 3 }))
  })
  assert.deepEqual(row.evidence.map(e => [e.kind, e.modId, e.count]), [['warning', null, 58]])
  assert.doesNotMatch(JSON.stringify(row), /private|mod\.info|storageWarning":/)
  assert.match(row.suggestion, /启动前清单/)
  assert.equal(row.status, 'normal')
})

test('untrusted, mis-cased, ambiguous or uninstalled storage labels remain counts only', async t => {
  const { options, cache, log, session, history } = await fixture(t)
  const unsafe = ['99999999999999999', 'name@example.org', 'C:\\Users\\someone', '127.0.0.1', 'x'.repeat(161)]
  session.installedIds = ['Other Name', 'Mixed Case', 'mixed case', 'legacy', ...unsafe]
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 431)
  const labels = ['Tool', 'unknown ID', 'Other name', 'Mixed Case', 'mixed case', 'legacy', ...unsafe]
  await fs.writeFile(log, labels.map(storageLine).join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.deepEqual(row.storageWarnings, { total: labels.length, unmatched: labels.length, omitted: 0, mods: [] })
  assert.equal(row.evidence[0].modId, null)
  assert.doesNotMatch(JSON.stringify(row), /private|unknown ID|Other name|Mixed Case|999999|someone|example|127\.0\.0|xxxxx/i)
  assert.match(row.suggestion, /无法据此确认/)
})

test('bounded storage details prefer selected IDs and never displace crash evidence', async t => {
  const { options, cache, log, session, history } = await fixture(t)
  const others = Array.from({ length: 41 }, (_, index) => 'Inventory ' + index)
  session.installedIds = [...others, 'Selected Name']
  session.modIds = ['Selected Name']
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 432)
  const labels = [others[0], ...others, 'Selected Name', others[0], 'Selected Name']
  await fs.writeFile(log, [...labels.map(storageLine), 'java.lang.OutOfMemoryError: Java heap space'].join('\n'))
  await tracker.finish('exit', 1)
  const [row] = await history()
  assert.equal(row.storageWarnings?.total, labels.length)
  assert.equal(row.storageWarnings?.omitted, 4)
  assert.equal(row.storageWarnings?.mods.length, 40)
  assert.deepEqual(row.storageWarnings?.mods.find(m => m.selected), { modId: 'Selected Name', selected: true, count: 2 })
  assert.ok(row.evidence.some(e => e.kind === 'memory'))
  assert.match(row.suggestion, /内存/)
})

test('history labels only inventory matches without a selected world and rejects malformed storage details', async t => {
  const { options, cache, log, session, history, directory } = await fixture(t)
  session.context = 'installed'
  session.modIds = session.installedIds = ['Inventory Name']
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 433)
  await fs.writeFile(log, storageLine('Inventory Name'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  const info = row.storageWarnings!
  assert.deepEqual(info.mods, [{ modId: 'Inventory Name', selected: false, count: 1 }])
  const file = path.join(directory, row.id + '.json')
  const stored = JSON.parse(await fs.readFile(file, 'utf8'))
  for (const bad of [null, { total: 2 }, { unmatched: -1 }, { total: 2, omitted: 1 },
    { mods: [{ ...info.mods[0], modId: 'C:/private' }] }, { mods: [{ ...info.mods[0], selected: true }] },
    { total: 2, mods: [...info.mods, ...info.mods] }]) {
    stored.session.storageWarnings = bad && { ...info, ...bad }
    await fs.writeFile(file, JSON.stringify(stored))
    assert.equal((await history()).length, 0)
  }
  delete stored.session.storageWarnings
  await fs.writeFile(file, JSON.stringify(stored))
  assert.equal((await history())[0].id, row.id)
})

test('large warning groups cannot conceal later memory and Java failures', async t => {
  const { options, cache, log, session, history } = await fixture(t)
  session.modIds = Array.from({ length: 55 }, (_, i) => 'Tool-' + i)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 428)
  await fs.writeFile(log, [
    ...session.modIds.map(id => 'WARN : Lua f:0> require("[' + id + ']") failed'),
    'java.lang.NullPointerException', 'java.lang.OutOfMemoryError: Java heap space'
  ].join('\n'))
  await tracker.finish('exit', 1)
  const [row] = await history()
  assert.equal(row.evidence.length, 40)
  assert.ok(row.evidence.some(e => e.kind === 'java'))
  assert.ok(row.evidence.some(e => e.kind === 'memory'))
  assert.match(row.suggestion, /内存/)
})

test('load history is bounded and a truncated prefix cannot imply out-of-order mods', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 429)
  await fs.writeFile(log, ['x'.repeat(4 * 1024 * 1024), loadMod('Tool'), departMenu].join('\n') + '\n')
  await tracker.running()
  assert.equal((await history())[0].loads?.[0].order, 'unknown')
  await fs.appendFile(log, Array.from({ length: 14 }, (_, i) => departMenu + '\n' + general('game loading took ' + i + ' seconds')).join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.loads?.length, 12)
  assert.equal(row.loads?.[0].seconds, 2)
  assert.equal(row.limitations.filter(limit => limit.includes('12')).length, 1)
})

test('Build 42 vanilla require warnings do not imply a MOD failure even beside other ERROR lines', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 101)
  await fs.writeFile(log, [
    'ERROR: General f:0 at AngelCodeFont.parseFnt > texture unavailable',
    'WARN : Lua f:0 at Lua(Vanilla).example > require("mods/Tool/private") failed',
    'WARN : Lua f:0 at Lua(Vanilla).other > require("[Library]") failed',
    'LOG  : Lua f:0 at Lua(Vanilla).example > optional.lua',
    'LOG  : General f:100> GameThread exited.'
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.status, 'normal')
  assert.deepEqual(row.evidence.map(e => [e.kind, e.count, e.modId]), [['error', 1, null], ['lua', 2, null]])
  assert.match(row.evidence[1].message, /原版 Lua.*警告.*WARN/)
  assert.match(row.suggestion, /依赖加载警告/)
  assert.doesNotMatch(row.suggestion, /MOD/)
  assert.doesNotMatch(JSON.stringify(row), /private|dependencyWarning/)
})

test('Lua errors take priority over dependency warnings and only suggest a MOD when the error is linked', async t => {
  const { options, cache, log, history } = await fixture(t)
  for (const linked of [false, true]) {
    const tracker = new GameSessionTracker(options, await snapshotConsole(cache), linked ? 102 : 103)
    await fs.appendFile(log, [
      'WARN : Lua f:0 at Lua(Script).init > require("missing") failed [Library]',
      'ERROR: Lua f:1> require("missing") failed' + (linked ? ' [Tool]' : ''),
      'WARN : Lua f:2 at Lua(Vanilla).init > require("optional") failed',
      ''
    ].join('\n'))
    await tracker.finish('exit', 7)
    const row = (await history()).find(s => s.pid === (linked ? 102 : 103))!
    assert.equal(row.status, 'crash')
    assert.equal(row.evidence.length, 3)
    assert.match(row.evidence[0].message, /WARN/)
    assert.doesNotMatch(row.evidence[1].message, /WARN/)
    assert.equal(row.evidence[1].modId, linked ? 'Tool' : null)
    assert.match(row.suggestion, linked ? /核对关联 MOD/ : /未定位到关联 MOD/)
  }
})

test('Viewpoint collector failure, Lua errors and texture pressure remain distinct without a selected save', async t => {
  const { options, cache, log, history } = await fixture(t)
  const session = { directory: options.session.directory, modIds: [], installedIds: ['Viewpoint', 'Other', '99999999999999999'] }
  const tracker = new GameSessionTracker({ ...options, session }, await snapshotConsole(cache), 115)
  await fs.writeFile(log, [
    "LOG  : General f:0> [Viewpoint] collector: the game's Java does not start with [-XX:+UseShenandoahGC]: exit 1: Picked up JAVA_TOOL_OPTIONS: private",
    'FATAL ERROR in native method: processing of -javaagent failed, processJavaStart failed',
    'LOG  : General f:0> [Viewpoint] video memory: 27 evictions (164 MiB) in 0.5 s, 371 MiB of 4096 free',
    "LOG  : General f:0> [Viewpoint] setup: first person waits for the game's Texture compression",
    'ERROR: General f:0> Lua((MOD:viewpoint)).start> Exception thrown',
    'ERROR: Lua [Other] failed',
    'ERROR: Lua((MOD:99999999999999999)).start> Exception thrown',
    'LOG  : General f:0> GameThread exited.', ''
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.status, 'normal')
  assert.deepEqual(row.modIds, [])
  assert.match(row.suggestion, /纹理压缩.*Lua/)
  assert.equal(row.evidence.filter(e => e.kind === 'graphics').length, 2)
  assert.ok(row.evidence.some(e => e.kind === 'java' && e.message.includes('子进程')))
  assert.ok(row.evidence.some(e => e.kind === 'lua' && e.modId === 'Viewpoint'))
  assert.doesNotMatch(JSON.stringify(row), /private|Other|99999999999999999/)
})

test('agent aborts outside the Viewpoint child log remain severe', async t => {
  const { options, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 116)
  await fs.writeFile(log, [
    "LOG  : General f:0> [Viewpoint] collector: the game's Java does not start with [x]: exit 1: Picked up JAVA_TOOL_OPTIONS:",
    'LOG  : General f:0> resumed',
    'FATAL ERROR in native method: processing of -javaagent failed, processJavaStart failed', ''
  ].join('\n'))
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.status, 'unknown')
  assert.ok(row.evidence.some(e => e.kind === 'fatal'))
})

test('history compares only the same source and selected context against its most recent normal exit', async t => {
  const { options, cache, session, history } = await fixture(t)
  const before = await snapshotConsole(cache)
  const record = async (ids: string[], contextPath: string, code: number) => {
    const tracker = new GameSessionTracker({
      ...options, session: { ...session, modIds: ids, contextPath }, expectedVersion: '42.23'
    }, before, 4101)
    await tracker.finish('exit', code)
  }
  const old = new GameSessionTracker(options, before, 4100)
  await old.finish('exit', 0)
  await record(['Other'], path.join(cache, 'different-save'), 0)
  await record(['WrongBaseline'], session.contextPath!, 8)
  await record(['Tool', 'Library', 'New'], session.contextPath!, 7)
  const current = (await history()).find(s => s.modIds.includes('New'))!
  assert.ok(current.comparison)
  assert.equal(current.comparison.version, '42.21')
  assert.equal(current.comparison.versionChanged, true)
  assert.deepEqual(current.comparison.added, ['New'])
  assert.deepEqual(current.comparison.removed, ['Legacy'])
  assert.equal(current.comparison.orderChanged, true)
  assert.equal((await history()).find(s => s.modIds[0] === 'Other')!.comparison, null)
})

test('rotation, larger in-place rewrites, partial lines and touches never recycle old evidence', async t => {
  const { cache, log, options, history } = await fixture(t)
  await fs.writeFile(log, 'FATAL: stale evidence\n')
  const before = await snapshotConsole(cache)
  await fs.utimes(log, new Date(), new Date(Date.now() + 10000))
  assert.equal((await consoleDelta(before, 1000)).bytes.length, 0)
  const tracker = new GameSessionTracker(options, before, 100)
  await fs.writeFile(log, 'ERROR: Lua [Library] failed\njava.lang.OutOfMem')
  await tracker.running()
  await fs.appendFile(log, 'oryError: Java heap space')
  await tracker.finish('exit', 2)
  const [row] = await history()
  assert.deepEqual(row.evidence.map(item => item.kind), ['lua', 'memory'])
  assert.match(row.suggestion, /内存/)
  assert.ok(row.limitations.some(value => /替换或重写/.test(value)))
  const snapshot = await snapshotConsole(cache)
  await fs.rename(log, path.join(cache, 'yesterday.txt'))
  await fs.writeFile(log, 'ERROR: new\n')
  const replacement = await consoleDelta(snapshot, 100)
  assert.equal(replacement.rotated, true)
  assert.equal(replacement.bytes.toString(), 'ERROR: new\n')
})

test('bounded log reads report omissions and avoid trusting a partial fatal line', async t => {
  const { cache, log, options, history } = await fixture(t)
  const before = await snapshotConsole(cache)
  const tracker = new GameSessionTracker(options, before, 202)
  await fs.writeFile(log, 'x'.repeat(4 * 1024 * 1024) + ' FATAL\nERROR: Lua [Tool] failure\n')
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.status, 'normal')
  assert.deepEqual(row.evidence.map(item => item.kind), ['lua'])
  assert.ok(row.limitations.some(value => value.includes('4 MiB')))
})

test('FATAL lines mentioning Lua or Java prevent an apparently clean Steam exit from becoming a normal baseline', async t => {
  const { steam, cache, log, history } = await fixture(t)
  const tracker = new GameSessionTracker(steam, await snapshotConsole(cache), 301)
  await fs.writeFile(log, 'FATAL: Lua [Tool] script.lua\nFATAL: java.lang.RuntimeException\nGameThread exited.\n')
  await tracker.finish('exit', null)
  const [result] = await history()
  assert.equal(result.status, 'unknown')
  assert.deepEqual(result.evidence.map(row => row.kind), ['fatal', 'fatal'])
  assert.equal(result.evidence[0].modId, 'Tool')
})

test('Steam dismissal, failed start and missing PID each produce a single launch-failed record', async t => {
  const { steam, session, history, cache } = await fixture(t)
  await assert.rejects(monitorExternalLaunch(async () => { throw new Error('start failure') }, { ...steam, listPids: async () => [] }), /start failure/)
  const missing = await monitorExternalLaunch(async () => {}, { ...steam, listPids: async () => [] })
  assert.equal(missing.status, 'not-detected')
  const busy = await monitorExternalLaunch(async () => { throw new Error('unexpected launch') }, { ...steam, listPids: async () => [1] })
  assert.equal(busy.status, 'already-running')
  await recordLaunchFailure(session, 'Steam', '42.21', '1', cache)
  const list = await history()
  assert.equal(list.length, 4)
  assert.ok(list.every(s => s.status === 'launch-failed' && !s.pid && !s.endedAt))
  assert.equal(isSessionRunning(), false)
})

test('Steam monitoring only infers a normal shutdown with a positive marker, treats lost probes as interrupted', async t => {
  const { steam, log, until } = await fixture(t)
  for (const [pid, status] of [[7001, 'normal'], [7002, 'unknown'], [7003, 'interrupted']] as const) {
    let state: 'idle' | 'alive' | 'gone' = 'idle'
    const result = await monitorExternalLaunch(async () => { state = 'alive' }, {
      ...steam, listPids: async () => {
        if (state === 'gone' && status === 'interrupted') throw new Error('tasklist failed')
        return state === 'alive' ? [pid] : []
      }
    })
    assert.equal(result.pid, pid)
    if (status === 'normal') await fs.appendFile(log, 'LOG  : General f:0> GameThread exited.\n')
    state = 'gone'
    const row = await until(s => s.pid === pid && s.status === status && !isSessionRunning())
    assert.equal(row.exitCode, null)
    assert.equal(!!row.endedAt, status !== 'interrupted')
  }
})

test('early exit and spawn errors are persisted and do not become healthy baselines', async t => {
  const { options, cache, history } = await fixture(t)
  const before = await snapshotConsole(cache)
  const child = spawn(process.execPath, ['-e', 'process.exit(9)'])
  const result = await monitorSpawnedLaunch(child, { ...options, survivalMs: 10000 }, before)
  assert.equal(result.status, 'early-exit')
  const nonexistent = spawn(path.join(cache, 'DOES-NOT-EXIST.exe'), [])
  await assert.rejects(monitorSpawnedLaunch(nonexistent, options, before), /ENOENT/)
  const list = await history()
  assert.equal(list.length, 2)
  assert.equal(list.find(s => s.status === 'early-exit')?.exitCode, 9)
  assert.ok(list.some(s => s.status === 'launch-failed'))
  assert.ok(list.every(s => !s.comparison))
})

test('JVM failure must match PID in the new report header; raw crash contents stay private', async t => {
  const { options, cache, history, directory } = await fixture(t)
  for (const pid of [301, 302]) {
    const before = await snapshotConsole(cache)
    const tracker = new GameSessionTracker(options, before, pid)
    await delay(20)
    await fs.writeFile(path.join(cache, 'hs_err_pid' + pid + '.log'),
      '# There is insufficient memory for the Java Runtime Environment to continue.\n# JVM: pid=301, tid=9988\n# private token and machine name')
    await tracker.finish('exit', null)
  }
  const entries = await history()
  const matched = entries.find(s => s.pid === 301)!
  assert.equal(matched.status, 'crash')
  assert.equal(matched.evidence[0].kind, 'memory')
  assert.doesNotMatch(await fs.readFile(path.join(directory, matched.id + '.json'), 'utf8'), /private token/)
  assert.equal(entries.find(s => s.pid === 302)?.status, 'unknown')
})

test('显存提示区分低容量和已占满，采样峰值只在相同容量下合并', () => {
  const at = new Date().toISOString()
  const crowded = { totalMiB: 4096, usedMiB: 3914 }
  const low = { totalMiB: 4096, usedMiB: 600 }
  const room = { totalMiB: 8192, usedMiB: 7000 }
  assert.equal(vramPressure(crowded), 'tight')
  assert.equal(vramPressure(low), 'small')
  assert.equal(vramPressure(room), 'normal')
  assert.equal(vramPressure({ totalMiB: 10240, usedMiB: 9216 }), 'tight')
  assert.equal(vramPressure({ totalMiB: 2048, usedMiB: 1536 }), 'tight')
  const peak = recordVram(recordVram(null, crowded, at), low, at)
  assert.equal(peak.peakMiB, 3914)
  assert.equal(peak.tightSamples, 1)
  assert.equal(recordVram(peak, room, at).tightSamples, 0)
  assert.equal(validSessionVram({ ...peak, tightSamples: 3 }), false)
  assert.equal(validSessionVram({ ...peak, tightSamples: undefined }), true)
  assert.equal(vramSampleInterval(peak), 5000)
  assert.equal(vramSampleInterval(recordVram(null, room, at)), 15000)
  const high = recordVram(null, crowded, at)
  assert.equal(liveVramWarning(high, Date.parse(at)), true)
  assert.equal(liveVramWarning(high, Date.parse(at) + 20000), false)
  assert.equal(liveVramWarning(peak, Date.parse(at)), false)
  assert.equal(peak.samples, 2)
  assert.equal(recordVram(peak, room, at).samples, 1)
  assert.equal(validSessionVram(peak), true)
  for (const invalid of [{ peakMiB: 0 }, { samples: -1 }, { peakMiB: 5000 }, { sampledAt: 'bad' }]) {
    assert.equal(validSessionVram({ ...peak, ...invalid }), false)
  }
})

test('整卡显存紧张只累计相邻读数，时钟回退和探测中断不算持续或恢复', () => {
  const at = (seconds: number) => new Date(seconds * 1000).toISOString()
  const high = { totalMiB: 4096, usedMiB: 3800 }
  const low = { totalMiB: 4096, usedMiB: 2200 }
  const first = recordVram(null, high, at(0))
  assert.match(vramHistoryText(first), /没有连续/)
  const second = recordVram(first, high, at(5))
  const third = recordVram(second, high, at(15), true)
  assert.equal(third.pressure?.currentMs, 15000)
  const recovered = recordVram(third, low, at(20))
  const highAgain = recordVram(recovered, { ...high, usedMiB: 3854 }, at(25))
  const next = recordVram(highAgain, high, at(30))
  assert.deepEqual(next.pressure, { currentMs: 5000, longestMs: 15000, totalMs: 20000, recoveries: 1, peakAt: at(25) })
  assert.deepEqual(next.postEntry, { samples: 4, tightSamples: 3, peakMiB: 3854 })
  assert.match(vramHistoryText(next), /最长 15 秒.*累计约 20 秒.*1 次缓解/)
  assert.ok(validSessionVram(next))
  const late = recordVram(next, high, at(41))
  assert.equal(late.pressure?.currentMs, 0)
  assert.equal(late.pressure?.totalMs, 20000)
  assert.equal(recordVram(late, low, at(40)).pressure?.recoveries, 1)
  assert.equal(recordVram(late, low, at(101)).pressure?.recoveries, 1)
  const reset = recordVram(late, { totalMiB: 8192, usedMiB: 10 }, at(46))
  assert.equal(reset.pressure?.totalMs, 0)
  assert.equal(reset.postEntry, undefined)
  const legacy = { ...next, pressure: undefined, postEntry: undefined }
  assert.ok(validSessionVram(legacy))
  assert.equal(vramHistoryText(legacy), '')
  assert.equal(recordVram(legacy, high, at(35)).pressure?.totalMs, 0)
  for (const malformed of [{ totalMs: -1 }, { longestMs: 21000 }, { currentMs: 16000 }, { recoveries: 2 }, { peakAt: 'bad' }]) {
    assert.ok(!validSessionVram({ ...next, pressure: { ...next.pressure!, ...malformed } }))
  }
  assert.ok(!validSessionVram({ ...next, postEntry: { ...next.postEntry!, tightSamples: 5 } }))
})

test('模拟八小时显存采样，入场后单独统计，记录大小不随时长增长', () => {
  const start = Date.UTC(2026, 0, 1)
  const at = (index: number) => new Date(start + index * 5000).toISOString()
  let sample = recordVram(null, { totalMiB: 4096, usedMiB: 3900 }, at(0))
  const intervals = 8 * 60 * 60 / 5
  for (let i = 1; i <= intervals; i++) {
    // Only the last four hours are continuously above the threshold.
    const usedMiB = i < intervals / 2 ? 3200 : 3800
    sample = recordVram(sample, { totalMiB: 4096, usedMiB }, at(i), true)
  }
  assert.equal(sample.samples, 5761)
  assert.equal(sample.peakMiB, 3900)
  assert.deepEqual(sample.postEntry, { samples: 5760, tightSamples: 2881, peakMiB: 3800 })
  assert.equal(sample.pressure?.longestMs, 4 * 60 * 60 * 1000)
  assert.equal(sample.pressure?.recoveries, 1)
  assert.ok(validSessionVram(sample))
  assert.ok(JSON.stringify(sample).length < 512)
})

test('4 GiB 从首个读数起每五秒采样，合并常规写入并立即保存峰值、入场和退出', async t => {
  const { cache, options, history, until, directory, log } = await fixture(t)
  options.session.monitorVram = true
  let elapsed = 0, calls = 0, usedMiB = 2200
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 742, 15, async () => {
    calls++
    return { totalMiB: 4096, usedMiB }
  }, () => elapsed)
  try {
    await tracker.running()
    const row = await until(s => s.vram?.samples === 1)
    const disk = async () => (JSON.parse(await fs.readFile(path.join(directory, row.id + '.json'), 'utf8')).session as GameSession).vram
    const saved = async (n: number) => {
      for (let i = 0; i < 100; i++) {
        if ((await disk())?.samples === n) return
        await delay(20)
      }
      assert.fail('未保存预期的显存采样 ' + n)
    }
    await saved(1)
    elapsed = 4999
    await delay(60)
    assert.equal(calls, 1)
    elapsed = 5000
    await until(s => s.vram?.samples === 2)
    assert.equal((await disk())?.samples, 1)
    elapsed = 30000
    await saved(3)
    usedMiB = 3854
    elapsed = 35000
    await saved(4)
    assert.equal((await disk())?.peakMiB, 3854)
    await fs.appendFile(log, 'STATE: enter IngameState\n')
    await until(s => s.worldSeen)
    usedMiB = 3700
    elapsed = 40000
    await saved(5)
    assert.equal((await disk())?.postEntry?.samples, 1)
    usedMiB = 3400
    elapsed = 45000
    await saved(6)
    elapsed = 50000
    await until(s => s.vram?.samples === 7)
    assert.equal((await disk())?.samples, 6)
  } finally {
    await tracker.finish('exit', 0)
  }
  const [session] = await history()
  assert.equal(session.vram?.samples, 7)
  assert.deepEqual(session.vram?.postEntry, { samples: 3, tightSamples: 1, peakMiB: 3700 })
  assert.equal(session.status, 'normal')
})

test('显存采样与退出解耦，不保存设备身份，不改变会话结果', async t => {
  const { cache, options, history, until } = await fixture(t)
  options.session.monitorVram = true
  const before = await snapshotConsole(cache)
  const probe = async () => ({ totalMiB: 4096, usedMiB: 3914, deviceId: 'omit' })
  const tracker = new GameSessionTracker(options, before, 706, 20, probe)
  await tracker.running()
  await until(s => !!s.vram)
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.status, 'normal')
  assert.equal(row.vram?.peakMiB, 3914)
  assert.equal(row.vram?.samples, 1)
  assert.doesNotMatch(JSON.stringify(row), /deviceId|omit/)
  let release!: (reading: VramReading) => void
  const pending = new Promise<VramReading>(resolve => { release = resolve })
  const second = new GameSessionTracker(options, before, 707, 20, () => pending)
  await second.running()
  await second.finish('exit', 0)
  release(await probe())
  const next = (await history()).find(s => s.pid === 707)
  assert.equal(next?.vram, null)
  assert.equal(next?.status, 'normal')
})

test('显存工具故障不会误报崩溃或隐藏日志', async t => {
  const { cache, options, history } = await fixture(t)
  options.session.monitorVram = true
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 708, 20, async () => { throw new Error('offline') })
  await tracker.running()
  await tracker.finish('exit', 0)
  const [row] = await history()
  assert.equal(row.vram, null)
  assert.equal(row.status, 'normal')
  assert.equal(tracker.writeFailed, false)
})

test('prior unfinished sessions project as interrupted on restart, corrupt entries are ignored', async t => {
  const { options, cache, history, directory } = await fixture(t)
  const tracker = new GameSessionTracker(options, await snapshotConsole(cache), 999)
  await tracker.finish('exit', 0)
  const [old] = await history()
  const file = path.join(directory, old.id + '.json')
  const data = JSON.parse(await fs.readFile(file, 'utf8'))
  data.session.status = 'running'
  await fs.writeFile(file, JSON.stringify(data))
  await fs.writeFile(path.join(directory, '1234567890123-00000000-0000-0000-0000-000000000000.json'), '{')
  const updated = await history()
  assert.equal(updated.length, 1)
  assert.equal(updated[0].status, 'interrupted')
  assert.equal(updated[0].endedAt, null)
  assert.equal(isSessionRunning(), false)
})
