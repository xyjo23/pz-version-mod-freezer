import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { IncrementalTarget } from '../shared/incremental'
import { nativeRecord } from './experimental-agents'
import { assertPackagesSettled, fingerprintTree, sha } from './incremental-files'
import { resolveTarget } from './incremental-service'
import { createInterruptedMaintenance } from './interrupted-maintenance'
import { commitPackages, directoryFor, readStore, type Incoming } from './mod-package-store'
import { createThinMaintenance } from './thin-maintenance'
import { metadata, type Options } from './thin-maintenance-index'
import { zombie234 } from './zombiebuddy-native'
import { folderName, gameFiles, type Pair } from './zombiebuddy-sources'
import { applyZombieFiles } from './zombiebuddy-transaction'

const join = path.join
const header = Buffer.from('"RelativePath","Length","SHA256"\r\n')
async function write(file: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function fixture(t: TestContext) {
  const managerRoot = await fs.mkdtemp(join(os.tmpdir(), 'vault-interrupted-'))
  t.after(async () => {
    assert.equal(path.dirname(managerRoot), path.resolve(os.tmpdir()))
    assert.ok(path.basename(managerRoot).startsWith('vault-interrupted-'))
    await fs.rm(managerRoot, { recursive: true, force: true, maxRetries: 4 })
  })
  const root = join(managerRoot, 'frozen', 'a')
  const base = join(managerRoot, 'user')
  const options: Options = { base, managerRoot: async () => managerRoot, check: async () => {}, versions: async () => [] }
  const active: IncrementalTarget = { managerRoot, config: {
    ManagerRoot: managerRoot, FreezeRoot: root, Version: '42.23.0', BuildID: '1', StorageMode: 'FullCopy',
    CachePath: join(root, 'cache'), GamePath: join(root, 'game'), ManifestPath: join(root, 'manifests'),
    ReportPath: join(root, 'reports'), BackupPath: join(root, 'backups')
  } }
  const mods = join(root, 'cache', 'mods')
  for (const dir of [mods, base, active.config.GamePath]) await fs.mkdir(dir, { recursive: true })
  await write(metadata(root), JSON.stringify(active.config))
  const target = await resolveTarget(active)
  await write(target.baseline, header)
  const live = join(mods, directoryFor('demo'))
  const store = join(root, 'reports', 'mod-packages')
  const marker = join(store, 'pending.json')
  const install = async (revision: string) => {
    const source = join(managerRoot, 'input', revision)
    await write(join(source, '42', 'mod.info'), 'id=demo\nname=Test\n')
    await write(join(source, '42', 'data.txt'), revision)
    const incoming: Incoming = { name: 'Test', modId: 'demo', source, tree: await fingerprintTree(source), task: {
      id: randomUUID(), createdAt: new Date().toISOString(), received: 1, total: 1, sha256: sha(revision),
      error: null, name: 'test.zip', source: 'Local', status: 'completed'
    } }
    const state = await readStore(target)
    await commitPackages(target, state, await fs.readFile(target.baseline), state.rows, [incoming], options.check, base)
  }
  const restart = () => createInterruptedMaintenance(options)
  return { options, base, active, target, root, marker, store, live, mods, install, restart }
}

test('committed MOD with an uncleared marker can be finished once, without undoing its ledger', async t => {
  const { install, marker, restart, root, options, target, base } = await fixture(t)
  const unlink = fs.unlink
  const fail = t.mock.method(fs, 'unlink', async (file: string) => {
    if (file === marker) throw new Error('injected')
    return unlink(file)
  })
  await assert.rejects(install('v1'), /已提交/)
  fail.mock.restore()
  await assert.rejects(assertPackagesSettled(root))
  const api = restart()
  const foreign = createInterruptedMaintenance({ ...options, base: join(base, 'other-user') })
  const [untrusted] = await foreign.scan()
  assert.equal(untrusted.action, 'manual')
  assert.match(untrusted.detail, /凭据/)
  const [first] = await api.scan()
  assert.equal(first.action, 'finish', first.detail)
  await assert.rejects(api.apply(first.token, false))
  await assert.rejects(api.apply(first.token, true))
  const [next] = await api.scan()
  options.check = async () => { throw new Error('running') }
  await assert.rejects(api.apply(next.token, true), /running/)
  options.check = async () => {}
  const [final] = await api.scan()
  await api.apply(final.token, true)
  await assert.rejects(api.apply(final.token, true))
  await assertPackagesSettled(root)
  assert.equal((await readStore(target)).rows[0].current.task.sha256, sha('v1'))
  assert.deepEqual(await api.scan(), [])
})

test('failed MOD update recovers through a second interruption, preserving changed files and the old receipt', async t => {
  const { install, live, base, store, target, root, restart } = await fixture(t)
  const data = join(live, '42', 'data.txt')
  await install('v1')
  const original = await fs.readFile(target.baseline)
  const rename = fs.rename
  const fail = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === join(store, 'installed.json') || from === live && path.basename(path.dirname(to)) === 'new') {
      throw new Error('injected')
    }
    return rename(from, to)
  })
  await assert.rejects(install('v2'), /回退未完成/)
  fail.mock.restore()
  const api = restart()
  const [result] = await api.scan()
  assert.equal(result.action, 'rollback', result.detail)
  await fs.writeFile(data, 'changed')
  await assert.rejects(api.apply(result.token, true))
  assert.equal((await api.scan())[0].action, 'manual')
  assert.equal(await fs.readFile(data, 'utf8'), 'changed')
  await fs.writeFile(data, 'v2')
  const [recovered] = await api.scan()
  const failAgain = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === live) throw new Error('interrupted again')
    return rename(from, to)
  })
  await assert.rejects(api.apply(recovered.token, true), /interrupted again/)
  failAgain.mock.restore()
  const last = restart()
  const [retry] = await last.scan()
  assert.equal(retry.action, 'rollback', retry.detail)
  await last.apply(retry.token, true)
  assert.equal(await fs.readFile(data, 'utf8'), 'v1')
  assert.deepEqual(await fs.readFile(target.baseline), original)
  assert.deepEqual(await fs.readdir(join(base, 'maintenance-proofs')), [])
  await assertPackagesSettled(root)
})

