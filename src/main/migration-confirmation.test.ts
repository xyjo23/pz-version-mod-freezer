import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { MigrationRequest } from '../shared/types'
import { checkConfirmation, consumeConfirmation, invalidateMigrationPreviews, issueConfirmation, type Inspection } from './migration-confirmation'

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-confirm-'))
  t.after(async () => {
    invalidateMigrationPreviews()
    await fs.rm(root, { recursive: true, force: true })
  })
  const sourcePath = path.join(root, 'version')
  const manager = path.join(root, 'vault')
  const frozen = path.join(manager, 'frozen')
  const targetPath = path.join(frozen, 'copy')
  const cache = path.join(sourcePath, 'cache')
  const metadata = path.join(sourcePath, 'metadata', 'freeze.json')
  for (const dir of [path.dirname(metadata), cache, path.join(sourcePath, 'game'), frozen]) await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(metadata, '{"Version":"42.23.0"}')
  const request: MigrationRequest = { sourceType: 'Frozen', sourceId: 'home', label: 'copy', mode: 'SafeCopy', protectSaves: false }
  const preview: Inspection = { canRun: true, sourcePath, sourceLabel: 'home', targetPath, warnings: [], steps: [], mode: request.mode }
  const confirm = async () => {
    const token = await issueConfirmation(request, preview)
    assert(token)
    return { ...request, confirmationToken: token }
  }
  return { request, preview, manager, cache, frozen, metadata, confirm }
}

test('migration confirmation is single use and cannot be transferred to different parameters', async t => {
  const { request, preview, confirm } = await fixture(t)
  assert.equal(await issueConfirmation(request, { ...preview, canRun: false }), undefined)
  assert.throws(() => consumeConfirmation({ ...request, confirmationToken: '' }), /重新预检/)
  const edits: Partial<MigrationRequest>[] = [
    { sourceId: 'other' }, { sourceType: 'Steam' }, { mode: 'FastLink' }, { mode: 'Deduplicate' }, { label: 'other' }, { protectSaves: true }
  ]
  for (const edit of edits) {
    const approved = await confirm()
    assert.throws(() => consumeConfirmation({ ...approved, ...edit }), /发生变化/)
    assert.throws(() => consumeConfirmation(approved), /已使用/)
  }
  const approved = await confirm()
  consumeConfirmation(approved)
  assert.throws(() => consumeConfirmation(approved), /已使用/)
  const stale = await confirm()
  invalidateMigrationPreviews()
  assert.throws(() => consumeConfirmation(stale), /重新预检/)
})

test('migration preview expires at ten minutes and rejects clock rollback', async t => {
  const { confirm } = await fixture(t)
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const first = await confirm()
  clock += 599_999
  consumeConfirmation(first)
  const second = await confirm()
  clock += 600_000
  assert.throws(() => consumeConfirmation(second), /已过期/)
  const third = await confirm()
  clock--
  assert.throws(() => consumeConfirmation(third), /已过期/)
})

test('migration rechecks required space while allowing unrelated changes in free space', async t => {
  const { request, preview, manager } = await fixture(t)
  const space = { requiredBytes: 4096, reserveBytes: 512, availableBytes: 8192, sufficient: true }
  const token = await issueConfirmation(request, { ...preview, space })
  assert(token)
  const ticket = consumeConfirmation({ ...request, confirmationToken: token })
  await checkConfirmation(ticket, { ...preview, space: { ...space, availableBytes: 8191 } }, manager)
  await assert.rejects(checkConfirmation(ticket, { ...preview, space: { ...space, requiredBytes: 4097 } }, manager), /发生变化/)
})

test('migration check binds absolute destination, sources, metadata and both directory identities', async t => {
  const { preview, manager, cache, frozen, metadata, confirm } = await fixture(t)
  const ticket = consumeConfirmation(await confirm())
  await checkConfirmation(ticket, preview, manager)
  await assert.rejects(checkConfirmation(ticket, { ...preview, targetPath: path.join(frozen, 'other') }, manager), /发生变化/)
  await assert.rejects(checkConfirmation(ticket, preview, manager + '-other'), /发生变化/)
  for (const dir of [cache, frozen, manager]) {
    const current = consumeConfirmation(await confirm())
    await fs.rename(dir, dir + '.old')
    await fs.mkdir(dir)
    if (dir === manager) await fs.rename(path.join(dir + '.old', 'frozen'), frozen)
    await assert.rejects(checkConfirmation(current, preview, manager), /发生变化/)
  }
  const before = consumeConfirmation(await confirm())
  await fs.writeFile(metadata, '{"Version":"42.23.1"}')
  await assert.rejects(checkConfirmation(before, preview, manager), /发生变化/)
})
