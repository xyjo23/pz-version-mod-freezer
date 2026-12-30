import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createSaveBackup, listSaveCenter } from './save-center'
import { createBackupSpace } from './backup-space'

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-space-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.match(path.basename(base), /^pz-space-/)
    await fs.rm(base, { recursive: true, force: true })
  })
  const cachePath = path.join(base, 'frozen', 'test', 'cache')
  const sub = path.join('Saves', 'Sandbox', 'Home')
  const save = path.join(cachePath, sub)
  await fs.mkdir(save, { recursive: true })
  await fs.writeFile(path.join(save, 'players.db'), 'test')
  const ctx = { managerRoot: base, cachePath, version: '42.23', buildId: '10', source: 'Frozen' as const, managed: true }
  const backup = async () => (await createSaveBackup(ctx, (await listSaveCenter(ctx)).saves[0].id)).path
  const first = await backup()
  await delay(12)
  const second = await backup()
  const moved: string[] = []
  let callback: (() => Promise<void>) | undefined
  const storage = createBackupSpace({ base, managerRoot: async () => base,
    snapshots: { list: async () => ({ records: [], warnings: [] }), verify: async () => { throw new Error('unexpected') } },
    check: async () => { await callback?.() }, trash: async folder => {
      assert.equal(folder, first)
      moved.push(folder)
      await fs.rename(folder, path.join(base, 'synthetic-recycle-bin'))
    } })
  const modify = (folder: string) => fs.writeFile(path.join(folder, sub, 'players.db'), 'edit')
  return { base, first, second, moved, storage, modify, onCheck(fn: () => Promise<void>) { callback = fn } }
}

test('preview protects newest backup and only recycles one verified older backup on explicit consent', async t => {
  const { base, storage, first, moved } = await fixture(t)
  const extra = path.join(base, 'save-backups', 'legacy')
  await fs.mkdir(extra)
  await fs.writeFile(path.join(extra, 'data'), '123')
  let list = await storage.scan()
  assert.equal(list.items.length, 3)
  assert.equal(list.items.find(i => i.category === 'other')?.bytes, 3)
  assert.equal(list.items.filter(i => !i.protected).length, 1)
  assert.ok(list.items[0].protected)
  await assert.rejects(storage.recycle(list.token, list.items[0].id, true))
  list = await storage.scan()
  const row = list.items.find(i => !i.protected)!
  await assert.rejects(storage.recycle(list.token, row.id, false))
  assert.deepEqual(moved, [])
  list = await storage.scan()
  await storage.recycle(list.token, row.id, true)
  assert.deepEqual(moved, [first])
  await assert.rejects(storage.recycle(list.token, row.id, true))
  assert.equal((await storage.scan()).items.length, 2)
})

test('binding added after preview blocks recycling', async t => {
  const { base, storage, first, moved } = await fixture(t)
  const list = await storage.scan()
  const pins = path.join(base, 'world-bindings')
  await fs.mkdir(pins)
  await fs.writeFile(path.join(pins, 'world.json'), JSON.stringify({ backup: first }))
  await assert.rejects(storage.recycle(list.token, list.items[1].id, true))
  assert.equal((await storage.scan()).items[1].protected, '已绑定世界')
  assert.deepEqual(moved, [])
})

test('a same-length change to the latest retained or selected copy after content validation prevents cleanup', async t => {
  for (const which of ['first', 'second'] as const) {
    const x = await fixture(t)
    const list = await x.storage.scan()
    let check = 0
    x.onCheck(async () => { if (++check === 2) await x.modify(x[which]) })
    await assert.rejects(x.storage.recycle(list.token, list.items[1].id, true))
    assert.equal(check, 2)
    assert.deepEqual(x.moved, [])
  }
})

test('取消只读统计不会返回半份结果，也使旧票据失效', async t => {
  const { storage, moved } = await fixture(t)
  const prior = await storage.scan()
  let calls = 0, notices = 0
  await assert.rejects(storage.scan({
    checkpoint: async () => { if (++calls > 5) throw Error('取消') },
    progress: p => { notices++; assert.ok(p.canControl); assert.equal(p.totalBytes, null) }
  }), /取消/)
  assert.ok(notices > 0)
  await assert.rejects(storage.recycle(prior.token, prior.items[1].id, true))
  assert.deepEqual(moved, [])
  assert.equal((await storage.scan()).items.length, prior.items.length)
})
