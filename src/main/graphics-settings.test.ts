import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { conservativeGraphicsPreset, createGraphicsPreview, graphicsChanges, graphicsPreset, type GraphicsAction } from '../shared/graphics-settings'
import type { FreezeConfig } from '../shared/types'
import { createGraphicsSettings } from './graphics-settings'
import { launcherRendering } from './launcher-rendering'

test('启动器软件渲染需重启生效，可撤销，配置异常不会导致启动失败', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-render-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  let count = 0
  const create = (ready = false) => launcherRendering(base, () => { count++ }, ready)
  const initial = create()
  assert.deepEqual(initial.inspect(), { active: false, next: false })
  await assert.rejects(initial.set('true' as unknown as boolean))
  assert.deepEqual(await initial.set(true), { active: false, next: true })
  assert.equal(initial.minimizeAfterLaunch(true, true), false)
  assert.deepEqual(create(true).inspect(), { active: false, next: true })
  const restarted = create()
  assert.equal(restarted.minimizeAfterLaunch(true, false), false)
  assert.equal(restarted.minimizeAfterLaunch(false, true), false)
  assert.equal(restarted.minimizeAfterLaunch(true, true), true)
  assert.deepEqual(restarted.inspect(), { active: true, next: true })
  assert.deepEqual(await restarted.set(false), { active: true, next: false })
  assert.deepEqual(create().inspect(), { active: false, next: false })
  const file = path.join(base, 'launcher-rendering.json')
  await fs.writeFile(file, 'broken')
  const invalid = create()
  assert.throws(() => invalid.inspect())
  await assert.rejects(invalid.set(true))
  assert.equal(await fs.readFile(file, 'utf8'), 'broken')
  assert.equal(count, 1)
})

const original = '\uFEFFtextureCompression=false\r\nwidth=1920\nsimpleWeaponTextures = false \r\n备注=保留\nmodelTextureMipmaps=true'
const optimized = '\uFEFFtextureCompression=true\r\nwidth=1920\nsimpleWeaponTextures = true \r\n备注=保留\nmodelTextureMipmaps=false'

async function fixture(t: TestContext) {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-graphics-'))
  t.after(() => fs.rm(managerRoot, { recursive: true, force: true }))
  const base = path.join(managerRoot, 'user')
  const target = path.join(managerRoot, 'frozen', 'fixture')
  const cache = path.join(target, 'cache')
  const config: FreezeConfig = {
    ManagerRoot: managerRoot, FreezeRoot: target, StorageMode: 'FullCopy', Version: '42.23.0', BuildID: '1',
    CachePath: cache, GamePath: path.join(target, 'game'), ManifestPath: path.join(target, 'manifests'),
    ReportPath: path.join(target, 'reports'), BackupPath: path.join(target, 'backups')
  }
  await fs.mkdir(config.GamePath, { recursive: true })
  await fs.mkdir(cache)
  const file = path.join(cache, 'options.ini')
  const read = () => fs.readFile(file, 'utf8')
  await fs.writeFile(file, original)
  const state = { managerRoot, config, activeSource: 'Frozen' as 'Frozen' | 'Steam', isHealthy: true }
  const create = (processes: (name: string) => Promise<number[]> = async () => []) =>
    createGraphicsSettings({ base, snapshot: async () => state, processes })
  const api = create()
  const inspect = () => api.inspect(target)
  const apply = async (action: GraphicsAction) => api.apply(target, (await inspect()).revision, action)
  return { target, cache, file, read, state, config, base, create, api, inspect, apply }
}

test('B42 only the reviewed switches change, restore preserves later changes and exact file layout', async t => {
  const f = await fixture(t)
  const review = await f.inspect()
  assert.equal(graphicsChanges(review, 'optimize').length, 3)
  assert.equal(await f.read(), original)
  const applied = await f.apply('optimize')
  assert.deepEqual(applied.current, graphicsPreset)
  assert.equal(await f.read(), optimized)
  assert.deepEqual(await f.apply('optimize'), applied)
  assert.deepEqual(await f.create().inspect(f.target), applied)
  await fs.writeFile(f.file, optimized.replace('1920', '1280'))
  await assert.rejects(f.api.apply(f.target, applied.revision, 'restore'), /变化/)
  const restored = await f.apply('restore')
  assert.deepEqual(restored.current, review.current)
  assert.equal(await f.read(), original.replace('1920', '1280'))
  assert.deepEqual(graphicsChanges(restored, 'restore'), [])
})

