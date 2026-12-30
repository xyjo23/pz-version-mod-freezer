import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import { sha, assertPackagesSettled } from './incremental-files'
import { createThinMaintenance } from './thin-maintenance'
import { createInterruptedMaintenance } from './interrupted-maintenance'
import { metadata, type Options } from './thin-maintenance-index'

const join = path.join
const exists = (file: string) => fs.lstat(file).then(() => true, () => false)
const read = async <T = FreezeConfig>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8'))
async function put(file: string, data: string | Buffer | object) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data))
}

const fixtureModule = import(new URL('../../scripts/thin-packaged-fixture.mjs', import.meta.url).href) as Promise<{
  thinIdentityJar(): Promise<Buffer>
}>

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(os.tmpdir(), 'vault-thin-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const base = join(root, 'user')
  const frozen = join(root, 'frozen')
  const origin = join(frozen, 'base')
  const moved = join(frozen, 'relocated')
  const mod = join(origin, 'cache', 'mods', 'Example')
  const content = 'id=Example\n'
  const source = join(mod, '42', 'mod.info')
  await put(source, content)
  await fs.mkdir(base)
  const core = await (await fixtureModule).thinIdentityJar()
  const game = join(origin, 'game')
  await put(join(game, 'projectzomboid.jar'), core)
  await put(join(game, 'ZombieBuddy.jar'), 'added loader')
  await put(join(game, 'res.bin'), 'test')
  const manifests = join(origin, 'manifests')
  await put(join(manifests, 'game.sha256.csv'), '"RelativePath","Length","SHA256"\r\n' +
    '"projectzomboid.jar","' + core.length + '","' + sha(core) + '"\r\n' + '"res.bin","4","' + sha('test') + '"\r\n')
  const config: FreezeConfig = {
    ManagerRoot: root, FreezeRoot: origin, GamePath: game, CachePath: join(origin, 'cache'),
    BackupPath: join(origin, 'backups'), ManifestPath: manifests, ReportPath: join(origin, 'reports'),
    StorageMode: 'FullCopy', Version: '42.21.0', GameJarSHA256: sha(core), BuildID: '1'
  }
  await put(metadata(origin), config)
  const create = async (name: string, copy = false, external = false) => {
    const target = join(external ? root : frozen, name)
    const cache = join(target, 'cache')
    const targetPath = join(cache, 'mods', 'Example')
    await put(join(cache, 'Saves', 'World', 'test.bin'), 'save-' + name)
    await fs.mkdir(join(targetPath, '42'), { recursive: true })
    await (copy ? fs.copyFile : fs.link)(source, join(targetPath, '42', 'mod.info'))
    const c: FreezeConfig = {
      ...config, FreezeRoot: target, CachePath: cache, BackupPath: join(target, 'backups'),
      ManifestPath: join(target, 'manifests'), ReportPath: join(target, 'reports'),
      BaseFreezeRoot: origin, BaseGamePath: game, BaseGameJarSHA256: sha(core), SourceFreezeRoot: origin,
      StorageMode: 'ThinReference', LaunchArguments: ['-cachedir=' + cache], MutableCachePolicyVersion: 1,
      ReferencedMods: [{ name: 'Example', modIds: ['Example'], workshopId: null, linkMode: 'hardlink',
        sourcePath: mod, targetPath, files: 1, bytes: content.length, copiedFiles: Number(copy), linkedFiles: Number(!copy) }]
    }
    await put(metadata(target), c)
    await put(join(target, 'metadata', 'reuse-record.json'), { schemaVersion: 2, target, source: origin, referencedMods: c.ReferencedMods,
      analysis: { contextPath: join(origin, 'cache', 'Saves', 'Private', 'mods.txt') } })
    return target
  }
  const thin = await create('thin')
  const known: FreezeVersionSummary[] = []
  const options: Options = { base, managerRoot: async () => root, versions: async () => known, check: async () => {} }
  const api = createThinMaintenance(options)
  return { api, options, root, base, frozen, source, game, config, origin, thin, create, moved, known }
}

