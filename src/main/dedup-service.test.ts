import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'

import { assertDedupSettled, createDedupManager, deduplicateNewCopy } from './dedup-service'
import { sha } from './incremental-files'

const game = (root: string, file = 'projectzomboid.jar') => path.join(root, 'game', file)
const config = (root: string) => path.join(root, 'metadata', 'freeze.json')
const shared = 'media/texturepacks/game.pack'
const second = 'media/ui/toolbar.png'
const resources = [shared, second, 'projectzomboid.jar', 'media/mods/not-shared.png', 'media/config/logo.png', 'options.ini']
const id = async (file: string) => (await fs.lstat(file, { bigint: true })).ino
const mode = async (file: string) => (await fs.stat(file)).mode & 0o222
const json = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'))

async function fixture(t: TestContext) {
  const temporary = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temporary, 'pz-dedup-test-'))
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temporary)
    assert.ok(path.basename(root).startsWith('pz-dedup-test-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  const current = path.join(root, 'current-freeze.json')
  const pool = path.join(root, '.dedup', 'objects')
  const version = async (name: string) => {
    const target = path.join(root, 'frozen', name)
    const rows = ['"RelativePath","Length","SHA256"']
    for (const file of resources) {
      await fs.mkdir(path.dirname(game(target, file)), { recursive: true })
      const content = file.endsWith('jar') ? 'game' : 'texture'
      await fs.writeFile(game(target, file), content)
      rows.push('"' + file.replaceAll('/', '\\') + '","' + content.length + '","' + sha(content) + '"')
    }
    for (const dir of ['cache/Saves', 'cache/mods', 'manifests', 'metadata']) await fs.mkdir(path.join(target, dir), { recursive: true })
    for (const dir of ['cache/Saves', 'cache/mods']) await fs.writeFile(path.join(target, dir, 'private.png'), 'texture')
    await fs.writeFile(path.join(target, 'manifests/game.sha256.csv'), '\ufeff' + rows.join('\r\n'))
    await fs.writeFile(config(target), JSON.stringify({
      ManagerRoot: root, FreezeRoot: target, GamePath: game(target, ''), CachePath: path.join(target, 'cache'),
      ManifestPath: path.join(target, 'manifests'), StorageMode: 'FullCopy', unrecognized: { preserve: true }
    }))
    return target
  }
  let busy = false
  const check = async () => { if (busy) throw new Error('busy') }
  const api = createDedupManager({ managerRoot: async () => root, check })
  const apply = async (target: string) => {
    const plan = await api.inspect(target)
    assert.deepEqual(plan.blockers, [])
    return api.apply(target, plan.token)
  }
  return { root, api, current, pool, version, apply, check, setBusy(value: boolean) { busy = value } }
}

test('shares only immutable baseline files, follows active config and reverses before explicitly collecting orphans', async t => {
  const { api, apply, root, current, pool, version, check } = await fixture(t)
  const a = await version('a')
  const b = await version('b')
  await fs.copyFile(config(a), current)
  const first = await api.inspect(a)
  assert.deepEqual(first.blockers, [])
  assert.equal(first.files, 3)
  assert.equal(first.savedBytes, 7)
  await api.apply(a, first.token)
  await assert.rejects(api.apply(a, first.token), /预览/)
  assert.equal((await json(current)).StorageMode, 'Deduplicated')
  assert.equal((await json(config(a))).unrecognized.preserve, true)
  assert.equal((await api.inspect(b)).savedBytes, 18)
  await deduplicateNewCopy(root, b, check)
  assert.equal((await json(current)).FreezeRoot, a)
  assert.equal(await id(game(a)), await id(game(b)))
  assert.equal(await mode(game(a)), 0)
  assert.equal(await id(game(a, shared)), await id(game(b, second)))
  for (const file of resources.slice(3)) assert.notEqual(await id(game(a, file)), await id(game(b, file)))
  for (const dir of ['cache/Saves', 'cache/mods']) {
    const file = path.join(a, dir, 'private.png')
    assert.equal((await fs.stat(file)).nlink, 1)
    assert.equal(await fs.readFile(file, 'utf8'), 'texture')
  }
  const audit = await api.audit()
  assert.deepEqual(audit.issues, [])
  assert.equal(audit.objects, 2)
  assert.equal(audit.references, 6)
  assert.equal(audit.savedBytes, 25)
  assert.equal(audit.reclaimable, 0)
  await apply(a)
  assert.notEqual(await id(game(a)), await id(game(b)))
  assert.notEqual(await id(game(a, shared)), await id(game(a, second)))
  assert.equal((await json(current)).StorageMode, 'FullCopy')
  assert.equal(await mode(game(b)), 0)
  assert.ok(await mode(game(a)))
  await fs.writeFile(game(a), 'changed')
  assert.equal(await fs.readFile(game(b), 'utf8'), 'game')
  await apply(b)
  const orphan = await api.audit()
  assert.deepEqual(orphan.issues, [])
  assert.equal(orphan.reclaimable, 2)
  assert.equal(orphan.reclaimableBytes, 11)
  assert.equal((await fs.readdir(pool)).length, 2)
  assert.equal((await api.collect(orphan.token)).files, 2)
  assert.deepEqual(await fs.readdir(pool), [])
  await assert.rejects(api.collect(orphan.token))
  assert.equal(await fs.readFile(game(b), 'utf8'), 'game')
})

test('detects silent shared corruption and reports affected deduplicated and thin versions', async t => {
  const { version, apply, api } = await fixture(t)
  const a = await version('base')
  const b = await version('other')
  const c = await version('thin')
  await fs.writeFile(config(c), JSON.stringify({ ...(await json(config(c))), StorageMode: 'ThinReference', BaseFreezeRoot: a }))
  await apply(a)
  await apply(b)
  await fs.chmod(game(a), 0o666)
  await fs.writeFile(game(a), 'evil')
  await fs.chmod(game(a), 0o444)
  const state = await api.audit()
  assert.ok(state.issues.some(issue => issue.hash === sha('game') && issue.affected.join(',') === 'base,other,thin'))
  assert.equal(state.token, '')
  assert.ok((await api.inspect(a)).blockers.length)
  await assert.rejects(api.collect(state.token))
})

test('native read-only sources remain protected on detachment and cross-version rollback', async t => {
  const { version, apply, api } = await fixture(t)
  const a = await version('base')
  const b = await version('copy')
  for (const file of ['', shared, second]) await fs.chmod(file ? game(b, file) : game(b), 0o444)
  await apply(a)
  const link = fs.link
  const fail = t.mock.method(fs, 'link', async (src: string, dest: string) => {
    if (dest === game(b)) throw new Error('simulated final link failure')
    return link(src, dest)
  })
  await assert.rejects(apply(b), /已回退/)
  fail.mock.restore()
  assert.deepEqual((await api.audit()).issues, [])
  assert.equal(await mode(game(a, shared)), 0)
  assert.equal(await mode(game(b, shared)), 0)
  await apply(b)
  await apply(b)
  assert.notEqual(await id(game(a)), await id(game(b)))
  for (const target of [a, b]) for (const file of [game(target), game(target, shared), game(target, second)]) {
    assert.equal(await mode(file), 0)
  }
  assert.deepEqual((await api.audit()).issues, [])
})

test('rejects unowned paths, hardlinks, junctions, config drift, stale previews and running games', async t => {
  const { version, api, root, setBusy } = await fixture(t)
  const a = await version('target')
  await assert.rejects(api.inspect(root))
  const first = await api.inspect(a)
  setBusy(true)
  await assert.rejects(api.apply(a, first.token), /busy/)
  setBusy(false)
  await assert.rejects(api.apply(a, first.token), /预览/)
  const drift = await api.inspect(a)
  await fs.rename(game(a), path.join(root, 'old.jar'))
  await fs.copyFile(path.join(root, 'old.jar'), game(a))
  await assert.rejects(api.apply(a, drift.token), /预览/)
  await fs.link(game(a), path.join(root, 'unowned.jar'))
  assert.ok((await api.inspect(a)).blockers.length)
  await fs.unlink(path.join(root, 'unowned.jar'))
  await fs.rename(game(a, 'media'), path.join(root, 'external'))
  await fs.symlink(path.join(root, 'external'), game(a, 'media'), 'junction')
  assert.ok((await api.inspect(a)).blockers.length)
  await fs.writeFile(config(a), JSON.stringify({ ...(await json(config(a))), ManagerRoot: path.dirname(root) }))
  await assert.rejects(api.inspect(a), /登记路径/)
})

test('a failed link swap rolls back the original identities and permissions', async t => {
  const { version, api, apply } = await fixture(t)
  const a = await version('target')
  const before = await id(game(a, shared))
  const link = fs.link
  const fail = t.mock.method(fs, 'link', async (src: string, dest: string) => {
    if (dest === game(a, second)) throw new Error('simulated link failure')
    return link(src, dest)
  })
  await assert.rejects(apply(a), /已回退/)
  fail.mock.restore()
  await assertDedupSettled(a)
  assert.equal(await id(game(a, shared)), before)
  assert.ok(await mode(game(a, shared)))
  assert.equal((await json(config(a))).StorageMode, 'FullCopy')
  assert.equal((await api.audit()).objects, 0)
  await apply(a)
})

test('after an interrupted publication, launch and GC are blocked until retrying forward recovery', async t => {
  const { version, api, apply, current } = await fixture(t)
  const a = await version('target')
  await fs.copyFile(config(a), current)
  const rename = fs.rename
  const fail = t.mock.method(fs, 'rename', async (src: string, dest: string) => {
    if (dest === current) throw new Error('simulated publication failure')
    return rename(src, dest)
  })
  await assert.rejects(apply(a), /已.*发布/)
  fail.mock.restore()
  await assert.rejects(assertDedupSettled(a), /未完成/)
  assert.ok((await api.audit()).issues.length)
  const plan = await api.inspect(a)
  assert.equal(plan.action, 'recover')
  await api.recover(a, plan.token)
  await assertDedupSettled(a)
  assert.equal((await json(current)).StorageMode, 'Deduplicated')
  assert.deepEqual((await api.audit()).issues, [])
  await apply(a)
})

test('collection rechecks identity, hardlink count, receipts and the digest before unlinking', async t => {
  const { version, api, apply, pool, root } = await fixture(t)
  const a = await version('a')
  await apply(a)
  await apply(a)
  const file = path.join(pool, (await fs.readdir(pool))[0])
  const stale = await api.audit()
  await fs.link(file, path.join(root, 'foreign'))
  await assert.rejects(api.collect(stale.token))
  assert.ok((await api.audit()).issues.length)
  await fs.unlink(path.join(root, 'foreign'))
  await fs.chmod(file, 0o444)
  const clean = await api.audit()
  assert.ok(clean.token)
  await fs.rename(file, path.join(root, 'original'))
  await fs.copyFile(path.join(root, 'original'), file)
  await assert.rejects(api.collect(clean.token))
  assert.ok((await api.audit()).issues.length)
  assert.equal((await fs.readdir(pool)).length, 2)
})

test('a blocked partial rollback can resume from the applying marker without erasing a replacement', async t => {
  const { version, api, apply, current, root, check } = await fixture(t)
  const a = await version('a')
  const b = await version('b')
  await fs.copyFile(config(a), current)
  await apply(a)
  const original = await id(game(a, second))
  const link = fs.link
  const fail = t.mock.method(fs, 'link', async (src: string, dest: string) => {
    if (dest === game(a, second)) {
      await fs.writeFile(dest, 'foreign')
      throw new Error('another writer filled the path')
    }
    return link(src, dest)
  })
  await assert.rejects(apply(a), /需要恢复/)
  fail.mock.restore()
  const plan = await api.inspect(a)
  assert.equal(plan.action, 'recover')
  await assert.rejects(api.recover(a, plan.token))
  assert.equal(await fs.readFile(game(a, second), 'utf8'), 'foreign')
  await fs.unlink(game(a, second))
  await fs.copyFile(config(b), current)
  const restarted = createDedupManager({ managerRoot: async () => root, check })
  await restarted.recover(a, (await restarted.inspect(a)).token)
  assert.deepEqual(await fs.readFile(current), await fs.readFile(config(b)))
  await assertDedupSettled(a)
  assert.equal(await id(game(a, second)), original)
  assert.equal((await json(config(a))).StorageMode, 'Deduplicated')
  assert.deepEqual((await api.audit()).issues, [])
})

test('published recovery after restart preserves the new active version and rejects target or pointer drift', async t => {
  const { version, apply, current, root, check } = await fixture(t)
  const a = await version('a')
  const b = await version('b')
  await fs.copyFile(config(a), current)
  const rename = fs.rename
  const fail = t.mock.method(fs, 'rename', async (src: string, dest: string) => {
    if (dest === current) throw new Error('interrupted publication')
    return rename(src, dest)
  })
  await assert.rejects(apply(a), /已.*发布/)
  fail.mock.restore()
  const restarted = createDedupManager({ managerRoot: async () => root, check })
  const recover = async () => restarted.recover(a, (await restarted.inspect(a)).token)
  const targetBefore = await fs.readFile(config(a))
  const activeBefore = await fs.readFile(config(b))
  await fs.writeFile(current, JSON.stringify({ ...(await json(config(b))), GamePath: game(a, '') }))
  await assert.rejects(recover(), /当前启用版本/)
  await fs.copyFile(config(b), current)
  await fs.writeFile(config(a), JSON.stringify({ ...(await json(config(a))), changed: true }))
  await assert.rejects(recover(), /版本配置发生变化/)
  assert.equal((await json(config(a))).changed, true)
  await fs.writeFile(config(a), targetBefore)
  await recover()
  await assertDedupSettled(a)
  assert.deepEqual(await fs.readFile(current), activeBefore)
  assert.deepEqual(await fs.readFile(config(b)), activeBefore)
  assert.deepEqual(await fs.readFile(config(a)), targetBefore)
  assert.deepEqual((await restarted.audit()).issues, [])
})

test('refuses traversal or duplicate baselines and never trusts a tampered reference list', async t => {
  const { version, api, apply } = await fixture(t)
  const a = await version('a')
  const file = path.join(a, 'manifests/game.sha256.csv')
  const baseline = await fs.readFile(file, 'utf8')
  for (const invalid of [baseline.replace('projectzomboid.jar', '../projectzomboid.jar'),
    baseline + '\r\n"ProjectZomboid.jar","4","' + sha('game') + '"']) {
    await fs.writeFile(file, invalid)
    assert.ok((await api.inspect(a)).blockers.length)
  }
  await fs.writeFile(file, baseline)
  await apply(a)
  const receipt = path.join(a, 'metadata/dedup.json')
  const changed = await json(receipt)
  changed.rows[0].file = '../cache/Saves/private.png'
  await fs.writeFile(receipt, JSON.stringify(changed))
  assert.ok((await api.inspect(a)).blockers.length)
  const audit = await api.audit()
  assert.ok(audit.issues.some(issue => issue.affected.includes('a')))
  assert.equal(audit.token, '')
})

test('recovery restores surviving read-only names after interruption during final backup removal', async t => {
  const { version, api, apply, pool } = await fixture(t)
  const a = await version('a')
  const b = await version('b')
  await apply(a)
  await apply(b)
  const jar = path.join(pool, (await fs.readdir(pool)).find(name => name.startsWith(sha('game')))!)
  const chmod = fs.chmod
  const unlink = fs.unlink
  const interrupted = t.mock.method(fs, 'unlink', async (file: string) => {
    await unlink(file)
    if (path.basename(file) === '2.old') await chmod(jar, 0o666) // Electron 33 on Windows
  })
  const blocked = t.mock.method(fs, 'chmod', async (file: string, permissions: number) => {
    if (file === jar) throw new Error('interrupted before READONLY could be restored')
    return chmod(file, permissions)
  })
  await assert.rejects(apply(a), /已.*发布/)
  interrupted.mock.restore()
  blocked.mock.restore()
  await assert.rejects(assertDedupSettled(a))
  const plan = await api.inspect(a)
  assert.equal(plan.action, 'recover')
  await api.recover(a, plan.token)
  assert.equal(await mode(game(b)), 0)
  assert.ok(await mode(game(a)))
  assert.deepEqual((await api.audit()).issues, [])
})
