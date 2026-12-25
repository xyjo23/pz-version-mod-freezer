import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { promises as fs, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import { sha } from './incremental-files'
import { createPersonalBackup } from './personal-backup'
import { BLOCK, checkIndex, readIndex, type BackupIndex } from './personal-backup-format'
import { installSnapshotHeap, snapshotHeap } from './runtime-settings'
import { createWorldLibrary } from './world-library'
import { createWorldSnapshots } from './world-snapshots'

const save = 'cache/Saves/Sandbox/小镇'
const player = save + '/players.db'
const modFile = 'cache/mods/Two/42/media/text.txt'
const read = (dir: string, file: string) => fs.readFile(path.join(dir, file))
const missing = (file: string) => assert.rejects(fs.lstat(file), { code: 'ENOENT' })
const heap = { initialMb: 1024, maximumMb: 4096 }
async function examine(file: string) {
  const handle = await fs.open(file, 'r')
  try { return await readIndex(handle) } finally { await handle.close() }
}
async function setup(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-personal-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.match(path.basename(root), /^pz-personal-/)
    await fs.rm(root, { recursive: true, force: true })
  })
  const manager = path.join(root, '原库'), target = path.join(root, 'restore')
  const home = path.join(manager, 'frozen', 'original')
  const base = path.join(manager, 'profile')
  const file = path.join(root, '个人环境.pzbackup')
  const c: FreezeConfig = {
    ManagerRoot: manager, FreezeRoot: home, Version: '42.23.0', BuildID: '27379912', StorageMode: 'FullCopy',
    Revision: 'bda9fe80f6', GameJarSHA256: sha('jar'), LaunchArguments: ['-debug', '-cachedir=' + home, '-javaagent:foreign.jar'],
    GamePath: path.join(home, 'game'), CachePath: path.join(home, 'cache'), ManifestPath: path.join(home, 'manifests'),
    ReportPath: path.join(home, 'reports'), BackupPath: path.join(home, 'backups')
  }
  const version: FreezeVersionSummary = {
    id: home, name: '原始版本', version: c.Version!, buildId: c.BuildID, isActive: true, isHealthy: true, origin: 'Managed',
    managerRoot: manager, storageMode: c.StorageMode, freezeRoot: home, gamePath: c.GamePath, cachePath: c.CachePath
  }
  const write = async (file: string, data: string | Buffer) => {
    const dest = path.join(home, file)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, data)
  }
  const files: Record<string, string> = {
    'metadata/freeze.json': JSON.stringify(c),
    'game/ProjectZomboid64.exe': 'inert', 'game/projectzomboid.jar': 'jar',
    'game/ZombieBuddy.jar': 'inert agent', 'game/zbNative.dll': 'inert DLL',
    'game/hs_err_pid381.log': 'private', 'game/java_pid381.hprof': 'private', 'game/ZombieBuddy.jar.new': 'pending',
    'cache/options.ini': 'fullscreen=false', 'cache/Lua/layout.ini': 'w=10',
    'cache/mods/One/42/mod.info': 'name=One\nid=One\n',
    'cache/mods/Two/42/mod.info': 'name=Two\nid=Two\n',
    [modFile]: 'original', [player]: 'player', [save + '/map_t.bin']: '',
    [save + '/mods.txt']: 'VERSION = 1,\nmods\n{\n    mod = \\Two,\n    mod = \\One,\n}\n',
    'cache/Saves/Sandbox/其他/players.db': 'excluded',
    'cache/Server/private.ini': 'excluded', 'cache/console.txt': 'excluded',
    'cache/mod_storage/other/trust.json': 'excluded',
    'manifests/game.sha256.csv': '"RelativePath","Length","SHA256"\r\n"projectzomboid.jar","3","' + sha('jar') + '"\r\n'
  }
  for (const [key, data] of Object.entries(files)) await write(key, data)
  await fs.mkdir(target)
  await installSnapshotHeap(base, c, heap)
  const opts = { base, managerRoot: async () => manager, versions: async () => [version], check: async () => {} }
  const lib = createWorldLibrary({ ...opts, idle: opts.check, activate: async () => { throw Error('unexpected activation') } })
  const row = (await lib.list()).worlds.find(w => w.name === '小镇')!
  const request = { action: 'export' as const, ref: { key: row.key, revision: row.revision } }
  const pick = async () => file
  const exporter = createPersonalBackup({ ...opts, snapshots: createWorldSnapshots(opts), pick })
  const dest = { ...opts, base: path.join(target, 'profile'), managerRoot: async () => target, versions: async () => [] }
  const importer = createPersonalBackup({ ...dest, snapshots: createWorldSnapshots(dest), pick })
  const plan = async () => (await exporter.preview(request))!
  const pack = async () => exporter.apply((await plan()).token, true)
  const restore = async () => (await importer.preview({ action: 'import' }))!
  return { root, home, target, opts, dest, file, write, request, plan, pack, restore, exporter, importer }
}

