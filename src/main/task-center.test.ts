import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

import type { DownloadApi, DownloadTask } from '../shared/mod-download'
import type { JobProgress } from '../shared/task-center'
import type { ActionResult, MigrationRequest } from '../shared/types'
import { createTaskCenter } from './task-center'

const migration: MigrationRequest = { sourceType: 'Frozen', sourceId: 'test-library', mode: 'SafeCopy', protectSaves: true, label: 'Fixture' }
const copying: JobProgress = { phase: '复制', canControl: true, completedBytes: 4, totalBytes: 12, bytesPerSecond: 2, etaSeconds: 4 }
const success: ActionResult = { ok: true, action: 'MigrateSafe', finishedAt: new Date().toISOString(), message: 'Done', output: '' }
const offline: Pick<DownloadApi, 'list' | 'control'> = {
  list: async () => [],
  control: async () => { throw new Error('Unexpected download command') }
}

async function fixture(t: TestContext) {
  const temp = path.resolve(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp, 'pz-jobs-'))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), temp)
    assert.ok(path.basename(root).startsWith('pz-jobs-'))
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, file: path.join(root, 'task-history.json') }
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

test('history survives restart, redacts links, and isolates returned rows from mutation', async t => {
  const { root, file } = await fixture(t)
  const tasks = createTaskCenter(root, offline)
  assert.deepEqual((await tasks.list()).jobs, [])
  await tasks.run('analysis', 'ok', async () => ({ message: '已完成' }))
  await tasks.run('storage', 'failed', async () => ({ ok: false, message: '失败', output: 'https://example.invalid/data?key=secret' }))
  await tasks.run('share', 'cancel', async () => ({ canceled: true }))
  await assert.rejects(tasks.run('mod', 'throw', async () => { throw new Error('Error nxm://app/mods/1?key=secret') }), /Error/)
  const list = await tasks.list()
  list.jobs[0].title = 'tampered'
  assert.ok((await tasks.list()).jobs.every(job => job.title !== 'tampered'))
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /secret/)
  const feed = await createTaskCenter(root, offline).list()
  assert.equal(feed.warning, '')
  assert.deepEqual(Object.fromEntries(feed.jobs.map(j => [j.title, j.state])), {
    ok: 'completed', failed: 'failed', cancel: 'cancelled', throw: 'failed'
  })
  assert.ok(feed.jobs.every(j => !j.canControl && j.commands.length === 0 && j.finished))
})

test('paused migration stays in place, resumes once and refuses controls during publication', async t => {
  const { root } = await fixture(t)
  const center = createTaskCenter(root, offline)
  const started = gate(), pause = gate(), committing = gate(), finish = gate()
  const job = center.migrate(migration, root, async ctrl => {
    ctrl.progress(copying)
    started.release()
    await pause.promise
    assert.equal(await ctrl.checkpoint(), true)
    assert.equal(await ctrl.checkpoint(), false)
    ctrl.progress({ ...copying, phase: '提交', canControl: false })
    committing.release()
    await finish.promise
    return success
  })
  await started.promise
  const current = async () => (await center.list()).jobs[0]
  const { id } = await current()
  assert.deepEqual((await current()).commands, ['pause', 'cancel'])
  await center.command(id, 'pause')
  assert.equal((await current()).state, 'pausing')
  await assert.rejects(center.command(id, 'pause'))
  pause.release()
  const suspended = await current()
  assert.equal(suspended.state, 'paused')
  assert.deepEqual(suspended.commands, ['resume', 'cancel'])
  assert.equal(suspended.completedBytes, 4)
  assert.equal(suspended.etaSeconds, null)
  assert.equal(suspended.bytesPerSecond, null)
  await center.command(id, 'resume')
  await committing.promise
  assert.equal((await current()).phase, '提交')
  await assert.rejects(center.command(id, 'cancel'))
  await assert.rejects(center.command(id, 'resume'))
  finish.release()
  assert.deepEqual(await job, success)
  assert.equal((await current()).state, 'completed')
  await assert.rejects(center.command(id, 'retry'))
})

