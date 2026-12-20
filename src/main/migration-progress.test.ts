import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { MigrationProgress, type MigrationControl, type MigrationSnapshot } from './migration-progress'

const block = Buffer.alloc(4 * 1024 * 1024 + 273, 12)
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex').toUpperCase()

async function fixture(t: TestContext) {
  const temp = path.resolve(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp, 'pz-transfer-'))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), temp)
    assert.ok(path.basename(root).startsWith('pz-transfer-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  const source = path.join(root, 'source')
  const dest = path.join(root, 'target')
  const manifest = path.join(root, 'manifests', 'game.sha256.csv')
  const file = 'projectzomboid.jar'
  await fs.mkdir(source)
  await fs.writeFile(path.join(source, file), block)
  return { source, dest, root, manifest, file }
}

function interrupt(work: () => Promise<void>) {
  const events: MigrationSnapshot[] = []
  let suspend = false
  let hit = false
  const control: MigrationControl = {
    progress(p) {
      events.push(p)
      if (!hit && p.completedBytes > 0 && p.totalBytes && p.completedBytes < p.totalBytes) suspend = true
    },
    async checkpoint() {
      if (!suspend) return false
      hit = true
      suspend = false
      await work()
      return true
    }
  }
  return { events, progress: new MigrationProgress(control), paused: () => hit }
}

test('copy pauses inside a large file and resumes at the exact offset with phase speed and ETA', async t => {
  const { source, dest, file } = await fixture(t)
  const target = path.join(dest, file)
  const run = interrupt(async () => {
    const before = await fs.stat(target)
    assert.ok(before.size > 0 && before.size < block.length)
    await delay(35)
    assert.equal((await fs.stat(target)).size, before.size)
  })
  await run.progress.copyTree(source, dest, 'fixture')
  assert.ok(run.paused())
  assert.deepEqual(await fs.readFile(target), block)
  assert.notEqual((await fs.stat(target, { bigint: true })).ino, (await fs.stat(path.join(source, file), { bigint: true })).ino)
  const events = run.events.filter(event => event.phase === '复制fixture')
  assert.equal(events[0].completedBytes, 0)
  assert.equal(events.at(-1)?.completedBytes, block.length)
  assert.equal(events.at(-1)?.totalBytes, block.length)
  assert.equal(events.at(-1)?.etaSeconds, 0)
  assert.ok(events.some(e => e.bytesPerSecond && e.etaSeconds && e.etaSeconds > 0))
})

test('pausing a manifest keeps the published file unchanged and resumes the same hash', async t => {
  const { source, manifest, file } = await fixture(t)
  await fs.mkdir(path.dirname(manifest))
  await fs.writeFile(manifest, 'old')
  const run = interrupt(async () => { assert.equal(await fs.readFile(manifest, 'utf8'), 'old') })
  assert.equal(await run.progress.hashManifest(source, manifest, '游戏'), 1)
  assert.ok(run.paused())
  assert.equal(await fs.readFile(manifest, 'utf8'), '\uFEFF"RelativePath","Length","SHA256"\r\n"' + file + '","' + block.length + '","' + hash(block) + '"\r\n')
})

test('cancelling a hash closes the stream and leaves no published manifest', async t => {
  const { source, file, manifest } = await fixture(t)
  const run = interrupt(async () => { throw new Error('cancel') })
  await assert.rejects(run.progress.hashManifest(source, manifest, '游戏'), /cancel/)
  await assert.rejects(fs.stat(manifest), { code: 'ENOENT' })
  await fs.rename(path.join(source, file), path.join(source, file + '.moved'))
})

test('resume detects changes to either the active source or the partially written target', async t => {
  for (const kind of ['source', 'destination']) {
    const { source, dest, file } = await fixture(t)
    const run = interrupt(async () => fs.appendFile(path.join(kind === 'source' ? source : dest, file), 'drift'))
    await assert.rejects(run.progress.copyTree(source, dest, '游戏'), /暂停期间/)
  }
})

test('an unexpected file added while paused cannot be published as part of the migration', async t => {
  const { source, dest } = await fixture(t)
  const run = interrupt(async () => fs.writeFile(path.join(dest, 'added.dll'), 'extra data'))
  await assert.rejects(run.progress.copyTree(source, dest, '游戏'), /未登记文件/)
  assert.equal(await fs.readFile(path.join(dest, 'added.dll'), 'utf8'), 'extra data')
})

test('an independent copy becoming a hard link during a final pause is rejected', async t => {
  const { source, dest, root, file } = await fixture(t)
  const other = path.join(root, 'other')
  let paused = false
  const progress = new MigrationProgress({
    progress: () => {},
    async checkpoint() {
      if (!paused) return false
      paused = false
      await fs.link(path.join(dest, file), other)
      return true
    }
  })
  await progress.copyTree(source, dest, '游戏')
  paused = true
  await assert.rejects(progress.checkpoint(), /暂停期间文件发生变化/)
  assert.deepEqual(await fs.readFile(other), block)
})

test('generated manifests and workshop directories are covered at a final pause', async t => {
  const { source, dest } = await fixture(t)
  const manifests = path.join(dest, 'manifests')
  const manifest = path.join(manifests, 'game.sha256.csv')
  let action: (() => Promise<void>) | undefined
  const progress = new MigrationProgress({
    progress: () => {},
    async checkpoint() {
      const work = action
      if (!work) return false
      action = undefined
      await work()
      return true
    }
  })
  await progress.prepareDirectory(dest)
  await progress.prepareDirectory(path.join(dest, 'cache'))
  await progress.copyTree(source, path.join(dest, 'cache', 'mods', 'Fixture'), '工坊 MOD')
  await progress.prepareDirectory(manifests)
  await progress.hashManifest(source, manifest, '游戏')
  action = async () => {}
  await progress.checkpoint()
  action = () => fs.appendFile(manifest, 'extra')
  await assert.rejects(progress.checkpoint(), /暂停期间文件发生变化/)
  assert.match(await fs.readFile(manifest, 'utf8'), /extra$/)
})

test('interrupted copies only reuse independently verified static resources', async t => {
  const { source, root, dest, file } = await fixture(t)
  const prior = path.join(root, 'old-game')
  for (const dir of [source, prior]) {
    await fs.mkdir(path.join(dir, 'media', 'mods'), { recursive: true })
    await fs.writeFile(path.join(dir, file), block)
    await fs.writeFile(path.join(dir, 'media', 'mods', 'player.png'), 'same')
    await fs.writeFile(path.join(dir, 'media', 'changed.png'), dir === source ? 'good' : 'evil')
    await fs.writeFile(path.join(dir, 'media', 'shared.png'), 'linked')
  }
  await fs.link(path.join(prior, 'media', 'shared.png'), path.join(root, 'not-ours'))
  const oldJar = await fs.stat(path.join(prior, file), { bigint: true })
  const progress = new MigrationProgress()
  await progress.copyTree(source, dest, '游戏', { oldGame: prior })
  assert.equal(progress.reusedFiles, 1)
  assert.equal(progress.reusedBytes, block.length)
  assert.equal((await fs.stat(path.join(dest, file), { bigint: true })).ino, oldJar.ino)
  assert.equal(await fs.readFile(path.join(dest, 'media', 'changed.png'), 'utf8'), 'good')
  assert.equal(await fs.readFile(path.join(prior, 'media', 'changed.png'), 'utf8'), 'evil')
  assert.equal(await fs.readFile(path.join(prior, 'media', 'mods', 'player.png'), 'utf8'), 'same')
  assert.equal((await fs.stat(path.join(dest, 'media', 'shared.png'))).nlink, 1)
  assert.equal((await fs.stat(path.join(root, 'not-ours'))).nlink, 2)
})

test('tree copy refuses directory redirection and never overwrites a pre-existing target', async t => {
  const { root, source, dest, file } = await fixture(t)
  const progress = new MigrationProgress()
  await fs.mkdir(dest)
  await fs.writeFile(path.join(dest, file), 'untouched')
  await assert.rejects(progress.copyTree(source, dest, '游戏'))
  assert.equal(await fs.readFile(path.join(dest, file), 'utf8'), 'untouched')
  await fs.symlink(dest, path.join(source, 'linked'), 'junction')
  const second = path.join(root, 'second')
  await assert.rejects(progress.copyTree(source, second, '游戏'), /链接|联接/)
  await assert.rejects(fs.stat(second), { code: 'ENOENT' })
})