test('personal archive spans compressed and stored blocks, restores one world independently and retains the original baseline', async t => {
  const s = await setup(t)
  const bytes = randomBytes(BLOCK * 2 + 100)
  await s.write('game/large.bin', bytes)
  await s.write('game/zeros.bin', Buffer.alloc(BLOCK + 11))
  const result = await s.pack()
  const { index, size } = await examine(s.file)
  assert.equal(result.packageBytes, size)
  assert.ok(index.blocks.some(n => n < 0) && index.blocks.some(n => n > 0))
  assert.deepEqual(index.meta.modIds, ['Two', 'One'])
  assert.ok(!JSON.stringify(index).includes('原库'))
  const plan = await s.restore()
  assert.equal(plan.files, index.files.length)
  assert.equal(plan.bytes, index.bytes)
  assert.equal(plan.components.length, 1)
  const { path: dest, world } = await s.importer.apply(plan.token, true)
  assert.equal(dest, plan.targetPath)
  assert.equal(world?.copy, 'restore')
  assert.equal(world?.modCount, 2)
  const config = JSON.parse((await read(dest, 'metadata/freeze.json')).toString())
  assert.deepEqual(await snapshotHeap(s.dest.base, config), heap)
  assert.deepEqual(config.LaunchArguments, ['-debug', '-cachedir=' + path.join(dest, 'cache')])
  assert.equal(config.ManagerRoot, s.target)
  assert.equal(config.FreezeRoot, dest)
  assert.equal(config.GameJarSHA256, sha('jar'))
  assert.deepEqual(await read(dest, 'game/large.bin'), bytes)
  for (const file of [modFile, player, 'cache/Lua/layout.ini', save + '/map_t.bin', 'manifests/game.sha256.csv']) {
    assert.deepEqual(await read(dest, file), await read(s.home, file))
  }
  assert.match((await read(dest, 'manifests/mods.sha256.csv')).toString(), /Two/)
  for (const file of ['ZombieBuddy.jar', 'zbNative.dll']) {
    assert.deepEqual(await read(dest, 'components/native/' + file), await read(s.home, 'game/' + file))
    await missing(path.join(dest, 'game', file))
  }
  for (const name of ['cache/Server', 'cache/console.txt', 'cache/Saves/Sandbox/其他', 'cache/mod_storage/other']) await missing(path.join(dest, name))
  await missing(path.join(s.target, 'current-freeze.json'))
  for (const name of ['hs_err_pid381.log', 'java_pid381.hprof', 'ZombieBuddy.jar.new']) await missing(path.join(dest, 'game', name))
  // Re-exporting the restored, inactive version must retain the isolated pair.
  const opts = { ...s.dest, versions: async (): Promise<FreezeVersionSummary[]> => [{
    id: dest, name: config.DisplayName, version: config.Version, buildId: config.BuildID, origin: 'Managed',
    isActive: false, isHealthy: true, managerRoot: s.target, storageMode: 'FullCopy',
    freezeRoot: dest, gamePath: config.GamePath, cachePath: config.CachePath
  }] }
  const second = path.join(s.root, 'second.pzbackup')
  const copy = createPersonalBackup({ ...opts, snapshots: createWorldSnapshots(opts), pick: async () => second })
  const next = await copy.preview({ action: 'export', ref: { key: world!.key, revision: world!.revision } })
  assert.deepEqual(next!.components, plan.components)
  await copy.apply(next!.token, true)
  assert.deepEqual((await examine(second)).index.files.filter(([name]) => name.startsWith('components/')),
    index.files.filter(([name]) => name.startsWith('components/')))
  await fs.writeFile(path.join(dest, player), 'changed copy')
  assert.equal((await read(s.home, player)).toString(), 'player')
  await assert.rejects(s.importer.apply(plan.token, true), /失效/)
})

