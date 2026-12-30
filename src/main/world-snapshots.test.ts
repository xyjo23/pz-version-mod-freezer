import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import type { SnapshotRecord } from '../shared/world-snapshots'
import { installSnapshotHeap, snapshotHeap } from './runtime-settings'
import { createBackupSpace } from './backup-space'
import { createWorldLibrary } from './world-library'
import { createWorldSnapshots } from './world-snapshots'
import { checkSnapshotPayload } from './backup-health'
import { snapshotLayout, treeDigest } from './world-snapshot-files'
import { createModRepair } from './mod-repair'

const selected = 'cache/Saves/Sandbox/河畔'
const modList = selected + '/mods.txt'
const player = selected + '/players.db'
const gameAsset = 'game/media/lua/client/fixture.lua'
const modAsset = 'cache/mods/One/42/media/fixture.txt'
const read = (root: string, file: string) => fs.readFile(path.join(root, file), 'utf8')
const absent = (file: string) => assert.rejects(fs.lstat(file), { code: 'ENOENT' })
const enabled = (ids: string[]) => 'VERSION = 1,\nmods\n{\n' + ids.map(id => '    mod = \\' + id + ',\n').join('') + '}\n'
const hash = (data: string) => createHash('sha256').update(data).digest('hex').toUpperCase()
const payload = (record: SnapshotRecord) => path.join(record.folder, 'payload')

async function setup(t: TestContext) {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-snapshots-'))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(managerRoot)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(managerRoot).startsWith('pz-snapshots-'))
    await fs.rm(managerRoot, { recursive: true, force: true })
  })
  const base = path.join(managerRoot, 'profile')
  const home = path.join(managerRoot, 'frozen', 'original')
  const write = async (root: string, file: string, data: string) => {
    const output = path.resolve(root, file)
    assert.ok(output.startsWith(managerRoot + path.sep))
    await fs.mkdir(path.dirname(output), { recursive: true })
    await fs.writeFile(output, data)
  }
  const config: FreezeConfig = {
    ManagerRoot: managerRoot, FreezeRoot: home, Version: '42.23.0', BuildID: '25001', StorageMode: 'FullCopy',
    GamePath: path.join(home, 'game'), CachePath: path.join(home, 'cache'), ManifestPath: path.join(home, 'manifests'),
    ReportPath: path.join(home, 'reports'), BackupPath: path.join(home, 'backups')
  }
  const versions: FreezeVersionSummary[] = [{
    id: 'original', name: '原始环境', version: config.Version!, buildId: config.BuildID, isActive: true,
    isHealthy: true, origin: 'Managed', managerRoot, storageMode: config.StorageMode,
    freezeRoot: home, gamePath: config.GamePath, cachePath: config.CachePath
  }]
  await write(home, 'metadata/freeze.json', JSON.stringify(config))
  const files: Record<string, string> = {
    'game/ProjectZomboid64.exe': 'inert test fixture',
    [gameAsset]: '-- inert test fixture',
    'cache/options.ini': 'width=1280',
    'cache/mods/default.txt': enabled(['Two']),
    'cache/mods/One/42/mod.info': 'name=One\nid=One\n',
    [modAsset]: 'original MOD data',
    'cache/mods/Two/42/mod.info': 'name=Two\nid=Two\n',
    'cache/mods/Unused/42/mod.info': 'name=Unused\nid=Unused\n',
    [player]: 'player at capture',
    [modList]: enabled(['One', 'Two']),
    [selected + '/map_ver.bin']: '42',
    [selected + '/chunks/1.bin']: 'map data'
  }
  for (const kind of ['mods', 'game']) {
    const prefix = kind === 'game' ? 'game/' : 'cache/mods/'
    const csv = Object.entries(files).filter(([name]) => name.startsWith(prefix)).map(([name, data]) =>
      '"' + name.slice(prefix.length).replaceAll('/', '\\') + '","' + Buffer.byteLength(data) + '","' + hash(data) + '"\r\n')
    files['manifests/' + kind + '.sha256.csv'] = '"RelativePath","Length","SHA256"\r\n' + csv.join('')
  }
  for (const [file, data] of Object.entries(files)) await write(home, file, data)
  const excluded = ['cache/Saves/Sandbox/邻居', 'cache/Saves/Apocalypse/河畔', 'cache/Saves/Multiplayer/联机']
  for (const world of excluded) await write(home, world + '/players.db', 'different player')
  await write(home, 'cache/Server/private.ini', 'private server settings')
  await write(home, 'cache/console.txt', 'private log')
  const library = createWorldLibrary({
    base, versions: async () => versions, idle: async () => {},
    activate: async () => { throw new Error('快照不应切换活动版本') }
  })
  const api = createWorldSnapshots({ base, managerRoot: async () => managerRoot, versions: async () => versions, check: async () => {} })
  const current = async () => {
    const { worlds } = await library.list()
    const world = worlds.find(row => row.savePath === path.join(home, selected))
    assert.ok(world)
    return { key: world.key, revision: world.revision }
  }
  const capture = async (label = '完整快照') => {
    const ref = await current()
    const preview = await api.preview({ action: 'capture', ref, label })
    const result = await api.apply(preview.token)
    const record = (await api.list(ref)).records.find(item => item.id === result.snapshotId)
    assert.ok(record)
    assert.equal(record.label, label)
    assert.equal(record.key, ref.key)
    return { preview, record }
  }
  const checkCopy = async (root: string) => {
    for (const [file, data] of Object.entries(files)) {
      assert.equal(await read(root, file), data, file)
      const stat = await fs.lstat(path.join(root, file))
      assert.ok(stat.isFile())
      assert.equal(stat.nlink, 1, file)
    }
    for (const file of [...excluded, 'cache/Server', 'cache/console.txt']) await absent(path.join(root, file))
  }
  return { api, library, managerRoot, base, home, config, versions, current, write, capture, checkCopy, files }
}