test('cancelling a paused migration wakes the worker and persists cancelled status', async t => {
  const { root } = await fixture(t)
  const center = createTaskCenter(root, offline)
  const started = gate(), pause = gate()
  const job = center.migrate(migration, root, async ctrl => {
    ctrl.progress(copying)
    started.release()
    await pause.promise
    try { await ctrl.checkpoint() }
    catch (error) { return { ...success, ok: false, output: String(error) } }
    return success
  })
  await started.promise
  const [{ id }] = (await center.list()).jobs
  await center.command(id, 'pause')
  pause.release()
  assert.equal((await center.list()).jobs[0].state, 'paused')
  await center.command(id, 'cancel')
  assert.match((await job).output, /取消/)
  const [restored] = (await createTaskCenter(root, offline).list()).jobs
  assert.equal(restored.state, 'cancelled')
  assert.deepEqual(restored.commands, [])
  assert.equal(restored.migration?.request.sourceId, migration.sourceId)
  await assert.rejects(center.command(id, 'resume'))
})

test('restart marks unfinished work interrupted and never replays it or restores live commands', async t => {
  const { root } = await fixture(t)
  const center = createTaskCenter(root, offline)
  const started = gate(), proceed = gate()
  const job = center.migrate(migration, root, async ctrl => {
    ctrl.progress(copying)
    started.release()
    await proceed.promise
    await ctrl.checkpoint()
    return success
  })
  await started.promise
  const [{ id }] = (await center.list()).jobs
  await center.command(id, 'pause')
  const reopened = createTaskCenter(root, offline)
  const [old] = (await reopened.list()).jobs
  assert.equal(old.state, 'interrupted')
  assert.equal(old.canControl, false)
  assert.deepEqual(old.commands, [])
  assert.deepEqual(old.migration, { managerRoot: root, request: migration })
  assert.equal(old.finished, null)
  await assert.rejects(reopened.command(id, 'resume'))
  await center.command(id, 'cancel')
  const cancelled = assert.rejects(job, /取消/)
  proceed.release()
  await cancelled
})

test('invalid inputs and unknown commands cannot run work', async t => {
  const { root } = await fixture(t)
  const center = createTaskCenter(root, offline)
  for (const bad of [
    { label: ' ' }, { sourceId: undefined }, { sourceId: ' ' }, { sourceType: 'Steam', sourceId: { key: 'private' } },
    { label: 'z'.repeat(4000) }, { mode: 'unknown' }, { protectSaves: 1 }
  ]) {
    await assert.rejects(center.migrate({ ...migration, ...bad } as MigrationRequest, root, async () => assert.fail('invalid migration executed')))
  }
  assert.equal((await center.list()).jobs.length, 0)
  await assert.rejects(center.command('download:unknown', 'delete' as 'cancel'), /无效/)
  await assert.rejects(center.command('unknown', 'pause'))
})

test('bounded history retains 80 latest rows without persisting download records', async t => {
  const { root, file } = await fixture(t)
  await createTaskCenter(root, offline).run('preservation', 'seed', async () => success)
  const data = JSON.parse(await fs.readFile(file, 'utf8'))
  const [seed] = data.jobs
  data.jobs = Array.from({ length: 80 }, (_, i) => ({ ...seed, id: randomUUID(), title: String(i), started: seed.started - i - 1 }))
  await fs.writeFile(file, JSON.stringify(data))
  const center = createTaskCenter(root, offline)
  await center.run('update', 'latest', async () => success)
  const { jobs } = await center.list()
  assert.equal(jobs.length, 80)
  assert.equal(jobs[0].title, 'latest')
  assert.equal(jobs.at(-1)?.title, '78')
  assert.deepEqual((await createTaskCenter(root, offline).list()).jobs, JSON.parse(JSON.stringify(jobs)))
})

test('invalid progress, duplicate ids and unbound migration data are rejected as a whole', async t => {
  const { root, file } = await fixture(t)
  await createTaskCenter(root, offline).run('analysis', 'seed', async () => true)
  const [row] = JSON.parse(await fs.readFile(file, 'utf8')).jobs
  for (const jobs of [
    [row, row], [{ ...row, totalBytes: -1 }], [{ ...row, kind: 'migration' }],
    [{ ...row, migration: { managerRoot: root, request: migration } }]
  ]) {
    const raw = JSON.stringify({ schema: 1, jobs })
    await fs.writeFile(file, raw)
    const reopened = await createTaskCenter(root, offline).list()
    assert.deepEqual(reopened.jobs, [])
    assert.match(reopened.warning, /历史/)
    assert.equal(await fs.readFile(file, 'utf8'), raw)
  }
})