test('interrupted ZombieBuddy import restores cache and baseline without loading binaries', async t => {
  const { active, mods, base, target, root, restart } = await fixture(t)
  const source = join(base, 'synthetic')
  const cache = join(mods, folderName)
  const prior = join(active.config.GamePath, 'ZombieBuddy.jar')
  await write(prior, 'placeholder only')
  await write(join(source, '42', 'mod.info'), 'id=inert\n')
  await write(join(cache, 'old.txt'), 'preserve')
  const rename = fs.rename
  const fail = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (from === cache && path.basename(to) === 'next') throw new Error('injected')
    return rename(from, to)
  })
  // The incoming cache has no binaries and cannot complete discovery.
  await assert.rejects(applyZombieFiles({
    target: active, root: cache, existing: await fingerprintTree(cache), base,
    record: await nativeRecord(base, active.config), previous: await gameFiles(active.config.GamePath),
    baseline: header, adopt: false, check: async () => {},
    local: { root: source, tree: await fingerprintTree(source), pair: { release: zombie234 } as Pair }
  }), /未完整恢复/)
  fail.mock.restore()
  await assert.rejects(assertPackagesSettled(root))
  // Simulate interruption after moving just one of the original loader files.
  const reports = join(root, 'reports', 'zombiebuddy')
  const { id } = JSON.parse(await fs.readFile(join(reports, 'pending.json'), 'utf8'))
  await fs.rename(prior, join(reports, id, 'previous', 'ZombieBuddy.jar'))
  const api = restart()
  const [item] = await api.scan()
  assert.equal(item.action, 'rollback', item.detail)
  await api.apply(item.token, true)
  assert.equal(await fs.readFile(join(cache, 'old.txt'), 'utf8'), 'preserve')
  assert.equal(await fs.readFile(prior, 'utf8'), 'placeholder only')
  assert.deepEqual(await fs.readFile(target.baseline), header)
  await assertPackagesSettled(root)
})

test('archive interrupted before registry update can be returned to its exact path', async t => {
  const { options, base, root, restart } = await fixture(t)
  const registry = join(base, 'version-registry.json')
  const registered = JSON.stringify({ schemaVersion: 1, versions: [{ freezeRoot: root }] })
  await write(registry, registered)
  const thin = createThinMaintenance(options)
  const preview = await thin.preview('archive', root)
  assert.deepEqual(preview.blockers, [])
  const rename = fs.rename
  const fail = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === registry || to === root) throw new Error('injected')
    return rename(from, to)
  })
  await assert.rejects(thin.apply(preview.token, true), /未完整恢复/)
  fail.mock.restore()
  await assert.rejects(fs.access(root))
  const api = restart()
  const [item] = await api.scan()
  assert.equal(item.action, 'rollback', item.detail)
  await api.apply(item.token, true)
  await fs.access(metadata(root))
  assert.equal(await fs.readFile(registry, 'utf8'), registered)
  assert.deepEqual(await api.scan(), [])
})

test('foreign marker, path traversal, hard links and stale credentials are never acted upon', async t => {
  const { root, marker, base, restart } = await fixture(t)
  const api = restart()
  const other = join(base, 'unrelated.json')
  await write(other, 'do not touch')
  await write(marker, JSON.stringify({ operation: '../../unrelated.json' }))
  const thin = join(root, 'metadata', 'thin-maintenance-pending.json')
  await write(thin, JSON.stringify({ operation: join(base, randomUUID()), files: [{ file: other }] }))
  await fs.link(other, join(path.dirname(marker), 'alias'))
  const list = await api.scan()
  assert.deepEqual(list.map(i => i.action), ['manual', 'manual'])
  for (const item of list) await assert.rejects(api.apply(item.token, true))
  await fs.unlink(marker)
  await fs.link(other, marker)
  assert.deepEqual((await api.scan()).map(i => i.action), ['manual', 'manual'])
  assert.equal(await fs.readFile(other, 'utf8'), 'do not touch')
})