test('only older verified snapshots can be recycled and restored copies retain proof for reindexing', async t => {
  const { api, managerRoot, base, capture, home, write } = await setup(t)
  await write(home, 'game/projectzomboid.jar', 'synthetic game fixture')
  const first = (await capture('first')).record
  const second = (await capture('second')).record
  const bin = path.join(managerRoot, 'simulated-trash')
  const storage = createBackupSpace({
    base, snapshots: api, managerRoot: async () => managerRoot, check: async () => {},
    trash: async folder => { assert.equal(folder, first.folder); await fs.rename(folder, bin) }
  })
  const report = await storage.scan()
  const old = report.items.find(r => !r.protected)
  assert.ok(old, JSON.stringify(report))
  await storage.recycle(report.token, old.id, true)
  assert.deepEqual((await api.list()).records.map(r => r.id), [second.id])
  await fs.rename(bin, first.folder)
  const proof = await api.verify(first.id, true)
  assert.ok(proof.token)
  await api.repairIndex(proof.token, true)
  assert.equal((await api.list()).records.length, 2)
})

test('旧快照深检保留归档路径原样，按 Windows 文件名核对混合大小写的清单、JAR 和启动配置', async t => {
  const { home, config, base, api, capture, write } = await setup(t)
  const jar = hash('inert jar')
  await write(home, 'metadata/freeze.json', JSON.stringify({ ...config, GameJarSHA256: jar }))
  await write(home, 'game/PROJECTZOMBOID.JAR', 'inert jar')
  await write(home, 'game/PROJECTZOMBOID64.JSON', '{}')
  const { record } = await capture()
  await fs.unlink(path.join(base, 'world-snapshot-index', record.id + '.proof'))
  assert.deepEqual((await api.verify(record.id, false)).warnings, [])

  // Construct the original digest for the exact spelling in a legacy payload.
  const archive = payload(record)
  await fs.rename(path.join(archive, modList), path.join(archive, selected, 'temp-name'))
  await fs.rename(path.join(archive, selected, 'temp-name'), path.join(archive, selected, 'MODS.TXT'))
  const verifyLegacy = async () => {
    const { dirs, items } = await snapshotLayout({ archive })
    const entries = await Promise.all(items.map(async item => ({ ...item, hash: hash(await fs.readFile(item.source, 'utf8')) })))
    const expected = { mods: hash(await read(archive, 'manifests/mods.sha256.csv')), digest: treeDigest(dirs, entries) }
    return checkSnapshotPayload(archive, record, expected, jar)
  }
  assert.deepEqual((await verifyLegacy()).warnings, [])
  await write(archive, 'game/PROJECTZOMBOID64.JSON', JSON.stringify({ vmArgs: ['-javaagent:untrusted.jar'] }))
  await assert.rejects(verifyLegacy(), /外部 Java/)
})

