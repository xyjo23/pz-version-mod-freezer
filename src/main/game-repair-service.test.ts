import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import type { FreezeConfig, FreezeVersionSummary, LauncherSnapshot } from '../shared/types'
import { createGameRepair } from './game-repair-service'
import { assertPackagesSettled, sha } from './incremental-files'

const fixture = import(new URL('../../scripts/fixture-identity.mjs', import.meta.url).href) as Promise<{
  fixtureIdentity(): Promise<Buffer>
}>
const core = 'projectzomboid.jar'
const missing = ['media/maps/town/tiles.bin', 'jre64/bin/java.dll', 'media/readme.txt']
const excluded = ['Workshop/sample/ignored.lua', 'mods/local/mod.info', 'cache/Saves/world/data', 'options.ini', 'ZombieBuddy.jar', 'zbNative.dll']
const csv = (name: string, data: Buffer) => '"' + name + '","' + data.length + '","' + sha(data) + '"'

async function setup(t: TestContext) {
  const temp = await fs.realpath(os.tmpdir())
  const manager = await fs.mkdtemp(path.join(temp, 'pz-repair-'))
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(manager)), temp)
    assert.match(path.basename(manager), /^pz-repair-/)
    await fs.rm(manager, { recursive: true, force: true })
  })
  const jar = await (await fixture).fixtureIdentity()
  const versions: FreezeVersionSummary[] = []
  const data = (name: string) => name === core ? jar : name.endsWith('.txt') ? Buffer.alloc(0) : Buffer.from(name)
  const row = (id: string, active: boolean) => {
    const root = path.join(manager, 'frozen', id)
    const config: FreezeConfig = {
      Version: '42.21.0', BuildID: '25485521', GameJarSHA256: sha(jar), StorageMode: 'FullCopy',
      ManagerRoot: manager, FreezeRoot: root, GamePath: path.join(root, 'game'), CachePath: path.join(root, 'cache'),
      ManifestPath: path.join(root, 'manifests'), BackupPath: path.join(root, 'backups'), ReportPath: path.join(root, 'reports')
    }
    versions.push({ id, isActive: active, isHealthy: true, name: id, version: config.Version!, buildId: config.BuildID,
      managerRoot: manager, freezeRoot: root, gamePath: config.GamePath, storageMode: 'FullCopy', origin: 'Managed' })
    return config
  }
  const a = row('target', true)
  const b = row('donor', false)
  const baseline = (config: FreezeConfig) => path.join(config.ManifestPath!, 'game.sha256.csv')
  const file = (name: string, config = a) => path.join(config.GamePath, name)
  const setupFile = async (dest: string, content: Buffer | string) => {
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.writeFile(dest, content)
  }
  for (const config of [a, b]) {
    const lines = ['"RelativePath","Length","SHA256"']
    for (const name of [core, 'ProjectZomboid64.exe', ...missing, ...excluded]) {
      const bytes = data(name)
      lines.push(csv(name.replaceAll('/', '\\'), bytes))
      if (config === b || [core, 'ProjectZomboid64.exe'].includes(name)) await setupFile(file(name, config), bytes)
    }
    await setupFile(path.join(config.CachePath, 'Saves', 'World', 'players.db'), 'untouched')
    await setupFile(path.join(config.FreezeRoot, 'metadata', 'freeze.json'), JSON.stringify(config))
    await setupFile(baseline(config), '\uFEFF' + lines.join('\r\n'))
  }
  const snapshot: LauncherSnapshot = {
    managerRoot: manager, activeSource: 'Frozen', isHealthy: true, isConfigured: true, config: a, enginePath: null, lastBackup: null, issue: null
  }
  const steam = { detected: true, version: b.Version!, buildId: b.BuildID!, gamePath: b.GamePath }
  const options = {
    snapshot: async () => snapshot, versions: async () => versions, check: async () => {},
    steam: async () => steam
  }
  const api = createGameRepair(options)
  const target = a.FreezeRoot
  const preview = (source = 'donor') => api.preview(target, source)
  const apply = async (source = 'donor') => api.apply(target, (await preview(source)).token!, true)
  const marker = path.join(a.ReportPath, 'game-repair', 'pending.json')
  return { a, b, api, apply, baseline, data, file, manager, marker, options, preview, snapshot, steam, target, versions }
}

test('only restore missing game files with a matching identity and preserve baseline, existing assets, user and donor bytes', async t => {
  const { a, b, api, baseline, data, file, marker, preview, target } = await setup(t)
  const before = await fs.readFile(baseline(a))
  const customized = file('ProjectZomboid64.exe')
  await fs.writeFile(customized, 'local version')
  const first = await preview()
  assert.equal(first.mode, 'increment', first.reason)
  assert.equal(first.warnings.length, 1)
  assert.equal(first.files, missing.length)
  assert.equal(first.skipped, excluded.length)
  assert.ok(!existsSync(a.ReportPath))
  assert.ok(missing.every(name => !existsSync(file(name))))
  const result = await api.apply(target, first.token!, true)
  assert.ok(existsSync(result.report))
  assert.equal(result.files, 3)
  for (const name of missing) {
    assert.deepEqual(await fs.readFile(file(name)), data(name))
    assert.deepEqual(await fs.readFile(file(name, b)), data(name))
    assert.equal((await fs.stat(file(name))).nlink, 1)
  }
  assert.equal(await fs.readFile(customized, 'utf8'), 'local version')
  assert.equal(await fs.readFile(path.join(a.CachePath, 'Saves', 'World', 'players.db'), 'utf8'), 'untouched')
  assert.ok(excluded.every(name => !existsSync(file(name))))
  assert.deepEqual(await fs.readFile(baseline(a)), before)
  assert.ok(!existsSync(marker))
  assert.equal((await preview()).mode, 'complete')
  await assert.rejects(api.apply(target, first.token!, true), /预览/)
})