test('materialization isolates save and MOD bytes, regenerates baselines and leaves thin and base unchanged', async t => {
  const { api, source, thin, origin } = await fixture(t)
  const legacy = { ...await read(metadata(thin)), SourceCache: join(origin, 'cache'),
    SourceWorkshop: join(origin, 'workshop'), LaunchArguments: ['-cachedir=' + join(origin, 'cache'), '-Duser.home=' + origin] }
  await put(metadata(thin), legacy)
  const original = await fs.readFile(metadata(thin))
  const check = await api.preview('materialize', thin)
  assert.deepEqual(check.blockers, [])
  assert.equal(check.files, 4)
  assert.equal(await exists(check.destination), false)
  assert.equal((await fs.stat(source)).nlink, 2)
  await api.apply(check.token, true)
  const copy = check.destination
  const c = await read(metadata(copy))
  assert.equal(c.StorageMode, 'FullCopy')
  assert.equal(c.BaseFreezeRoot, undefined)
  assert.equal(c.ReferencedMods, undefined)
  assert.equal(c.SourceFreezeRoot, undefined)
  assert.ok(!Object.values(c).includes(legacy.SourceCache))
  assert.ok(!Object.values(c).includes(legacy.SourceWorkshop))
  assert.deepEqual(c.LaunchArguments, ['-cachedir=' + join(copy, 'cache')])
  const file = join(c.CachePath, 'mods', 'Example', '42', 'mod.info')
  assert.equal((await fs.stat(file)).nlink, 1)
  assert.equal(await exists(join(c.GamePath, 'ZombieBuddy.jar')), false)
  assert.equal(await fs.readFile(join(c.CachePath, 'Saves', 'World', 'test.bin'), 'utf8'), 'save-thin')
  const manifest = await fs.readFile(join(c.ManifestPath!, 'mods.sha256.csv'), 'utf8')
  assert.ok(manifest.includes(sha(await fs.readFile(file))))
  assert.ok(!manifest.includes('Saves'))
  await fs.writeFile(file, 'new')
  assert.equal(await fs.readFile(source, 'utf8'), 'id=Example\n')
  assert.deepEqual(await fs.readFile(metadata(thin)), original)
  const catalog = await api.scan()
  assert.equal(catalog.versions.find(v => v.root === origin)?.dependents.length, 1)
  assert.equal(catalog.versions.find(v => v.root === thin)?.dependents.length, 0)
})

test('materialization rejects changed saves after preview, baseline drift, source identity mismatch and reused tickets', async t => {
  const { api, thin, game } = await fixture(t)
  const p = await api.preview('materialize', thin)
  assert.deepEqual(p.blockers, [])
  await put(join(thin, 'cache', 'Saves', 'World', 'test.bin'), 'other')
  await assert.rejects(api.apply(p.token, true), /变化/)
  assert.equal(await exists(p.destination), false)
  await assert.rejects(api.apply(p.token, true), /确认/)
  await put(join(game, 'res.bin'), 'else')
  assert.match((await api.preview('materialize', thin)).blockers.join(), /基线/)
  await put(join(game, 'projectzomboid.jar'), 'forged')
  assert.match((await api.preview('materialize', thin)).blockers.join(), /身份/)
})

test('rebind repairs a renamed base, all dependent configs and records, registry and active pointer in one transaction', async t => {
  const { api, create, base, thin, root, moved, origin } = await fixture(t)
  const other = await create('second', true)
  const current = join(root, 'current-freeze.json')
  await put(current, await read(metadata(thin)))
  const registry = join(base, 'version-registry.json')
  await put(registry, { schemaVersion: 1, versions: [origin, thin, moved].map(freezeRoot => ({ freezeRoot })) })
  await fs.rename(origin, moved)
  assert.equal((await api.preview('archive', moved)).dependents.length, 2)
  const check = await api.preview('rebind', thin, moved)
  assert.deepEqual(check.blockers, [])
  assert.equal(check.dependents.length, 2)
  await api.apply(check.token, true)
  assert.equal((await read(metadata(moved))).GamePath, join(moved, 'game'))
  assert.equal((await read(current)).BaseFreezeRoot, moved)
  assert.deepEqual((await read<{ versions: { freezeRoot: string }[] }>(registry)).versions.map(v => v.freezeRoot), [thin, moved])
  for (const target of [thin, other]) {
    const c = await read(metadata(target))
    assert.equal(c.BaseFreezeRoot, moved)
    assert.equal(c.ReferencedMods![0].sourcePath, join(moved, 'cache', 'mods', 'Example'))
    assert.equal(c.ReferencedMods![0].copiedFiles, Number(target === other))
    const rec = await read<{ source: string; analysis: { contextPath: string | null } }>(join(target, 'metadata', 'reuse-record.json'))
    assert.equal(rec.source, moved)
    assert.equal(rec.analysis.contextPath, null)
    assert.equal(await fs.readFile(join(target, 'cache', 'Saves', 'World', 'test.bin'), 'utf8'), 'save-' + path.basename(target))
    await assertPackagesSettled(target)
  }
  const blocked = await api.preview('archive', moved)
  assert.equal(blocked.token, '')
  assert.equal(blocked.dependents.length, 2)
})

test('rebind verifies every dependent before writing and rolls back an injected post-write failure', async t => {
  const { api, create, thin, origin, options, moved } = await fixture(t)
  const other = await create('second', true)
  const file = join(other, 'cache', 'mods', 'Example', '42', 'mod.info')
  await fs.rename(origin, moved)
  const original = await fs.readFile(metadata(thin))
  await put(file, 'id=Unknown\n')
  assert.match((await api.preview('rebind', thin, moved)).blockers.join(), /引用的 MOD/)
  assert.deepEqual(await fs.readFile(metadata(thin)), original)
  await put(file, 'id=Example\n')
  const plan = await api.preview('rebind', thin, moved)
  assert.deepEqual(plan.blockers, [])
  options.check = async () => {
    if ((await read(metadata(thin))).BaseFreezeRoot === moved) throw new Error('injected')
  }
  await assert.rejects(api.apply(plan.token, true), /injected/)
  assert.deepEqual(await fs.readFile(metadata(thin)), original)
  assert.equal((await read(metadata(moved))).FreezeRoot, origin)
  assert.equal((await read(metadata(other))).BaseFreezeRoot, origin)
  await assertPackagesSettled(thin)
  await assertPackagesSettled(moved)
})