test('环境快照整树深检可脱离原库，识别校验期间变动、硬链接与同长度篡改', async t => {
  const { home, managerRoot, api, capture, write } = await setup(t)
  await write(home, 'game/projectzomboid.jar', 'inert jar')
  const { record } = await capture()
  await fs.rename(home, path.join(managerRoot, 'offline'))
  const checked = await api.verify(record.id, false)
  assert.equal(checked.files, record.files)
  assert.deepEqual(checked.warnings, [])
  assert.equal(checked.token, undefined)
  const target = path.join(payload(record), player)
  const alias = path.join(managerRoot, 'external-link')
  await fs.link(target, alias)
  await assert.rejects(api.verify(record.id, false), /链接/)
  await fs.unlink(alias)
  const original = await fs.readFile(target)
  let changed = false
  await assert.rejects(api.verify(record.id, false, () => {
    if (!changed) { changed = true; writeFileSync(target, Buffer.alloc(original.length, 66)) }
  }), /校验失败/)
  await assert.rejects(api.verify(record.id, false), /摘要/)
  assert.deepEqual(await fs.readdir(path.join(managerRoot, 'frozen')), [])
})

test('快照已落盘而索引写满时保留提交凭据，重建服务后只能确认补登记一次', async t => {
  const { home, managerRoot, base, api, current, write } = await setup(t)
  await write(home, 'game/projectzomboid.jar', 'inert jar')
  const plan = await api.preview({ action: 'capture', ref: await current(), label: '断电前' })
  const id = path.basename(plan.targetPath)
  const anchor = path.join(base, 'world-snapshot-index', id + '.json')
  const open = fs.open
  const disk = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args)
    if (args[0] === anchor && args[1] === 'wx') {
      t.mock.method(handle, 'writeFile', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) })
    }
    return handle
  })
  await assert.rejects(api.apply(plan.token), /索引/)
  disk.mock.restore()
  await absent(anchor)
  const next = createWorldSnapshots({ base, managerRoot: async () => managerRoot, versions: async () => [], check: async () => {} })
  assert.equal((await next.list()).records.length, 0)
  const rows = await next.interruptions()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].pendingId, id)
  const cancelled = await next.verify(id, true)
  await assert.rejects(next.repairIndex(cancelled.token!, false), /确认/)
  await assert.rejects(next.repairIndex(cancelled.token!, true), /确认/)
  await absent(anchor)
  const verified = await next.verify(id, true)
  assert.match(await next.repairIndex(verified.token!, true), /已补登记/)
  await assert.rejects(next.repairIndex(verified.token!, true), /重新/)
  assert.deepEqual(await next.interruptions(), [])
  assert.equal((await next.list()).records[0].id, id)
  const restore = await next.preview({ action: 'restore', id, label: '恢复' })
  const result = await next.apply(restore.token)
  assert.notEqual(result.path, home)
  assert.equal(await read(result.path, player), await read(home, player))
})