test('restore from an offline source into a fresh library and profile, across volumes when available', async t => {
  const s = await setup(t)
  const archive = await s.pack()
  const qa = path.resolve(import.meta.dirname, '../../.qa')
  const external = path.parse(qa).root !== path.parse(s.root).root && /^[\x20-\x7e]+$/.test(qa)
  const parent = external ? qa : s.root
  if (external) await fs.mkdir(parent, { recursive: true })
  assert.equal(path.relative(parent, await fs.realpath(parent)), '')
  const manager = await fs.mkdtemp(path.join(parent, 'pz-moving-'))
  // The setup fixture already owns the same-volume fallback.
  if (external) t.after(async () => {
    assert.equal(path.dirname(path.resolve(manager)), parent)
    assert.match(path.basename(manager), /^pz-moving-[\w-]+$/)
    assert.equal(path.relative(manager, await fs.realpath(manager)), '')
    await fs.rm(manager, { recursive: true, force: true })
  })
  t.diagnostic('Archive and destination on distinct volumes: ' + ((await fs.stat(archive.path)).dev !== (await fs.stat(manager)).dev))
  await fs.rename(path.dirname(s.opts.base), path.join(s.root, 'offline'))
  await missing(s.home)
  const opts = { ...s.dest, base: path.join(manager, 'fresh-user'), managerRoot: async () => manager }
  const api = createPersonalBackup({ ...opts, snapshots: createWorldSnapshots(opts), pick: async () => archive.path })
  const preview = await api.preview({ action: 'import' })
  const result = await api.apply(preview!.token, true)
  const config = JSON.parse((await read(result.path, 'metadata/freeze.json')).toString())
  assert.equal(path.dirname(result.path), path.join(manager, 'frozen'))
  assert.equal(config.ManagerRoot, manager)
  assert.equal(config.GamePath, path.join(result.path, 'game'))
  assert.equal(config.CachePath, path.join(result.path, 'cache'))
  assert.deepEqual(config.LaunchArguments, ['-debug', '-cachedir=' + config.CachePath])
  assert.deepEqual(await snapshotHeap(opts.base, config), heap)
  assert.equal((await read(result.path, player)).toString(), 'player')
  assert.equal((await read(result.path, modFile)).toString(), 'original')
  assert.equal(result.world?.modCount, 2)
  await missing(s.home)
})

test('deep check spans block boundaries and can inspect a valid backup even with no space for a restored version', async t => {
  const s = await setup(t)
  await s.write('game/large.bin', randomBytes(BLOCK + 137))
  await s.pack()
  const { index } = await examine(s.file)
  const disk = t.mock.method(fs, 'statfs', async () => ({ bavail: 0, bsize: 4096 }))
  let progress = 0
  const report = await s.importer.verify(event => { progress = event.completedBytes })
  assert.equal(progress, index.bytes)
  assert.equal(report?.files, index.files.length)
  assert.match(report?.blocked ?? '', /空间不足/)
  assert.equal(report?.plan, undefined)
  assert.deepEqual(await fs.readdir(s.target), [])
  disk.mock.restore()
  const result = await s.importer.verify()
  assert.deepEqual(result?.warnings, [])
  assert.ok(result?.plan)
  await missing(result.plan.targetPath)
  await assert.rejects(s.importer.apply(result.plan.token, false), /确认/)
  await assert.rejects(s.importer.apply(result.plan.token, true), /失效/)
})

test('硬链接发布后清理前中断，两条路径都拒绝读取且不清理，独立副本重新验证后可恢复', async t => {
  const s = await setup(t)
  await s.pack()
  const partial = path.join(s.root, '.pzb-' + randomUUID() + '.partial')
  const fresh = path.join(s.root, '独立副本.pzbackup')
  await fs.link(s.file, partial)
  const before = await fs.readFile(s.file)
  let selected = partial
  const api = createPersonalBackup({ ...s.dest, snapshots: createWorldSnapshots(s.dest), pick: async () => selected })
  await assert.rejects(api.verify(), /两个硬链接.*保留原件.*完整检查/)
  selected = s.file
  await assert.rejects(api.verify(), /两个硬链接/)
  await assert.rejects(api.preview({ action: 'import' }), /两个硬链接/)
  assert.deepEqual(await fs.readdir(s.target), [])
  await fs.copyFile(partial, fresh)
  selected = fresh
  const report = await api.verify()
  assert.ok(report?.plan)
  const result = await api.apply(report.plan.token, true)
  assert.equal((await read(result.path, player)).toString(), 'player')
  for (const original of [partial, s.file]) {
    assert.equal((await fs.lstat(original)).nlink, 2)
    assert.deepEqual(await fs.readFile(original), before)
  }
})