test('deduplicated version omits absent switches and backs up only changed ones', async t => {
  const f = await fixture(t)
  f.config.StorageMode = 'Deduplicated'
  await fs.writeFile(f.file, 'textureCompression=false\nsimpleWeaponTextures=true\naccount=private')
  const result = await f.apply('optimize')
  assert.deepEqual(result.backup?.values, { textureCompression: false })
  assert.equal(await f.read(), 'textureCompression=true\nsimpleWeaponTextures=true\naccount=private')
  const directory = path.join(f.base, 'graphics-settings')
  const backup = path.join(directory, (await fs.readdir(directory))[0])
  assert.ok(!(await fs.readFile(backup, 'utf8')).includes('private'))
  await fs.writeFile(f.file, 'simpleWeaponTextures=false')
  await assert.rejects(f.apply('restore'), /缺少/)
  await fs.writeFile(backup, '{}')
  await assert.rejects(f.inspect(), /损坏/)
  assert.equal(await f.read(), 'simpleWeaponTextures=false')
})

test('Steam, B41, thin versions, stray caches, missing or ambiguous files and bogus actions fail closed', async t => {
  const f = await fixture(t)
  await assert.rejects(f.api.apply(f.target, (await f.inspect()).revision, 'save' as GraphicsAction), /不支持/)
  f.state.activeSource = 'Steam'
  await assert.rejects(f.inspect())
  f.state.activeSource = 'Frozen'
  f.config.StorageMode = 'ThinReference'
  await assert.rejects(f.inspect())
  f.config.StorageMode = 'FullCopy'
  f.config.Version = '41.78.16'
  await assert.rejects(f.inspect())
  f.config.Version = '42.23.0'
  f.config.CachePath = f.target
  await assert.rejects(f.inspect())
  f.config.CachePath = f.cache
  await fs.unlink(f.file)
  await assert.rejects(f.inspect(), /options.ini/)
  for (const data of [Buffer.from([0xff, 0xfe]), 'textureCompression=0', 'width=1024', original + '\ntextureCompression=true']) {
    await fs.writeFile(f.file, data)
    await assert.rejects(f.inspect())
    assert.deepEqual(await fs.readFile(f.file), Buffer.from(data))
  }
})

test('same-name replacements and linked targets cannot inherit a reviewed change or the previous cache backup', async t => {
  const f = await fixture(t)
  const status = await f.inspect()
  await fs.rename(f.file, f.file + '.old')
  await fs.writeFile(f.file, original)
  await assert.rejects(f.api.apply(f.target, status.revision, 'optimize'), /变化/)
  await fs.link(f.file, f.file + '.link')
  await assert.rejects(f.inspect(), /链接/)
  await fs.unlink(f.file + '.link')
  const applied = await f.apply('optimize')
  await fs.rename(f.cache, f.cache + '.old')
  await fs.mkdir(f.cache)
  await fs.writeFile(f.file, optimized)
  assert.equal((await f.inspect()).backup, null)
  await assert.rejects(f.api.apply(f.target, applied.revision, 'restore'), /变化/)
  await fs.rename(f.cache, f.cache + '.new')
  await fs.symlink(f.cache + '.old', f.cache, 'junction')
  await assert.rejects(f.inspect(), /联接/)
  assert.equal(await f.read(), optimized)
})

test('process and fresh file checks prevent writes when the game starts or preferences change during commit', async t => {
  const f = await fixture(t)
  const revision = (await f.inspect()).revision
  await assert.rejects(f.create(async () => [50]).apply(f.target, revision, 'optimize'), /游戏正在运行/)
  let count = 0
  const changing = f.create(async name => {
    if (name === 'ProjectZomboid64.exe' && ++count === 2) await fs.writeFile(f.file, original + '\nzoom=true')
    return []
  })
  await assert.rejects(changing.apply(f.target, revision, 'optimize'), /变化/)
  assert.equal(await f.read(), original + '\nzoom=true')
  assert.equal((await f.inspect()).backup, null)
})

test('failed commit keeps a prior backup and leaves externally changed backups alone', async t => {
  const f = await fixture(t)
  const first = await f.apply('optimize')
  await f.apply('restore')
  const revision = (await f.inspect()).revision
  let checks = 0
  const started = f.create(async name => name === 'ProjectZomboid64.exe' && ++checks === 2 ? [123] : [])
  await assert.rejects(started.apply(f.target, revision, 'optimize'), /游戏正在运行/)
  assert.deepEqual((await f.inspect()).backup, first.backup)
  const directory = path.join(f.base, 'graphics-settings')
  const backup = path.join(directory, (await fs.readdir(directory))[0])
  checks = 0
  const changed = f.create(async name => {
    if (name === 'ProjectZomboid64.exe' && ++checks === 2) await fs.writeFile(backup, 'changed')
    return []
  })
  await assert.rejects(changed.apply(f.target, (await f.inspect()).revision, 'optimize'), /损坏/)
  assert.equal(await fs.readFile(backup, 'utf8'), 'changed')
  assert.equal(await f.read(), original)
})