test('中断排查只定位现场，无独立凭据、凭据损坏、索引抢占或内容被改时拒绝补登记', async t => {
  const { api, base, home, managerRoot, capture, write } = await setup(t)
  await write(home, 'game/projectzomboid.jar', 'inert jar')
  const { record } = await capture()
  const pin = path.join(base, 'world-snapshot-index', record.id)
  const marker = pin + '.proof'
  const anchor = pin + '.json'
  const data = await fs.readFile(marker)
  await fs.unlink(anchor)
  await fs.unlink(marker)
  const paths = ['.personal-staging-123', '.world-staging-456', 'save-backups/.pz-save-789']
  for (const dir of paths) await write(managerRoot, dir + '/keep', 'still here')
  assert.equal((await api.interruptions()).length, 4)
  assert.ok((await api.interruptions()).every(row => !row.pendingId))
  await assert.rejects(api.verify(record.id, true))
  await fs.writeFile(marker, JSON.stringify({ manager: managerRoot, hash: 'bad' }))
  await assert.rejects(api.verify(record.id, true), /摘要/)
  await fs.writeFile(marker, data)
  const before = await api.verify(record.id, true)
  await fs.writeFile(anchor, 'keep', { flag: 'wx' })
  await assert.rejects(api.repairIndex(before.token!, true), /覆盖/)
  assert.equal(await fs.readFile(anchor, 'utf8'), 'keep')
  await fs.unlink(anchor)
  const latest = await api.verify(record.id, true)
  await write(payload(record), modAsset, 'changed after audit')
  await assert.rejects(api.repairIndex(latest.token!, true), /校验失败/)
  await absent(anchor)
  for (const dir of paths) assert.equal(await read(managerRoot, dir + '/keep'), 'still here')
})

test('同名世界替换后不会继承原绑定、最近备份、快照或环境差异，损坏的备份有提示', async t => {
  const { library, api, managerRoot, current, capture, home, write } = await setup(t)
  await library.bind(await current(), true)
  const old = await capture('原世界')
  assert.ok((await api.list(await current())).lastBackupAt)
  await fs.rename(path.join(home, selected), path.join(managerRoot, 'old-save'))
  await fs.cp(path.join(managerRoot, 'old-save'), path.join(home, selected), { recursive: true })
  const replaced = await current()
  const row = (await library.list()).worlds.find(world => world.key === replaced.key)!
  assert.equal(row.binding, 'changed')
  assert.equal(row.canContinue, false)
  assert.match(row.reason, /存档目录/)
  const local = await api.list(replaced)
  assert.equal(local.lastBackupAt, undefined)
  assert.match(local.warnings.join(' '), /同名备份/)
  assert.equal(local.records.length, 0)
  assert.equal((await api.list()).records[0].id, old.record.id)
  const fresh = await capture('同路径新档')
  assert.match(fresh.record.changes.join(' '), /首份/)
  assert.notEqual(old.record.sourceSaveId, fresh.record.sourceSaveId)
  await library.bind(await current(), true)
  await write(managerRoot, 'save-backups/broken/backup.json', '{')
  const rebound = await api.list(await current())
  assert.ok(rebound.lastBackupAt)
  assert.match(rebound.warnings.join(' '), /broken/)
  assert.deepEqual(rebound.records.map(r => r.id), [fresh.record.id])
})

