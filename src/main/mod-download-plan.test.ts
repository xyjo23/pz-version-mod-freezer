import assert from 'node:assert/strict'
import test from 'node:test'
import type { DownloadEntry, DownloadTask } from '../shared/mod-download'
import { reviewBatch, reviewUpdate, selectWithDependencies, updateQuery } from '../shared/mod-download-plan'
import type { ManagedMod, PackageItem } from '../shared/mod-package'

const task: DownloadTask = {
  id: 'fixture', source: 'GitHub', repository: 'author/project', repositoryId: '11', assetId: '22',
  name: 'archive.zip', version: 'v1.2.0', status: 'completed', received: 10, total: 10,
  sha256: 'A'.repeat(64), error: null, createdAt: '2026-01-01'
}
const same: DownloadEntry = {
  id: 'foo', source: 'GitHub', title: 'archive.zip', detail: '', page: '', bytes: 10, version: 'v1.2.0',
  repositoryId: '11', assetId: '22', canDownload: true, candidate: true, upstreamSha256: task.sha256!
}
const mod = (id: string, item = task): ManagedMod => ({
  id, task: item, name: 'Demo', modId: 'demo', directory: 'demo', files: 1, bytes: 10, installedAt: '', previous: null
})

test('updates use exact source identities and distinguish metadata drift, new versions and other variants', () => {
  assert.deepEqual(updateQuery(task), { source: 'GitHub', value: 'author/project' })
  for (const invalid of ['a/..', 'https://example', 'a/b?token=c', 'a\\b', 'a/./b']) assert.equal(updateQuery({ ...task, repository: invalid }), null)
  assert.equal(updateQuery({ ...task, source: 'Local' }), null)
  assert.equal(reviewUpdate(task, [same]).state, 'same')
  assert.equal(reviewUpdate(task, []).state, 'unknown')
  assert.throws(() => reviewUpdate(task, [{ ...same, repositoryId: '55' }]))
  assert.throws(() => reviewUpdate(task, [{ ...same, source: 'Nexus' }]))
  for (const change of [{ bytes: 11 }, { version: 'v1.2.1' }, { upstreamSha256: 'F'.repeat(64) }]) {
    assert.equal(reviewUpdate(task, [{ ...same, ...change }]).state, 'check')
  }
  const newer = { ...same, assetId: '44', version: '1.10' }
  assert.equal(reviewUpdate(task, [newer]).state, 'candidate')
  for (const version of ['1.2', '1.2.0.0', '1.1', '2.1-beta', 'latest', '2026.12-preview']) {
    assert.equal(reviewUpdate(task, [{ ...newer, version }]).state, 'check')
  }
  const nexus = { ...task, source: 'Nexus' as const, repository: 'projectzomboid' }
  const addon = { ...newer, source: 'Nexus' as const, candidate: false }
  assert.deepEqual(updateQuery(nexus), { source: 'Nexus', value: '11' })
  assert.equal(reviewUpdate(nexus, [addon]).state, 'check')
  assert.equal(reviewUpdate(nexus, [{ ...addon, candidate: true, canDownload: false }]).state, 'candidate')
})

test('batch checks deduplicate projects, avoid local tasks, bound requests and tolerate an offline project', async () => {
  const mods = [mod('local', { ...task, source: 'Local' }), mod('a'), mod('b'), mod('mismatch', { ...task, repositoryId: '30' })]
  for (let i = 0; i < 13; i++) mods.push(mod(String(i), { ...task, repository: 'other/repo' + i }))
  let requests = 0
  const search = async () => {
    if (++requests === 2) throw new Error('offline')
    return [same]
  }
  const first = await reviewBatch(mods, 0, search)
  assert.equal(first.total, 14)
  assert.equal(requests, 12)
  assert.equal(first.reviews.local, undefined)
  assert.equal(first.reviews.a.state, 'same')
  assert.equal(first.reviews.b.state, 'same')
  assert.equal(first.reviews.mismatch.state, 'unknown')
  assert.equal(first.reviews['0'].state, 'unknown')
  const second = await reviewBatch(mods, first.checked, search)
  assert.equal(second.checked, first.total)
  assert.equal(requests, 14)
})

test('ZIP dependency selection is recursive, cycle-safe, excludes updates and blocked entries', () => {
  const item = (id: string, deps: string[]): PackageItem => ({
    id, name: id, modId: id, requires: deps, bundled: deps, missing: [], blocker: null, update: null, files: 1, bytes: 1
  })
  const items = [item('demo', ['a', 'b', 'c']), item('a', ['d']), item('d', ['a']),
    { ...item('b', []), blocker: 'no' }, { ...item('c', []), update: mod('foo') }]
  assert.deepEqual(selectWithDependencies(items, [], 'demo'), ['demo', 'a', 'd'])
  assert.deepEqual(selectWithDependencies(items, [], 'b'), [])
})
