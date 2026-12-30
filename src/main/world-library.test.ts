import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeVersionSummary, LauncherSnapshot } from '../shared/types'
import { armWorldContinue, assertResumeSlotClear, continuationTarget } from './world-continue'
import { createWorldLibrary, resolveContinuation } from './world-library'
import { listSaveCenter, previewSaveRestore, applySaveRestore } from './save-center'

async function setup(t: TestContext) {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-worlds-'))
  t.after(() => fs.rm(managerRoot, { recursive: true, force: true }))
  const base = path.join(managerRoot, 'profile')
  const versions: FreezeVersionSummary[] = []
  const write = async (file: string, data = 'fixture') => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
  }
  for (const version of ['42.21.0', '42.23.0']) {
    const freezeRoot = path.join(managerRoot, 'frozen', version)
    const cachePath = path.join(freezeRoot, 'cache')
    const gamePath = path.join(freezeRoot, 'game')
    const folder = path.join(cachePath, 'Saves', 'Sandbox', '相同名称')
    await write(path.join(freezeRoot, 'metadata', 'freeze.json'), JSON.stringify({ Version: version, BuildID: '1' }))
    await write(path.join(gamePath, 'media', 'lua', 'client', 'original.lua'))
    await write(path.join(folder, 'mods.txt'), '\uFEFFVERSION = 1,\r\nmods\r\n{\r\n\tmod = \\One,\r\n\tmod = \\Two,\r\n}\r\n')
    await write(path.join(folder, 'map_ver.bin'))
    await write(path.join(folder, 'players.db'))
    await write(path.join(cachePath, 'Saves', 'Multiplayer', 'excluded', 'mods.txt'))
    versions.push({ id: version, name: version, version, origin: 'Managed', storageMode: 'FullCopy', isActive: false,
      isHealthy: true, freezeRoot, cachePath, gamePath, managerRoot, buildId: '1' })
  }
  const library = createWorldLibrary({ base, versions: async () => versions, idle: async () => {},
    activate: async root => {
      for (const v of versions) v.isActive = v.freezeRoot === root
      return { activeSource: 'Frozen', config: { FreezeRoot: root } } as LauncherSnapshot
    } })
  const v = versions[1]
  const read = async () => (await library.list()).worlds.find(row => row.target === v.freezeRoot && row.name === '相同名称')!
  const selected = await read()
  const context = selected.contextPath!
  const intent = { home: v.freezeRoot, game: v.gamePath!, cache: v.cachePath!, context, version: v.version }
  return { write, library, managerRoot, base, versions, v, selected, context, read, intent }
}

test('首页可在当前版本最后一个世界移走后定位中断备份，不误关联同名版本', async t => {
  const { versions, v, library, selected, managerRoot } = await setup(t)
  versions.splice(0, 1)
  v.isActive = true
  await library.bind(selected, true)
  const ctx = { managerRoot, cachePath: v.cachePath!, version: v.version, buildId: '1', source: 'Frozen' as const, managed: true }
  const item = (await listSaveCenter(ctx)).backups.find(b => b.kind === 'manual')!
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const rename = fs.rename
  const kill = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to)
    if (from === selected.savePath) throw new Error('injected stop')
  })
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token), /injected stop/)
  kill.mock.restore()
  const result = await library.list()
  assert.equal(result.worlds.length, 0)
  assert.deepEqual(result.interrupted, [{ target: v.freezeRoot, mode: selected.mode, name: selected.name }])
  v.isActive = false
  assert.equal((await library.list()).interrupted, undefined)
})