test('完整快照只收录指定单机世界，保留游戏、配置、未启用 MOD 和两代清单差异', async t => {
  const { api, capture, checkCopy, home, write, managerRoot } = await setup(t)
  const first = await capture('第一代')
  assert.deepEqual(first.preview.modIds, ['One', 'Two'])
  assert.equal(first.record.version, '42.23.0')
  assert.equal(first.record.buildId, '25001')
  assert.equal(first.record.mode, 'Sandbox')
  assert.equal(first.record.name, '河畔')
  assert.equal(path.dirname(first.record.folder), path.join(managerRoot, 'world-snapshots'))
  await checkCopy(payload(first.record))
  await write(home, modList, enabled(['Two', 'Unused']))
  await write(home, player, 'second player')
  const second = await capture('第二代')
  assert.notEqual(first.record.id, second.record.id)
  assert.deepEqual(second.record.modIds, ['Two', 'Unused'])
  assert.match(second.preview.changes.join(' '), /One/)
  assert.match(second.preview.changes.join(' '), /Unused/)
  assert.deepEqual(second.record.changes, second.preview.changes)
  assert.equal((await api.list()).records.length, 2)
  assert.equal(await read(payload(second.record), player), 'second player')
  await checkCopy(payload(first.record))
})

test('保留 B42 已知 MOD 设置和本世界技能日志，排除同名异模式、联机和未知私有数据', async t => {
  const { api, home, capture, current, write } = await setup(t)
  const store = 'cache/mod_storage/'
  const journal = store + 'skillrecoveryjournal/SkillRecoveryJournal/'
  const included = [store + 'crossed/Crossed-first-restart.txt', store + 'modernstatus/ModernStatusConfig2.txt',
    journal + 'Sandbox/河畔/SinglePlayer.json']
  const excluded = [journal + 'Sandbox/邻居/SinglePlayer.json', journal + 'Apocalypse/河畔/SinglePlayer.json',
    journal + 'Multiplayer/河畔/SinglePlayer.json', store + 'crossed/private.txt', store + 'other/trust.json']
  for (const file of [...included, ...excluded]) await write(home, file, file)
  const { record } = await capture()
  const restore = await api.preview({ action: 'restore', id: record.id, label: '' })
  const restored = await api.apply(restore.token)
  const trial = await api.preview({ action: 'trial', ref: await current(), label: '' })
  const copy = await api.apply(trial.token)
  for (const root of [payload(record), restored.path, copy.path]) {
    for (const file of included) assert.equal(await read(root, file), file)
    for (const file of excluded) await absent(path.join(root, file))
  }
  await write(home, store + 'cleanui/CleanUIConfig.txt/private', 'not a config file')
  await assert.rejects(capture(), /文件缺失、链接或类型异常/)
})

test('移除来源后，仍可从归档恢复独立完整版本并重新识别世界', async t => {
  const { api, capture, home, managerRoot, versions, checkCopy, write } = await setup(t)
  const { record } = await capture()
  versions.length = 0
  assert.equal(path.dirname(home), path.join(managerRoot, 'frozen'))
  await fs.rename(home, path.join(managerRoot, 'offline'))
  const preview = await api.preview({ action: 'restore', id: record.id, label: '恢复测试' })
  assert.equal(path.dirname(preview.targetPath), path.join(managerRoot, 'frozen'))
  assert.notEqual(preview.targetPath, home)
  await absent(preview.targetPath)
  const { world } = await api.apply(preview.token)
  assert.ok(world)
  assert.equal(world.target, preview.targetPath)
  assert.equal(world.savePath, path.join(world.target, selected))
  assert.equal(world.modCount, 2)
  assert.equal(world.copy, 'restore')
  await checkCopy(world.target)
  const config: FreezeConfig = JSON.parse(await read(world.target, 'metadata/freeze.json'))
  assert.equal(config.FreezeRoot, world.target)
  assert.equal(config.GamePath, path.join(world.target, 'game'))
  assert.equal(config.CachePath, path.join(world.target, 'cache'))
  assert.equal(config.StorageMode, 'FullCopy')
  await write(world.target, player, 'changed after restore')
  await checkCopy(payload(record))
  await absent(home)
})