test('interrupted multi-version rebind is one recovery and rolls back only the exact changed files', async t => {
  const { api, create, thin, origin, options, moved } = await fixture(t)
  const second = await create('second', true)
  await fs.rename(origin, moved)
  const files = [moved, second, thin].map(metadata)
  const before = await Promise.all(files.map(file => fs.readFile(file)))
  const plan = await api.preview('rebind', thin, moved)
  assert.deepEqual(plan.blockers, [])
  const rename = fs.rename
  let interrupted = false
  const stop = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === metadata(thin)) interrupted = true
    if (interrupted) throw new Error('injected')
    return rename(from, to)
  })
  await assert.rejects(api.apply(plan.token, true), /未完整恢复/)
  stop.mock.restore()
  for (const root of [moved, second, thin]) await assert.rejects(assertPackagesSettled(root), /薄版/)
  const restart = createInterruptedMaintenance(options)
  const items = await restart.scan()
  assert.deepEqual(items.map(item => item.action), ['rollback'], JSON.stringify(items))
  await restart.apply(items[0].token, true)
  for (const root of [moved, second, thin]) await assertPackagesSettled(root)
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file))), before)
  assert.deepEqual(await restart.scan(), [])
})

test('archive lists external and managed dependents, refuses active and unreadable versions, reruns checks after consent', async t => {
  const { api, known, frozen, create, origin, thin } = await fixture(t)
  const external = await create('external', false, true)
  known.push({ freezeRoot: external, id: 'x', version: '42.21.0', name: 'x', origin: 'External', isActive: false, isHealthy: false })
  const plan = await api.preview('archive', origin)
  assert.equal(plan.token, '')
  assert.equal(plan.dependents.length, 2)
  assert.equal(plan.dependents.filter(row => !row.managed).length, 1)
  await assert.rejects(api.apply(plan.token, true))
  await assert.rejects(api.preview('archive', external))
  known[0] = { ...known[0], freezeRoot: thin, origin: 'Managed', isActive: true }
  assert.match((await api.preview('archive', thin)).blockers.join(), /切换/)
  known.length = 0
  const valid = await api.preview('archive', thin)
  assert.deepEqual(valid.blockers, [])
  await put(metadata(join(frozen, 'damaged')), 'malformed')
  await assert.rejects(api.apply(valid.token, true), /核对/)
  assert.ok(await exists(thin))
})

test('non-destructive archive requires explicit consent and removes the inactive registration only', async t => {
  const { api, base, thin, origin } = await fixture(t)
  const registry = join(base, 'version-registry.json')
  await put(registry, { schemaVersion: 1, versions: [origin, thin].map(freezeRoot => ({ freezeRoot })) })
  const first = await api.preview('archive', thin)
  await assert.rejects(api.apply(first.token, false))
  assert.ok(await exists(thin))
  const valid = await api.preview('archive', thin)
  await api.apply(valid.token, true)
  assert.equal(await exists(thin), false)
  assert.equal(await fs.readFile(join(valid.destination, 'cache', 'Saves', 'World', 'test.bin'), 'utf8'), 'save-thin')
  const full = await api.preview('archive', origin)
  assert.deepEqual(full.blockers, [])
  await api.apply(full.token, true)
  assert.ok(await exists(metadata(full.destination)))
  assert.equal((await api.scan()).versions.length, 0)
})

test('linked metadata and referenced paths outside cache fail closed', async t => {
  const { api, thin, origin } = await fixture(t)
  const config = await read(metadata(thin))
  config.ReferencedMods![0].targetPath = join(thin, 'cache', 'Saves')
  await put(metadata(thin), config)
  assert.match((await api.preview('materialize', thin)).blockers.join(), /路径异常/)
  await fs.link(metadata(thin), join(thin, 'other.json'))
  assert.equal((await api.preview('archive', origin)).token, '')
})

test('a version switch after preview prevents publication and leaves both source directories unchanged', async t => {
  const { base, api, thin, origin } = await fixture(t)
  const before = await fs.readFile(metadata(thin))
  const pointer = join(base, 'launcher-settings.json')
  await put(pointer, { activeVersionRoot: thin, activeSource: 'Frozen' })
  const plan = await api.preview('materialize', thin)
  assert.deepEqual(plan.blockers, [])
  await put(pointer, { activeVersionRoot: origin, activeSource: 'Frozen' })
  await assert.rejects(api.apply(plan.token, true), /变化/)
  assert.equal(await exists(plan.destination), false)
  assert.deepEqual(await fs.readFile(metadata(thin)), before)
  assert.equal(await fs.readFile(join(thin, 'cache', 'Saves', 'World', 'test.bin'), 'utf8'), 'save-thin')
  assert.equal(await exists(join(origin, 'cache', 'Saves')), false)
})