test('首页只比对所选世界所属版本的有效来源，不切换活动版本，保留重复和缺失证据', async t => {
  const { library, selected, versions, v, write, context } = await setup(t)
  versions[0].isActive = true
  const mods = path.join(v.cachePath!, 'mods')
  await write(path.join(versions[0].cachePath!, 'mods', 'Other', '42', 'mod.info'), 'id=Two')
  await write(path.join(mods, 'A', '42', 'mod.info'), 'id=One')
  await write(path.join(mods, 'A', '42.24', 'mod.info'), 'id=Two')
  await write(path.join(mods, 'legacy', 'mod.info'), 'id=One')
  assert.deepEqual(await library.check(selected), { missing: ['Two'], ambiguous: [] })
  await write(path.join(mods, 'WS125__A', 'common', 'mod.info'), 'id=One')
  await write(path.join(mods, '129', 'mods', 'B', '42.23', 'mod.info'), 'id=Two')
  assert.deepEqual(await library.check(selected), { missing: [], ambiguous: ['One'] })
  assert.equal(versions[0].isActive, true)
  assert.equal(v.isActive, false)
  await assert.rejects(library.check({ ...selected, key: 'unknown' }), /刷新/)
  await write(context, 'mod = Changed,')
  await assert.rejects(library.check(selected), /刷新/)
})

test('首页检查拒绝跳向其他目录的 MOD 入口', async t => {
  const { library, selected, managerRoot, v, write } = await setup(t)
  const mods = path.join(v.cachePath!, 'mods')
  await fs.mkdir(mods)
  await write(path.join(managerRoot, 'external', '42', 'mod.info'), 'id=One')
  await fs.symlink(path.join(managerRoot, 'external'), path.join(mods, 'bad'), 'junction')
  await assert.rejects(library.check(selected), /链接/)
})

test('同名世界按版本隔离，只能复查原始的世界和清单', async t => {
  const { library, base, versions, selected, v, context, write } = await setup(t)
  const { worlds } = await library.list()
  assert.equal(worlds.length, 2)
  assert.equal(new Set(worlds.map(w => w.key)).size, 2)
  assert.equal(selected.modCount, 2)
  assert.equal((await library.prepare(selected, 'continue')).target, v.freezeRoot)
  assert.ok(v.isActive)
  await assert.rejects(resolveContinuation(base, versions, selected, versions[0].freezeRoot, context))
  await assert.rejects(resolveContinuation(base, versions, selected, v.freezeRoot, context + 'x'))
  assert.equal((await resolveContinuation(base, versions, selected, v.freezeRoot, context)).context, context)
  await write(context, 'mod = Changed,')
  await assert.rejects(library.prepare(selected, 'review'), /变化/)
  await assert.rejects(library.bind(selected, true), /变化/)
})

test('绑定前世界备份可恢复为副本，清单或基线变化会停用继续，解绑保留备份', async t => {
  const { library, managerRoot, v, selected, context, read, write } = await setup(t)
  const ctx = { source: 'Frozen' as const, managed: true, managerRoot, cachePath: v.cachePath!, version: v.version, buildId: '1' }
  await library.bind(selected, true)
  assert.equal((await read()).binding, 'current')
  await assert.rejects(library.bind(selected, false), /变化/)
  const prior = await fs.readFile(context)
  await write(context, 'mod = New,')
  const changed = await read()
  assert.equal(changed.binding, 'changed')
  assert.equal(changed.canContinue, false)
  await assert.rejects(library.prepare(changed, 'continue'))
  await library.prepare(changed, 'review')
  const [backup] = (await listSaveCenter(ctx)).backups
  const plan = await previewSaveRestore(ctx, backup.id, 'copy')
  const restored = await applySaveRestore(ctx, backup.id, 'copy', plan.token)
  assert.deepEqual(await fs.readFile(path.join(restored.path, 'mods.txt')), prior)
  assert.equal(await fs.readFile(context, 'utf8'), 'mod = New,')
  await fs.writeFile(context, prior)
  assert.equal((await read()).binding, 'current')
  await write(path.join(v.freezeRoot, 'manifests', 'mods.sha256.csv'))
  assert.equal((await read()).binding, 'changed')
  await library.bind(await read(), false)
  assert.equal((await read()).binding, 'none')
  assert.equal((await listSaveCenter(ctx)).backups.length, 1)
})