test('试运行建立独立版本，原世界和共享游戏资源不变，令牌只能应用一次', async t => {
  const { api, managerRoot, home, current, checkCopy, write, files } = await setup(t)
  const shared = path.join(managerRoot, 'shared')
  await fs.link(path.join(home, gameAsset), shared)
  const preview = await api.preview({ action: 'trial', ref: await current(), label: '试运行' })
  assert.equal(path.dirname(preview.targetPath), path.join(managerRoot, 'frozen'))
  assert.notEqual(preview.targetPath, home)
  await absent(preview.targetPath)
  const { world } = await api.apply(preview.token)
  assert.ok(world)
  assert.equal(world.copy, 'trial')
  assert.equal(world.target, preview.targetPath)
  await checkCopy(world.target)
  for (const file of [gameAsset, player, modAsset]) {
    await write(world.target, file, 'trial changes')
    assert.equal(await read(home, file), files[file])
  }
  assert.equal(await fs.readFile(shared, 'utf8'), files[gameAsset])
  await assert.rejects(api.apply(preview.token))
  assert.equal((await api.list()).records.length, 0)
  assert.equal((await fs.readdir(path.join(managerRoot, 'frozen'))).length, 2)
})

test('预览后 MOD 内容变动会阻断发布且消耗令牌，已占用的目标目录不覆盖', async t => {
  const { api, home, current, write } = await setup(t)
  const ref = await current()
  const capture = await api.preview({ action: 'capture', ref, label: '' })
  await write(home, modAsset, 'source changed after preview')
  await assert.rejects(api.apply(capture.token), /变化/)
  await assert.rejects(api.apply(capture.token), /过期/)
  await absent(capture.targetPath)
  const trial = await api.preview({ action: 'trial', ref, label: '' })
  await write(trial.targetPath, 'keep', 'occupied')
  await assert.rejects(api.apply(trial.token), /占用/)
  assert.equal(await read(trial.targetPath, 'keep'), 'occupied')
  assert.deepEqual(await fs.readdir(trial.targetPath), ['keep'])
  assert.equal((await api.list()).records.length, 0)
})

test('同长度归档内容篡改会拒绝恢复并清理暂存，损坏记录不会吞掉其他快照', async t => {
  const { api, capture, managerRoot, write } = await setup(t)
  const old = (await capture('完整')).record
  const bad = (await capture('被篡改')).record
  const data = await read(payload(bad), player)
  await write(payload(bad), player, 'x'.repeat(data.length))
  const preview = await api.preview({ action: 'restore', id: bad.id, label: '' })
  await assert.rejects(api.apply(preview.token), /摘要/)
  await absent(preview.targetPath)
  assert.ok(!(await fs.readdir(managerRoot)).some(name => name.startsWith('.world-staging-')))
  await write(bad.folder, 'snapshot.json', '{}')
  const status = await api.list()
  assert.deepEqual(status.records.map(row => row.id), [old.id])
  assert.ok(status.warnings.length > 0)
  await assert.rejects(api.preview({ action: 'restore', id: bad.id, label: '' }), /摘要/)
  await assert.rejects(api.preview({ action: 'restore', id: '../outside', label: '' }), /编号/)
})

test('未完成的 MOD 事务会阻断快照，世界硬链接和游戏目录联接均遭拒绝', async t => {
  const { api, home, write, current, managerRoot } = await setup(t)
  const ref = await current()
  const request = { action: 'capture', label: '', ref } as const
  for (const kind of ['mod-packages', 'mod-repair']) {
    const marker = 'reports/' + kind + '/pending.json'
    await write(home, marker, '{}')
    await assert.rejects(api.preview(request), /未完成/)
    assert.equal(await read(home, marker), '{}')
    await fs.unlink(path.join(home, marker))
  }
  const duplicate = path.join(home, selected, 'duplicate.bin')
  await fs.link(path.join(home, player), duplicate)
  await assert.rejects(api.preview(request), /链接/)
  await fs.unlink(duplicate)
  const outside = path.join(managerRoot, 'unrelated')
  await write(outside, 'keep.txt', 'not a game asset')
  await fs.symlink(outside, path.join(home, 'game', 'linked'), 'junction')
  await assert.rejects(api.preview(request), /链接|联接/)
  assert.equal(await read(outside, 'keep.txt'), 'not a game asset')
  assert.equal((await api.list()).records.length, 0)
})

