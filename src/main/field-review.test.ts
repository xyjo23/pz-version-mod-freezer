import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { canReview, compareShots, fieldSteps } from '../shared/field-review'
import type { GameSession } from '../shared/game-session'
import { createFieldReview } from './field-review'
import { sessionScope } from './game-session'

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-review-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const base = path.join(root, 'launcher')
  const freezeRoot = path.join(root, 'frozen', 'sample')
  const cachePath = path.join(freezeRoot, 'cache')
  const world = path.join(cachePath, 'Saves', 'Sandbox', 'Trial')
  const contextPath = path.join(world, 'mods.txt')
  const player = path.join(world, 'players.db')
  const marker = path.join(freezeRoot, 'metadata', 'world-copy.json')
  const write = async (file: string, data: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
  }
  const ids = ['Example MOD', 'Horse', '42Grapeseed', 'Constown42']
  await write(marker, JSON.stringify({ mode: 'Sandbox', name: 'Trial', action: 'trial' }))
  await write(contextPath, ids.map(id => 'mod = ' + id + ',').join('\r\n'))
  await write(player, 'player content')
  await write(path.join(world, 'map_t.bin'), 'world content')
  await write(path.join(cachePath, 'Lua', 'modoptions.ini'), 'secret statement')
  const version = {
    id: 'trial', name: 'Sample', freezeRoot, cachePath, managerRoot: root, version: '42.23.0', buildId: '27379912',
    isActive: true, isHealthy: true, origin: 'Managed' as const, storageMode: 'FullCopy' as const
  }
  const scope = sessionScope('Frozen', cachePath, { context: 'save', contextPath })
  const add = async (extra?: Partial<GameSession>) => {
    await new Promise(resolve => setTimeout(resolve, 12))
    const at = new Date().toISOString()
    const id = Date.now() + '-' + randomUUID()
    const session: GameSession = {
      id, source: 'Frozen', version: '42.23.0', buildId: '27379912', context: 'save', modIds: ids,
      startedAt: at, updatedAt: at, endedAt: at, pid: 30, exitCode: 0, status: 'normal', summary: '', suggestion: '',
      menuSeen: true, worldSeen: true, loads: [{ entered: true, target: 'matched', order: 'matched', saveSeen: true, mods: ids.length, seconds: 26 }],
      evidence: [], limitations: [], comparison: null,
      storageWarnings: { total: 2, unmatched: 0, omitted: 0, mods: [{ modId: ids[0], selected: true, count: 2 }] }, ...extra
    }
    await write(path.join(base, 'game-sessions', id + '.json'), JSON.stringify({ schemaVersion: 1, scope, session }))
    return session
  }
  let busy = false
  const api = createFieldReview({ base, versions: async () => [version], check: async () => { if (busy) throw new Error('game busy') } })
  return { api, add, player, contextPath, marker, version, write, base, setBusy(value: boolean) { busy = value } }
}

test('manual map and animation work is scoped, persists, rejects stale updates and never derives a pass from game logs', async t => {
  const { api, add } = await fixture(t)
  const s = await add()
  const tasks = fieldSteps(s.modIds)
  assert.match(tasks.find(row => row.key === 'room')!.place, /7470, 10815/)
  assert.ok(tasks.some(t => t.key === 'ride') && tasks.some(t => t.key === 'edge'))
  assert.ok(!tasks.some(t => ['town', 'mutant'].includes(t.key)))
  const book = await api(s.id, { action: 'read' })
  assert.deepEqual([book.notes, book.settings, book.shots], [[], [], []])
  const command = { action: 'note' as const, revision: book.revision, key: 'room', result: 'issue' as const, note: '门口阻挡' }
  await assert.rejects(api(s.id, { ...command, key: 'town' }), /不在当前/)
  await assert.rejects(api(s.id, { ...command, note: ' ' }), /实际观察/)
  const saved = await api(s.id, command)
  await assert.rejects(api(s.id, command), /进度已变化/)
  const next = await add()
  assert.equal((await api(next.id, { action: 'read' })).notes[0].note, '门口阻挡')
  assert.equal((await api(next.id, { ...command, revision: saved.revision, result: 'clear' })).notes.length, 0)
  const unrelated = await add({ version: '42.21.0' })
  assert.equal(canReview(unrelated), false)
  await assert.rejects(api(unrelated.id, { action: 'read' }), /42\.23/)
})

test('two independent sessions require explicit setting values even after actual save-file changes', async t => {
  const { api, add, player, write } = await fixture(t)
  const a = await add()
  const before = await api(a.id, { action: 'read' })
  const setup = { action: 'setting' as const, stage: 'initial' as const, id: a.modIds[0], option: '颜色', value: '蓝色' }
  await assert.rejects(api(a.id, { ...setup, revision: before.revision }), /先采集/)
  const first = await api(a.id, { action: 'capture', revision: before.revision })
  assert.doesNotMatch(JSON.stringify(first), /player content|secret statement|Trial|\.ini:/)
  assert.equal(await fs.readFile(player, 'utf8'), 'player content')
  await assert.rejects(api(a.id, { ...setup, id: 'Horse', revision: first.revision }), /有存储警告/)
  const marked = await api(a.id, { ...setup, revision: first.revision })
  await assert.rejects(api(a.id, { ...setup, revision: marked.revision, stage: 'reload' }), /独立会话/)
  await write(player, 'changed player')
  const b = await add({ storageWarnings: undefined })
  const second = await api(b.id, { action: 'capture', revision: marked.revision })
  assert.equal(second.settings[0].after, undefined)
  assert.equal(compareShots(second.shots[0], second.shots[0]), null)
  const diff = compareShots(second.shots[0], second.shots[1])!
  assert.equal(diff.find(row => row.name === 'players.db')?.change, '已变更')
  assert.equal(diff.find(row => row.name === 'map_t.bin')?.change, '相同')
  const end = await api(b.id, { ...setup, stage: 'reload', value: '红色', revision: second.revision })
  assert.equal(end.settings[0].before, '蓝色')
  assert.equal(end.settings[0].after, '红色')
  assert.equal(end.settings[0].reloadSession, b.id)
})

test('evidence requires latest matched save on the active offline copy and rejects links or changed MOD lists', async t => {
  const { api, add, version, player, write, contextPath, setBusy, marker } = await fixture(t)
  const a = await add()
  const b = await add()
  const { revision } = await api(b.id, { action: 'read' })
  const capture = { action: 'capture' as const, revision }
  await assert.rejects(api(a.id, capture), /最近正常退出/)
  setBusy(true)
  await assert.rejects(api(b.id, capture), /game busy/)
  setBusy(false)
  version.buildId = 'wrong'
  await assert.rejects(api(b.id, capture), /已登记/)
  version.buildId = b.buildId
  const alias = player + '.bak'
  await fs.link(player, alias)
  await assert.rejects(api(b.id, capture), /独立普通文件/)
  await fs.unlink(alias)
  await write(player + '-wal', 'uncommitted')
  await assert.rejects(api(b.id, capture), /未合并/)
  await fs.unlink(player + '-wal')
  await write(contextPath, 'mod = Other')
  await assert.rejects(api(b.id, capture), /顺序与会话不符/)
  await fs.unlink(marker)
  await assert.rejects(api(b.id, capture), /由世界试运行/)
  assert.equal((await api(b.id, { action: 'read' })).shots.length, 0)
})