test('two concurrent writers cannot commit one preview twice', async t => {
  const f = await fixture(t)
  const revision = (await f.inspect()).revision
  const first = f.api.apply(f.target, revision, 'optimize')
  await assert.rejects(f.create().apply(f.target, revision, 'optimize'), /正在修改/)
  assert.deepEqual((await first).current, graphicsPreset)
})

test('browser demo keeps changes local to each version and validates revision', async () => {
  const api = createGraphicsPreview()
  const before = await api.inspect('A')
  const next = await api.apply('A', before.revision, 'optimize')
  await assert.rejects(api.apply('A', before.revision, 'restore'))
  assert.deepEqual(await api.inspect('B'), before)
  assert.deepEqual((await api.apply('A', next.revision, 'restore')).current, before.current)
  assert.deepEqual((await api.apply('B', before.revision, 'conservative')).current, conservativeGraphicsPreset)
})

const advanced = '\nmaxTextureSize=4\r\nmaxVehicleTextureSize=3\nsimpleClothingTextures=2\nhighResPlacedItems=true\nbPerfReflections=true\nperfSkybox=1\nperfPuddles=0\r\nwater = 0 \nzoom=true\nzoomLevels2x=200;175;150;125;75;50'

test('42.23 conservative graphics preview applies validated game selectors only and restores their exact original formatting', async t => {
  const f = await fixture(t)
  await fs.writeFile(f.file, original + advanced)
  const before = await f.inspect()
  assert.equal(before.conservativeSupported, true)
  assert.equal(graphicsChanges(before, 'conservative').length, 11)
  assert.equal(graphicsChanges(before, 'optimize').length, 3)
  assert.equal(await f.read(), original + advanced)
  const applied = await f.apply('conservative')
  assert.deepEqual(applied.current, conservativeGraphicsPreset)
  assert.deepEqual(applied.backup?.values, before.current)
  assert.deepEqual(await f.apply('conservative'), applied)
  assert.deepEqual(graphicsChanges(applied, 'optimize'), [])
  assert.match(await f.read(), /\r\nwater = 2 \nzoom=true\nzoomLevels2x=200;175;150;125;75;50$/)
  await fs.writeFile(f.file, (await f.read()).replace('1920', '1280'))
  await f.apply('restore')
  assert.equal(await f.read(), original.replace('1920', '1280') + advanced)
})

test('basic preset does not touch extended settings, conservative mode skips absent or already limited fields', async t => {
  const f = await fixture(t)
  const partial = '\nmaxTextureSize=1\nmaxVehicleTextureSize=1\nsimpleClothingTextures=1\nperfSkybox=2'
  await fs.writeFile(f.file, original + partial)
  await f.apply('optimize')
  assert.equal(await f.read(), optimized + partial)
  const applied = await f.apply('conservative')
  assert.deepEqual(applied.backup?.values, { simpleClothingTextures: 1 })
  assert.equal(await f.read(), optimized + partial.replace('Textures=1', 'Textures=3'))
  await f.apply('restore')
  assert.equal(await f.read(), optimized + partial)
})

test('conservative settings are scoped to 42.23 and reject unsupported values, duplicate keys and changed build identity', async t => {
  const f = await fixture(t)
  await fs.writeFile(f.file, original + advanced)
  const review = await f.inspect()
  f.config.BuildID = '2'
  await assert.rejects(f.api.apply(f.target, review.revision, 'conservative'), /变化/)
  f.config.Version = '42.24.0'
  const other = await f.inspect()
  assert.equal(other.conservativeSupported, false)
  assert.deepEqual(graphicsChanges(other, 'conservative'), [])
  await assert.rejects(f.apply('conservative'), /42\.23/)
  await f.apply('optimize')
  assert.equal(await f.read(), optimized + advanced)
  f.config.Version = '42.23.0'
  for (const line of ['water=false', 'water=3', 'water=1.0', 'perfPuddles=-1', 'maxTextureSize=0', 'simpleClothingTextures=4', 'bPerfReflections=1', 'perfSkybox=0\nperfSkybox=1']) {
    const text = original + '\n' + line
    await fs.writeFile(f.file, text)
    await assert.rejects(f.inspect(), /重复或格式/)
    assert.equal(await f.read(), text)
  }
})