test('interrupted exports require a complete independently verified partial before explicit recovery into a new version', async t => {
  const s = await setup(t)
  await s.pack()
  const partial = path.join(s.root, '.pzb-' + randomUUID() + '.partial')
  const data = await fs.readFile(s.file)
  const api = createPersonalBackup({ ...s.dest, snapshots: createWorldSnapshots(s.dest), pick: async () => partial })
  await fs.writeFile(partial, data.subarray(0, -39))
  await assert.rejects(api.verify())
  await assert.rejects(api.preview({ action: 'import' }), /pzbackup/)
  assert.deepEqual(await fs.readdir(s.target), [])
  await fs.writeFile(partial, data)
  const report = await api.verify()
  assert.match(report!.warnings.join(''), /中断/)
  const result = await api.apply(report!.plan!.token, true)
  assert.equal((await read(result.path, player)).toString(), 'player')
  assert.deepEqual(await fs.readFile(partial), data)
  assert.deepEqual(await read(s.home, player), await read(result.path, player))
})

test('damaged payload, mismatched individual file hash or world metadata cannot earn a restore ticket', async t => {
  const s = await setup(t)
  await s.pack()
  const data = await fs.readFile(s.file)
  const { index } = await examine(s.file)
  const corrupt = Buffer.from(data)
  corrupt[10] ^= 0xff
  await fs.writeFile(s.file, corrupt)
  await assert.rejects(s.importer.verify())
  const footer = data.subarray(-45)
  const body = data.subarray(0, data.length - footer.length - footer.readUInt32LE(32))
  const altered = async (copy: BackupIndex) => {
    const bytes = Buffer.from(JSON.stringify(copy))
    const end = Buffer.from(footer)
    end.write(sha(bytes), 'hex')
    end.writeUInt32LE(bytes.length, 32)
    await fs.writeFile(s.file, Buffer.concat([body, bytes, end]))
  }
  const wrong = structuredClone(index)
  wrong.files.find(([name]) => name === player)![2] = sha('wrong digest')
  await altered(wrong)
  await assert.rejects(s.importer.verify(), /players.db/)
  index.meta.modIds.reverse()
  await altered(index)
  await assert.rejects(s.importer.verify(), /MOD 清单/)
  assert.deepEqual(await fs.readdir(s.target), [])
})

test('a package replaced during audit or changed after verification cannot publish a recovery', async t => {
  const s = await setup(t)
  await s.pack()
  const bytes = await fs.readFile(s.file)
  let replaced = false
  await assert.rejects(s.importer.verify(() => {
    if (replaced) return
    replaced = true
    renameSync(s.file, s.file + '.old')
    writeFileSync(s.file, bytes)
  }), /变化/)
  const checked = await s.importer.verify()
  await fs.truncate(s.file, 15)
  await assert.rejects(s.importer.apply(checked!.plan!.token, true))
  assert.deepEqual(await fs.readdir(s.target), [])
})

test('write failure during personal recovery preserves the archive and never publishes a partial world', async t => {
  const s = await setup(t)
  await s.pack()
  const archive = await fs.readFile(s.file)
  const report = await s.importer.verify()
  const write = fs.writeFile
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (String(args[0]).includes('.personal-staging-') && String(args[0]).endsWith('players.db')) {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return write(...args)
  })
  await assert.rejects(s.importer.apply(report!.plan!.token, true), { code: 'ENOSPC' })
  assert.deepEqual(await fs.readdir(s.target), [])
  assert.deepEqual(await fs.readFile(s.file), archive)
  assert.equal((await read(s.home, player)).toString(), 'player')
})

test('removable volume fallback publishes a verifiable personal package and preserves unexpected replacement files', async t => {
  const s = await setup(t)
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }) })
  const lstat = fs.lstat
  let swapped = false
  const replace = t.mock.method(fs, 'lstat', async (file: string, options: { bigint: true }) => {
    if (file === s.file && !swapped && (await lstat(file).catch(() => null))?.isFile()) {
      swapped = true
      await fs.rename(file, file + '.moved')
      await fs.writeFile(file, 'other files', { flag: 'wx' })
    }
    return lstat(file, options)
  })
  await assert.rejects(s.pack(), /变化/)
  assert.equal(await fs.readFile(s.file, 'utf8'), 'other files')
  replace.mock.restore()
  await fs.rename(s.file, s.file + '.foreign')
  await s.pack()
  assert.ok((await s.importer.verify())?.plan)
})