test('修复来源只接受同版本同构建的快照，缺失或变动的基线不可用于补缺', async t => {
  const { api, capture, managerRoot, config, write } = await setup(t)
  const { record } = await capture()
  const sources = (overrides: Partial<FreezeConfig>) => api.sources({ managerRoot, config: { ...config, ...overrides } })
  const [match] = await sources({})
  assert.equal(match.root, payload(record))
  assert.match(match.label, /完整快照/)
  for (const change of [{ Version: '42.22.0' }, { BuildID: '25002' }, { BuildID: 'unknown' }, { BuildID: undefined }]) {
    assert.deepEqual(await sources(change), [])
  }
  await write(payload(record), 'manifests/mods.sha256.csv', 'changed')
  assert.deepEqual(await sources({}), [])
  await fs.unlink(path.join(payload(record), 'manifests', 'mods.sha256.csv'))
  assert.deepEqual(await sources({}), [])
})

test('副本禁用原生加载器，保留原始校验清单并重定向缓存参数', async t => {
  const { api, current, config, home, write, files } = await setup(t)
  await write(home, 'metadata/freeze.json', JSON.stringify({
    ...config, LaunchArguments: ['-debug', '-connect', 'example.invalid', '-cachedir=' + config.CachePath]
  }))
  await write(home, 'game/ZombieBuddy.jar', 'inert placeholder')
  await write(home, 'game/zbNative.dll', 'inert placeholder')
  await write(home, modAsset, 'modified after original baseline')
  const plan = await api.preview({ action: 'trial', ref: await current(), label: '' })
  assert.ok(plan.warnings.some(note => note.includes('components')))
  const result = await api.apply(plan.token)
  for (const binary of ['ZombieBuddy.jar', 'zbNative.dll']) {
    await absent(path.join(result.path, 'game', binary))
    assert.equal(await read(result.path, 'components/native/' + binary), 'inert placeholder')
    assert.equal(await read(home, 'game/' + binary), 'inert placeholder')
  }
  const settings: FreezeConfig = JSON.parse(await read(result.path, 'metadata/freeze.json'))
  assert.ok(settings.LaunchArguments?.includes('-debug'))
  assert.ok(settings.LaunchArguments?.includes('-cachedir=' + settings.CachePath))
  assert.ok(!settings.LaunchArguments?.includes('-connect'))
  assert.ok(!settings.LaunchArguments?.includes('example.invalid'))
  assert.equal(await read(result.path, modAsset), 'modified after original baseline')
  assert.equal(await read(result.path, 'manifests/mods.sha256.csv'), files['manifests/mods.sha256.csv'])
})

test('记录顺序和 Java 内存变化，恢复后按新版本身份独立保存设置', async t => {
  const { api, capture, write, base, home, config } = await setup(t)
  await capture('默认设置')
  const heap = { initialMb: 1024, maximumMb: 4096 }
  await installSnapshotHeap(base, config, heap)
  await write(home, modList, enabled(['Two', 'One']))
  const { record } = await capture('调整后')
  assert.ok(record.changes.some(note => note.includes('顺序')))
  assert.ok(record.changes.some(note => note.includes('内存')))
  const plan = await api.preview({ action: 'restore', id: record.id, label: '设置副本' })
  const { path: copied } = await api.apply(plan.token)
  const copyConfig: FreezeConfig = JSON.parse(await read(copied, 'metadata/freeze.json'))
  assert.deepEqual(await snapshotHeap(base, copyConfig), heap)
  assert.deepEqual(await snapshotHeap(base, config), heap)
  assert.equal((await fs.readdir(path.join(base, 'runtime-settings'))).length, 2)
  assert.equal(await read(copied, modList), enabled(['Two', 'One']))
})

