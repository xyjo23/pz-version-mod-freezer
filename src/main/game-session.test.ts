import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import type { GameSession, GameSessionContext } from '../shared/game-session'
import { GameSessionTracker, isSessionRunning, listGameSessions, recordLaunchFailure } from './game-session'
import { consoleDelta } from './game-session-log'
import { monitorExternalLaunch, monitorSpawnedLaunch, snapshotConsole } from './launch-monitor'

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