test('corrupt and hard-linked history are retained unchanged while the session remains usable', async t => {
  for (const contents of ['{', '{"schema":1,"jobs":[null]}', '{"schema":1,"jobs":[]}']) {
    const { root, file } = await fixture(t)
    await fs.writeFile(file, contents)
    if (contents.includes('[]')) await fs.link(file, path.join(root, 'other'))
    const center = createTaskCenter(root, offline)
    await center.run('analysis', 'volatile', async () => success)
    const feed = await center.list()
    assert.match(feed.warning, /历史/)
    assert.equal(feed.jobs[0].title, 'volatile')
    assert.equal(await fs.readFile(file, 'utf8'), contents)
  }
})

test('download commands use manager IDs, reset stale speed, and remain out of local history', async t => {
  const { root, file } = await fixture(t)
  const calls: string[][] = []
  const task: DownloadTask = {
    id: 'fixture', name: 'sample.zip', source: 'GitHub', status: 'downloading',
    createdAt: new Date().toISOString(), received: 100, total: 600, sha256: null, error: null
  }
  const center = createTaskCenter(root, {
    list: async () => [task],
    control: async (id, action) => { calls.push([id, action]); return task }
  })
  const row = async () => (await center.list()).jobs[0]
  const initial = await row()
  assert.equal(initial.id, 'download:fixture')
  assert.deepEqual(initial.commands, ['pause', 'cancel'])
  assert.equal(initial.bytesPerSecond, null)
  await wait(510)
  task.received = 350
  const moving = await row()
  assert.ok(moving.bytesPerSecond && moving.etaSeconds && moving.etaSeconds > 0)
  await center.command(initial.id, 'pause')
  task.status = 'paused'
  assert.equal((await row()).bytesPerSecond, null)
  assert.deepEqual((await row()).commands, ['resume', 'cancel'])
  await center.command(initial.id, 'resume')
  task.status = 'failed'
  assert.deepEqual((await row()).commands, ['retry', 'cancel'])
  await center.command(initial.id, 'retry')
  await center.command(initial.id, 'cancel')
  assert.deepEqual(calls, ['pause', 'resume', 'retry', 'cancel'].map(action => [task.id, action]))
  task.status = 'verifying'
  assert.deepEqual((await row()).commands, [])
  task.status = 'completed'
  assert.equal((await row()).state, 'completed')
  task.source = 'Local'
  task.status = 'failed'
  assert.deepEqual((await row()).commands, [])
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
})

test('failed download queries surface a warning without losing local jobs', async t => {
  const { root } = await fixture(t)
  const center = createTaskCenter(root, { ...offline, list: async () => { throw new Error('offline') } })
  await center.run('analysis', 'ok', async () => true)
  const feed = await center.list()
  assert.match(feed.warning, /下载/)
  assert.equal(feed.jobs[0].state, 'completed')
  await assert.rejects(center.command('download:unknown', 'cancel'), /Unexpected/)
})

test('read-only space scan exposes cancellation without pause or a retryable migration', async t => {
  const { root } = await fixture(t)
  const tasks = createTaskCenter(root, offline)
  const start = gate(), stop = gate()
  const job = tasks.scanSpace(async ctrl => {
    ctrl.progress(copying)
    start.release()
    await stop.promise
    await ctrl.checkpoint()
  })
  await start.promise
  const [row] = (await tasks.list()).jobs
  assert.deepEqual(row.commands, ['cancel'])
  await assert.rejects(tasks.command(row.id, 'pause'))
  await tasks.command(row.id, 'cancel')
  const rejected = assert.rejects(job, /取消统计/)
  stop.release()
  await rejected
  assert.equal((await tasks.list()).jobs[0].state, 'cancelled')
})
