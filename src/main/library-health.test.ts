import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { preferenceStore } from '../renderer/src/preferences'
import { countModInventory } from '../shared/mod-inventory'
import type { GameSession } from '../shared/game-session'
import { diagnosticSummary } from './diagnostic-summary'
import { recoveryIndex, volumeCapacity } from './library-health'
import { exceedsImportLimits } from './save-zip'
import { sha } from './incremental-files'
import { discoverLocalMods, modInventoryCounts } from './mod-resolver'

async function temp(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-health-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.match(path.basename(root), /^vault-health-/)
    await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

test('unavailable preferences fall back without overwriting an unreadable disk setting', async () => {
  let disabled = true, writes = 0, notices = 0
  const prefs = preferenceStore(() => ({
    getItem() { if (disabled) throw new Error(); return 'prior' },
    setItem() { writes++; throw new Error('quota') }
  }))
  const unsubscribe = prefs.subscribe(() => notices++)
  assert.equal(prefs.getItem('seen'), null)
  assert.equal(prefs.setItem('seen', '1'), false)
  assert.equal(writes, 0)
  disabled = false
  assert.equal(prefs.setItem('radar', '1'), false)
  assert.equal(prefs.getItem('radar'), '1')
  assert.equal(prefs.getItem('seen'), '1')
  assert.equal(prefs.getItem('unrelated'), 'prior')
  await Promise.resolve()
  assert.equal(writes, 1)
  assert.equal(notices, 1)
  unsubscribe()
})

test('two MODs, empty directory and repeated ID remain distinct inventory facts', async t => {
  const root = await temp(t)
  for (const name of ['A', 'B', 'empty']) {
    const dir = path.join(root, name, '42')
    await fs.mkdir(dir, { recursive: true })
    if (name !== 'empty') await fs.writeFile(path.join(dir, 'mod.info'), 'name=' + name + '\nid=' + name)
  }
  assert.deepEqual(modInventoryCounts(await discoverLocalMods(root, '42.23.0')),
    { EffectiveModCount: 2, UnresolvedModCount: 1 })
  assert.deepEqual(countModInventory([{modId:'A'}, {modId:'A'}, {modId:null}]),
    { identified: 1, unresolved: 1, duplicate: 1 })
})

test('recovery hints preserve markers, cover all routes and reject a changed manager', async t => {
  const manager = await temp(t)
  const version = path.join(manager, 'frozen', 'sample')
  const put = async (file: string, data = 'preserve') => {
    const name = path.join(version, file)
    await fs.mkdir(path.dirname(name), { recursive: true })
    await fs.writeFile(name, data)
  }
  for (const marker of ['reports/mod-packages/pending.json','reports/zombiebuddy/pending.json','metadata/thin-maintenance-pending.json',
    'metadata/dedup-pending.json','reports/game-repair/pending.json','reports/mod-repair/pending.json']) await put(marker)
  const id = 'a'.repeat(36)
  await put('reports/incremental/latest', id)
  const transaction = { id, status: 'RollingBack' }
  await put('reports/incremental/' + id + '/receipt.json', JSON.stringify({ transaction, digest: sha(JSON.stringify(transaction)) }))
  await fs.mkdir(path.join(manager, '.staging', 'partial'), {recursive: true})
  const before = await fs.readdir(manager, { recursive: true })
  const snapshots = async () => ['.personal-staging-test', 'save-backups/.pz-save-test'].map(p => ({ path: path.join(manager, p), reason: 'test' }))
  const feed = async () => ({ jobs: [], warning: '' })
  const result = await recoveryIndex(async () => manager, snapshots, feed)
  assert.deepEqual([...new Set(result.hints.map(h => h.route))].sort(), ['care','dedup','increment','mod-repair','personal','repair','saves','tasks'])
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(await fs.readdir(manager, {recursive: true}), before)
  assert.equal(await fs.readFile(path.join(version, 'reports/mod-packages/pending.json'), 'utf8'), 'preserve')
  assert.ok((await volumeCapacity(manager)).free > 0)
  let n = 0
  await assert.rejects(recoveryIndex(async () => n++ ? version : manager, snapshots, feed), /切换/)
  await put('reports/incremental/latest', '../unsafe')
  assert.match((await recoveryIndex(async () => manager, snapshots, feed)).hints.find(h => h.route === 'increment')!.detail, /无法验证/)
})

test('diagnostic output includes no user-controlled free text or ID', () => {
  const privateText = 'TEST-PRIVATE-PATH'
  const s = { id: privateText, source: 'Frozen', version: privateText, status: 'crash', summary: privateText,
    evidence: [{ kind: 'lua', message: privateText, count: 7, modId: privateText }], exitCode: 1, modIds: [privateText],
    backupNote: privateText, limitations: [privateText], suggestion: privateText } as GameSession
  const summary = diagnosticSummary('0.49.0-preview.1', s, {jobs: [], warning: privateText})
  assert.doesNotMatch(summary, /PRIVATE/)
  assert.match(summary, /lua 7/)
  assert.match(summary, /0.49.0-preview.1/)
})

test('archive import size and ratio are enforced at the exact limits', () => {
  const mib = 1024 ** 2
  assert.equal(exceedsImportLimits(64 * 1024 * mib, 64 * 1024 * mib), false)
  assert.equal(exceedsImportLimits(1, 64 * 1024 * mib + 1), true)
  assert.equal(exceedsImportLimits(256 * mib, 1), false)
  assert.equal(exceedsImportLimits(300 * mib, mib), false)
  assert.equal(exceedsImportLimits(300 * mib + 1, mib), true)
})