test('拒绝引用版、外部版本、缺失玩家数据、越界和带链接的清单', async t => {
  const { library, v, read, context, intent } = await setup(t)
  v.storageMode = 'ThinReference'
  assert.equal((await read()).canContinue, false)
  v.origin = 'External'
  assert.equal((await library.list()).worlds.length, 1)
  v.origin = 'Managed'
  v.storageMode = 'FullCopy'
  await assert.rejects(continuationTarget({ ...intent, game: path.dirname(intent.game) }))
  await assert.rejects(continuationTarget({ ...intent, context: path.resolve(context, '../..', '..', 'Multiplayer', 'excluded', 'mods.txt') }))
  const players = path.join(path.dirname(context), 'players.db')
  await fs.unlink(players)
  assert.equal((await read()).canContinue, false)
  await fs.link(context, players)
  assert.equal((await library.list()).worlds.length, 1)
  assert.ok((await library.list()).warnings.length)
})

test('共享游戏目录的基础版不写读档脚本，复检也能发现后加入的引用版', async t => {
  const { versions, read, base, selected, context, v, library } = await setup(t)
  assert.ok(selected.canContinue)
  versions[0].storageMode = 'ThinReference'
  versions[0].gamePath = v.gamePath
  assert.equal((await read()).canContinue, false)
  await assert.rejects(resolveContinuation(base, versions, selected, v.freezeRoot, context), /其他版本/)
  await assert.rejects(library.prepare(selected, 'continue'), /其他版本/)
  assert.equal((await library.prepare(selected, 'review')).contextPath, context)
})

test('残留菜单脚本阻止普通启动与重复读档，文件锁释放后可以重试清理', async t => {
  const { intent } = await setup(t)
  const hook = await armWorldContinue(intent)
  await assert.rejects(assertResumeSlotClear(intent.game), /残留脚本/)
  await assert.rejects(armWorldContinue(intent), /残留脚本/)
  const client = path.dirname(hook.entry)
  await fs.rename(client, client + '.busy')
  await assert.rejects(hook.cleanup())
  await fs.rename(client + '.busy', client)
  await hook.cleanup()
  await assertResumeSlotClear(intent.game)
})

test('一次性菜单脚本保留原清单和最近世界，清理不删除已被替换的文件', async t => {
  const { intent, write } = await setup(t)
  const last = path.join(intent.cache, 'latestSave.ini')
  await write(last, 'Decoy')
  const data = await fs.readFile(intent.context)
  const session = await armWorldContinue(intent)
  const script = await fs.readFile(session.entry, 'utf8')
  assert.match(script, /MainScreen\.continueLatestSave/)
  assert.ok(script.includes(JSON.stringify(path.join(intent.cache, 'mods').replaceAll('\\', '/').toLowerCase() + '/')))
  assert.ok(script.includes('string.gsub(dir, "\\\\", "/")'))
  assert.match(script, /pcall\(countSources, prefix\)/)
  assert.match(script, /observe\("PZVAULT_WORLD_SOURCE"\)/)
  assert.match(script, /observe\("PZVAULT_SOURCE"\)[\s\S]+outside > 0 then print\("PZVAULT_CONTINUE_EXTERNAL_MOD"\) return end[\s\S]+Events.OnFETick.Add/)
  assert.doesNotMatch(script, /print\(.*(?:dir|root|ids:get)/)
  await session.cleanup()
  await assert.rejects(fs.stat(session.entry), { code: 'ENOENT' })
  assert.equal(await fs.readFile(last, 'utf8'), 'Decoy')
  assert.deepEqual(await fs.readFile(intent.context), data)
  const other = await armWorldContinue(intent)
  await write(other.entry, 'someone else')
  await other.cleanup()
  assert.equal(await fs.readFile(other.entry, 'utf8'), 'someone else')
})