test('export requires confirmation, a fresh preview and a new external destination', async t => {
  const s = await setup(t)
  for (const choice of [path.join(s.home, 'reserved.pzbackup'), path.join(s.root, 'wrong.zip'), 'relative.pzbackup']) {
    const api = createPersonalBackup({ ...s.opts, snapshots: createWorldSnapshots(s.opts), pick: async () => choice })
    await assert.rejects(api.preview(s.request))
  }
  const cancel = createPersonalBackup({ ...s.opts, snapshots: createWorldSnapshots(s.opts), pick: async () => null })
  assert.equal(await cancel.preview(s.request), null)
  const first = await s.plan()
  await assert.rejects(s.exporter.apply(first.token, false), /确认/)
  await assert.rejects(s.exporter.apply(first.token, true), /失效/)
  const drift = await s.plan()
  await s.write(modFile, 'revision 2')
  await assert.rejects(s.exporter.apply(drift.token, true), /变化/)
  const collision = await s.plan()
  await fs.writeFile(s.file, 'keep')
  await assert.rejects(s.exporter.apply(collision.token, true), /不能覆盖/)
  assert.equal((await fs.readFile(s.file)).toString(), 'keep')
})

test('export aborts if the source changes while writing and removes its own partial file', async t => {
  const s = await setup(t)
  const plan = await s.plan()
  await assert.rejects(s.exporter.apply(plan.token, true, e => {
    if (e.phase.includes('复核备份包')) writeFileSync(path.join(s.home, modFile), 'new content')
  }), /变化/)
  await missing(s.file)
  assert.ok(!(await fs.readdir(s.root)).some(n => n.endsWith('.partial')))
})

test('protects other libraries, unsupported game cache paths and external agent settings', async t => {
  const s = await setup(t)
  const opts = { ...s.dest, versions: s.opts.versions }
  const other = createPersonalBackup({ ...opts, snapshots: createWorldSnapshots(opts),
    pick: async () => path.join(s.home, save, 'private.pzbackup') })
  await assert.rejects(other.preview({ action: 'import' }), /目录以外/)
  const invalid = createPersonalBackup({ ...opts, managerRoot: s.opts.managerRoot, snapshots: createWorldSnapshots(opts),
    pick: async () => s.file })
  await assert.rejects(invalid.preview({ action: 'import' }), /ASCII/)
  await s.write('game/ProjectZomboid64.json', String.raw`{"vmArgs":["\u002djavaagent:external.jar"]}`)
  await assert.rejects(s.plan(), /Agent/)
})

test('damaged index, damaged data, swapped input and existing target never publish a partial version', async t => {
  const s = await setup(t)
  await s.pack()
  const stale = await s.restore()
  const original = await fs.readFile(s.file)
  const bad = Buffer.from(original)
  bad[10] ^= 0x80
  await fs.writeFile(s.file, Buffer.concat([bad, Buffer.alloc(1)]))
  await assert.rejects(s.importer.apply(stale.token, true))
  await fs.writeFile(s.file, bad)
  const corrupt = await s.restore()
  await assert.rejects(s.importer.apply(corrupt.token, true))
  assert.deepEqual(await fs.readdir(s.target), [])
  const index = Buffer.from(original)
  index[index.length - 50] ^= 1
  await fs.writeFile(s.file, index)
  await assert.rejects(s.restore(), /校验失败/)
  await fs.writeFile(s.file, original)
  const existing = await s.restore()
  await fs.mkdir(existing.targetPath, { recursive: true })
  await fs.writeFile(path.join(existing.targetPath, 'keep'), 'keep')
  await assert.rejects(s.importer.apply(existing.token, true), /不能覆盖/)
  assert.equal((await read(existing.targetPath, 'keep')).toString(), 'keep')
})

test('index validation limits paths, data sizes, launch arguments and restored scope', async t => {
  const s = await setup(t)
  await s.pack()
  const { index } = await examine(s.file)
  const stored = index.blocks.reduce((sum, n) => sum + Math.abs(n), 0)
  function rejects(change: (copy: BackupIndex) => void) {
    const copy = structuredClone(index)
    change(copy)
    assert.throws(() => checkIndex(copy, stored))
  }
  for (const name of ['game/../x', 'game/C:x', 'game/A\\B', 'game/NUL.txt', 'game/zbNative.dll', 'game/PROJECTZOMBOID.JAR',
    'components/native/trust.json', 'cache/Saves/Sandbox/邻居', 'cache/console.txt', 'cache/options.ini:stream', '/absolute']) {
    rejects(copy => { copy.files.push([name, 0, sha('')]) })
  }
  rejects(copy => { copy.meta.launch.push('-javaagent:test.jar') })
  rejects(copy => { copy.meta.modIds.push('One') })
  rejects(copy => { copy.meta.mode = 'Multiplayer' })
  rejects(copy => { copy.blocks[0] = 0 })
  rejects(copy => { copy.files[0][1] = Number.MAX_SAFE_INTEGER })
  rejects(copy => { copy.files[0][2] = '0' })
})