test('使用实际环境快照定向修复单个文件，撤回后恢复损坏现场，源快照仍可独立恢复', async t => {
  const { api, base, capture, config, home, managerRoot, versions, write, files, checkCopy } = await setup(t)
  const { record } = await capture('损坏前')
  await write(home, modAsset, 'corrupt file')
  const repairs = createModRepair({
    base, versions: async () => versions, snapshots: api.sources, target: async () => ({ managerRoot, config }),
    check: async () => {}, checkThin: async () => {}, after: async () => undefined
  })
  const options = { contextPath: path.join(home, modList), modId: 'One' }
  const { issues, revision } = await repairs.scan(home, options)
  assert.equal(issues.length, 1)
  assert.match(issues[0].choices[0].label, /快照 损坏前/)
  assert.equal(issues[0].recommended, issues[0].choices[0].id)
  const plan = await repairs.preview(home, { revision, options, selected: [issues[0].id], choices: {} })
  assert.ok(plan.token)
  const { receipt } = await repairs.apply(home, plan.token, true)
  assert.equal(await read(home, modAsset), files[modAsset])
  assert.equal(await read(home, modList), files[modList])
  await repairs.undo(home, receipt.id)
  assert.equal(await read(home, modAsset), 'corrupt file')
  await checkCopy(payload(record))
  const preview = await api.preview({ action: 'restore', id: record.id, label: '' })
  const restored = await api.apply(preview.token)
  await checkCopy(restored.path)
})

test('薄版使用基础版的游戏基线，复制后无共享硬链接，且任务可见完整进度', async t => {
  const { api, config, versions, managerRoot, home, current, write, files, checkCopy } = await setup(t)
  const donor = path.join(managerRoot, 'frozen', 'full')
  const game = path.join(donor, 'game')
  await write(donor, 'manifests/game.sha256.csv', files['manifests/game.sha256.csv'])
  await fs.rename(config.GamePath, game)
  await fs.unlink(path.join(home, 'manifests/game.sha256.csv'))
  await fs.link(path.join(home, modAsset), path.join(donor, 'shared-mod'))
  versions.push({ ...versions[0], id: 'base', isActive: false, freezeRoot: donor, gamePath: game, cachePath: path.join(donor, 'cache') })
  versions[0].gamePath = game
  versions[0].storageMode = 'ThinReference'
  await write(home, 'metadata/freeze.json', JSON.stringify({
    ...config, GamePath: game, StorageMode: 'ThinReference', BaseFreezeRoot: donor, BaseGamePath: game
  }))
  const plan = await api.preview({ action: 'trial', label: '', ref: await current() })
  const progress: number[] = []
  const result = await api.apply(plan.token, p => progress.push(p.completedBytes))
  assert.equal(progress[0], 0)
  assert.ok(progress.at(-1)! > 0)
  assert.equal(result.world?.canContinue, true)
  await checkCopy(result.path)
  await write(result.path, modAsset, 'updated')
  assert.equal(await read(donor, 'shared-mod'), files[modAsset])
})

test('暂存完成后发现玩家数据变化，放弃发布且保留玩家的新进度', async t => {
  const { base, managerRoot, versions, current, write, home } = await setup(t)
  const api = createWorldSnapshots({
    base, managerRoot: async () => managerRoot, versions: async () => versions,
    check: async () => {
      if ((await fs.readdir(managerRoot)).some(name => name.startsWith('.world-staging-'))) {
        await write(home, player, 'progress during copy')
      }
    }
  })
  const plan = await api.preview({ action: 'trial', ref: await current(), label: '' })
  await assert.rejects(api.apply(plan.token), /变化/)
  assert.equal(await read(home, player), 'progress during copy')
  await absent(plan.targetPath)
  assert.ok(!(await fs.readdir(managerRoot)).some(name => name.startsWith('.world-staging-')))
})