test('Steam is read-only and can supply a missing game core when baseline and executable metadata agree', async t => {
  const { preview, file, steam, b, apply } = await setup(t)
  await fs.unlink(file(core))
  steam.buildId = '1'
  assert.equal((await preview('Steam')).mode, 'full')
  steam.buildId = b.BuildID!
  steam.version = '42.22.0'
  assert.equal((await preview('Steam')).mode, 'full')
  steam.version = b.Version!
  const result = await apply('Steam')
  assert.equal(result.files, 4)
  assert.deepEqual(await fs.readFile(file(core)), await fs.readFile(file(core, b)))
})

test('new migration is suggested for Steam or shared game targets and ambiguous active targets are refused', async t => {
  const { api, snapshot, a, versions, preview } = await setup(t)
  snapshot.activeSource = 'Steam'
  assert.equal((await api.preview('Steam', 'Steam')).mode, 'full')
  assert.equal((await preview()).mode, 'blocked')
  snapshot.activeSource = 'Frozen'
  a.StorageMode = 'ThinReference'
  assert.equal((await preview()).mode, 'full')
  a.StorageMode = 'Deduplicated'
  assert.equal((await preview()).mode, 'full')
  a.StorageMode = 'FullCopy'
  versions[0].origin = 'External'
  assert.equal((await preview()).mode, 'blocked')
  versions[0].origin = 'Managed'
  versions[1].origin = 'External'
  assert.equal((await preview()).mode, 'full')
  snapshot.config = null
  assert.equal((await api.preview('', 'Steam')).mode, 'full')
  assert.equal((await preview()).mode, 'blocked')
})

test('stale or unconfirmed preview tokens cannot modify a different build or overwrite an occupied file', async t => {
  const { api, preview, target, file, b, marker } = await setup(t)
  await assert.rejects(api.apply(target, (await preview()).token!, false), /确认/)
  await assert.rejects(api.apply(b.FreezeRoot, (await preview()).token!, true), /预览/)
  const previous = await preview()
  await fs.mkdir(path.dirname(file(missing[0])), { recursive: true })
  await fs.writeFile(file(missing[0]), 'appeared')
  await assert.rejects(api.apply(target, previous.token!, true), /变化/)
  assert.equal(await fs.readFile(file(missing[0]), 'utf8'), 'appeared')
  const changed = await preview()
  await fs.writeFile(file(missing[1], b), Buffer.alloc(missing[1].length, 'x'))
  await assert.rejects(api.apply(target, changed.token!, true), /变化/)
  assert.equal((await preview()).mode, 'full')
  assert.ok(!existsSync(marker))
})

test('corrupt core, parent path redirection, invalid and duplicate manifest paths are blocked', async t => {
  const { a, b, baseline, preview, file, data } = await setup(t)
  await fs.writeFile(file(core), 'different')
  assert.equal((await preview()).mode, 'blocked')
  await fs.writeFile(file(core), data(core))
  await fs.symlink(file('media', b), file('media'), 'junction')
  assert.equal((await preview()).mode, 'blocked')
  await fs.unlink(file('media'))
  const original = await fs.readFile(baseline(a), 'utf8')
  for (const name of ['../other', 'X:/other', 'media/maps/town/TILES.bin', 'media/test:ads']) {
    await fs.writeFile(baseline(a), original + '\r\n' + csv(name, Buffer.from('invalid')))
    assert.equal((await preview()).mode, 'blocked')
  }
})

test('game running or late occupation cannot be bypassed and pre-commit errors undo only newly added files', async t => {
  const { options, marker, apply, preview, file } = await setup(t)
  options.check = async () => { throw new Error('game active') }
  await assert.rejects(apply(), /game active/)
  options.check = async () => { if (existsSync(marker)) throw new Error('post-link fault') }
  await assert.rejects(apply(), /post-link fault/)
  assert.ok(!existsSync(marker))
  assert.ok(missing.every(name => !existsSync(file(name))))
  assert.ok(!existsSync(file('media')) && !existsSync(file('jre64')))
  assert.equal((await preview()).mode, 'increment')
  let count = 0
  options.check = async () => {
    if (++count !== 2) return
    await fs.mkdir(path.dirname(file(missing[1])), { recursive: true })
    await fs.writeFile(file(missing[1]), 'late occupant', { flag: 'wx' })
  }
  await assert.rejects(apply())
  assert.equal(await fs.readFile(file(missing[1]), 'utf8'), 'late occupant')
  assert.ok(!existsSync(file(missing[0])))
  assert.ok(!existsSync(marker))
})

test('incomplete rollback gates other operations and recovery rechecks ownership without a donor', async t => {
  const { options, marker, manager, target, apply, preview, file, steam } = await setup(t)
  const alias = path.join(manager, 'extra-link')
  options.check = async () => {
    if (existsSync(marker)) {
      await fs.link(file(missing[1]), alias)
      throw new Error('unexpected link')
    }
  }
  await assert.rejects(apply(), /回退/)
  await assert.rejects(assertPackagesSettled(target), /游戏文件补缺/)
  assert.equal((await preview()).mode, 'blocked')
  await fs.unlink(alias)
  options.check = async () => {}
  steam.detected = false
  const next = await preview('Steam')
  assert.equal(next.mode, 'recover', next.reason)
  await apply('Steam')
  await assertPackagesSettled(target)
  assert.equal((await preview()).mode, 'complete')
  for (const name of missing) assert.equal((await fs.stat(file(name))).nlink, 1)
})
