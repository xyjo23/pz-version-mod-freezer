import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import test, { type TestContext } from 'node:test'
import type { GameSessionContext } from '../shared/game-session'
import { exitBackups } from './exit-backup'
import { GameSessionTracker, isSessionRunning, lastLocalSession, listGameSessions, onSessionChange } from './game-session'
import { snapshotConsole } from './game-session-log'
import { listSaveCenter } from './save-center'

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-exit-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.match(path.basename(base), /^pz-exit-/)
    await fs.rm(base, { force: true, recursive: true })
  })
  const cachePath = path.join(base, 'frozen', 'sample', 'cache')
  const world = path.join(cachePath, 'Saves', 'Sandbox', 'First world')
  const other = path.join(path.dirname(world), 'Second')
  const context = { managerRoot: base, cachePath, version: '42.23', buildId: '342', source: 'Frozen' as const, managed: true }
  for (const folder of [world, other]) {
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(path.join(folder, 'players.db'), 'synthetic player')
  }
  const files = () => listSaveCenter(context)
  const backups = exitBackups({ base, resolve: async () => context, run: work => work(), check: async () => {
    assert.equal(isSessionRunning(), false)
  } })
  const dictionary = (folder: string) => 'Loading WorldDictionary:' + path.join(folder, 'WorldDictionary.bin')
  const history = path.join(base, 'sessions')
  async function play(code: number, paths: string[], save = true, late = false, second?: string) {
    const session: GameSessionContext = { directory: history, context: 'installed', modIds: [] }
    await backups.prepare({ ...context, session })
    const tracker = new GameSessionTracker({ ...context, expectedVersion: '42.23', expectedBuildId: '342', session },
      await snapshotConsole(cachePath), 100001)
    await tracker.running()
    const loaded = 'STATE: exit zombie.gameStates.GameLoadingState\n1 players found'
    await fs.appendFile(path.join(cachePath, 'console.txt'), [
      'STATE: exit zombie.gameStates.MainScreenState', ...(late ? [loaded] : []),
      ...paths.map(dictionary), ...(!late ? [loaded] : []), save ? 'Saving GlobalModData' : '',
      ...(second ? ['STATE: exit zombie.gameStates.MainScreenState', dictionary(second), loaded, 'Saving GlobalModData'] : []), ''
    ].join('\n'))
    await tracker.finish('exit', code)
    return (await listGameSessions(history))[0]
  }
  return { backups, files, play, world, other, history }
}

test('session stays visible during backup, and notifies after the receipt is persisted', async t => {
  const { history, world } = await fixture(t)
  const cachePath = path.resolve(world, '../../..')
  const statuses: boolean[] = []
  onSessionChange(() => statuses.push(isSessionRunning()))
  t.after(() => { onSessionChange() })
  const observations: unknown[] = []
  const tracker = new GameSessionTracker({
    source: 'Frozen', cachePath, expectedVersion: '42.23', expectedBuildId: '342',
    session: { directory: history, context: 'installed', modIds: [], onExit: async () => {
      observations.push(isSessionRunning(), (await listGameSessions(history))[0]?.status, (await lastLocalSession(history, cachePath))?.status)
      return 'receipt'
    } }
  }, await snapshotConsole(cachePath), 100001)
  await tracker.running()
  await tracker.finish('exit', 0)
  assert.deepEqual(observations, [false, 'normal', 'normal'])
  assert.deepEqual(statuses, [true, false])
  assert.equal((await lastLocalSession(history, cachePath))?.backupNote, 'receipt')
})

test('exit policy is opt-in, validates retention, tracks the live world and keeps paths out of session history', async t => {
  const { backups, files, world, play, history } = await fixture(t)
  assert.deepEqual(await backups.policy(), { enabled: false, keep: 5 })
  await play(0, [world])
  assert.equal((await files()).backups.length, 0)
  await assert.rejects(backups.configure({ enabled: true, keep: 0 }))
  await assert.rejects(backups.configure({ enabled: true, keep: 31 }))
  await backups.configure({ enabled: true, keep: 2 })
  const record = await play(0, [world])
  assert.match(record.limitations.join(' '), /退出自动备份已完成/)
  assert.deepEqual(record.backedUpSaveIds, [(await files()).saves.find(world => world.name === 'First world')!.id])
  assert.deepEqual((await files()).backups.map(b => [b.kind, b.name]), [['auto','First world']])
  assert.doesNotMatch(await fs.readFile(path.join(history, record.id + '.json'), 'utf8'), /First world|WorldDictionary/)
})

test('crash, missing save, late, ambiguous or out-of-library paths do not trigger auto backups', async t => {
  const { backups, files, world, other, play } = await fixture(t)
  await backups.configure({ enabled: true, keep: 5 })
  await play(1, [world])
  assert.match((await play(0, [world], false)).limitations.join(' '), /未检测到保存记录/)
  await play(0, [world], true, true)
  assert.match((await play(0, [other, world])).limitations.join(' '), /唯一的世界路径/)
  assert.match((await play(0, [path.join(world,'unknown')])).limitations.join(' '), /未匹配/)
  assert.equal((await files()).backups.length, 0)
})

test('同一进程载入可备份世界与教学模式时分别记录结果，不误报身份变化', async t => {
  const { backups, files, world, play } = await fixture(t)
  await backups.configure({ enabled: true, keep: 5 })
  const tutorial = path.join(world, '..', '..', 'Tutorial', 'Demo')
  await fs.mkdir(tutorial, { recursive: true })
  await fs.writeFile(path.join(tutorial, 'players.db'), 'synthetic')
  const result = await play(0, [world], true, false, tutorial)
  assert.equal(result.loads?.length, 2)
  assert.match(result.limitations.join(' '), /退出自动备份已完成.+模式不支持/)
  assert.doesNotMatch(result.limitations.join(' '), /身份/)
  assert.equal(result.backedUpSaveIds?.length, 1)
  assert.deepEqual((await files()).backups.map(row => row.mode), ['Sandbox'])
})
