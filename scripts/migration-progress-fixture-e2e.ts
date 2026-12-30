import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { app } from 'electron'

import { previewMigration, type MigrationControl, type MigrationSnapshot } from '../src/main/migration-service'
import { migrateFixture } from './confirmed-migration'
import { MigrationProgress } from '../src/main/migration-progress'
import { getSnapshot, listVersions } from '../src/main/vault-service'
import type { FreezeConfig, MigrationRequest } from '../src/shared/types'
import { fixtureIdentity } from './fixture-identity.mjs'

const candidate = process.env.PZ_MIGRATION_PROGRESS_ROOT
if (!candidate || !path.isAbsolute(candidate) || existsSync(candidate)) {
  throw new Error('PZ_MIGRATION_PROGRESS_ROOT must be a new, absolute fixture path.')
}
const root = path.resolve(candidate)
const base = path.join(root, 'frozen', 'base')
const game = path.join(base, 'game')
const cache = path.join(base, 'cache')
const user = path.join(root, '.electron')
const write = async (file: string, data: string | Buffer) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function setup() {
  const config: FreezeConfig = {
    ManagerRoot: root, FreezeRoot: base, GamePath: game, CachePath: cache,
    ManifestPath: path.join(base, 'manifests'), ReportPath: path.join(base, 'reports'),
    BackupPath: path.join(base, 'backups'), StorageMode: 'FullCopy', Version: '42.21.0', BuildID: '123'
  }
  await write(path.join(base, 'metadata', 'freeze.json'), JSON.stringify(config))
  await write(path.join(game, 'projectzomboid.jar'), await fixtureIdentity())
  await write(path.join(game, 'media', 'textures', 'sample.pack'), Buffer.alloc(5 * 1024 * 1024, 34))
  await write(path.join(cache, 'Saves', 'Sandbox', 'Test', 'players.db'), Buffer.alloc(2 * 1024 * 1024, 12))
  await write(path.join(cache, 'Saves', 'Sandbox', 'Test', 'mods.txt'), 'mod = Test,')
  await write(path.join(cache, 'backup.json'), 'existing-file')
  await write(path.join(cache, 'mods', 'Test', '42', 'mod.info'), 'name=Fixture\nid=Test\n')
  const progress = new MigrationProgress()
  await progress.hashManifest(game, path.join(config.ManifestPath!, 'game.sha256.csv'), '游戏')
  await progress.hashManifest(path.join(cache, 'mods'), path.join(config.ManifestPath!, 'mods.sha256.csv'), 'MOD')
  await write(path.join(user, 'launcher-settings.json'), JSON.stringify({ managerRoot: root, activeSource: 'Frozen', activeVersionRoot: base }))
  app.setPath('userData', user)
  app.setPath('sessionData', user)
  await app.whenReady()
}

// Simulate exactly the cooperative interface used by the task center. A
// checkpoint must never arrive after the commit gate becomes non-interactive.
function controls(trigger: (event: MigrationSnapshot) => boolean, action: () => Promise<void>) {
  let pending = false
  let hit = false
  let sealed = false
  const snapshots: MigrationSnapshot[] = []
  const control: MigrationControl = {
    progress(s) {
      if (sealed) assert.equal(s.canControl, false)
      if (!s.canControl) sealed = true
      snapshots.push(s)
      if (!hit && s.canControl && trigger(s)) pending = true
    },
    async checkpoint() {
      assert.equal(sealed, false)
      if (!pending) return false
      hit = true
      pending = false
      await action()
      return true
    }
  }
  return { control, snapshots, hit: () => hit, sealed: () => sealed }
}

async function main() {
  await setup()
  const sourceId = (await listVersions()).find(v => v.freezeRoot === base)?.id
  assert(sourceId)
  const request: MigrationRequest = { sourceType: 'Frozen', sourceId, mode: 'SafeCopy', label: 'interrupted', protectSaves: true }
  const target = (await previewMigration(request)).targetPath!
  assert.equal(path.dirname(target), path.join(root, 'frozen'))
  const stage = path.join(root, '.staging', path.basename(target) + '.pzvault-stage')
  const snapshotRoot = path.join(root, 'save-backups')
  const stopBackup = controls(s => s.phase === '复制迁移前存档' && s.completedBytes > 0, async () => { throw new Error('用户已取消迁移。') })
  const partial = await migrateFixture({ ...request, label: 'backup-interrupt' }, stopBackup.control)
  assert.equal(partial.ok, false)
  assert(stopBackup.hit())
  const unfinishedBackups = await fs.readdir(snapshotRoot)
  assert.equal(unfinishedBackups.length, 1)
  assert(unfinishedBackups[0].startsWith('.pz-save-'))
  assert(!existsSync(path.join(snapshotRoot, unfinishedBackups[0], 'backup.json')))
  const prior = controls(s => s.phase === '提交前复核', async () => { throw new Error('用户已取消迁移。') })
  const cancelled = await migrateFixture(request, prior.control)
  assert(prior.hit())
  assert.equal(cancelled.ok, false)
  assert.equal(prior.sealed(), false)
  assert.match(cancelled.output, /已取消/)
  assert(!existsSync(target) && !existsSync(stage))
  assert.equal((await getSnapshot()).config?.FreezeRoot, base)

  // Reconstitute the non-published tree a killed process would leave. A
  // matching stage marker alone must never entitle stale data to be reused.
  const archived = path.join(root, 'incomplete')
  const completed = (await fs.readdir(snapshotRoot)).filter(name => !name.startsWith('.'))
  assert.equal(completed.length, 1)
  assert.equal(await fs.readFile(path.join(snapshotRoot, completed[0], 'root-config', 'backup.json'), 'utf8'), 'existing-file')
  assert.equal(JSON.parse(await fs.readFile(path.join(snapshotRoot, completed[0], 'backup.json'), 'utf8')).schemaVersion, 1)
  const dirs = (await fs.readdir(archived)).filter(name => name.startsWith(path.basename(target)))
  assert.equal(dirs.length, 1)
  await fs.rename(path.join(archived, dirs[0]), stage)
  const asset = path.join('game', 'media', 'textures', 'sample.pack')
  const oldAsset = await fs.stat(path.join(stage, asset), { bigint: true })
  const jar = path.join('game', 'projectzomboid.jar')
  const tampered = await fs.readFile(path.join(stage, jar))
  tampered[0] ^= 255
  await write(path.join(stage, jar), tampered)
  const player = path.join('cache', 'Saves', 'Sandbox', 'Test', 'players.db')
  await write(path.join(stage, player), 'untrusted old save')
  const retry = controls(s => s.phase === '核验中断前的游戏资源' && s.completedBytes > 0, async () => {
    assert(!existsSync(target))
    await wait(30)
  })
  const resumed = await migrateFixture(request, retry.control)
  assert.equal(resumed.ok, true, resumed.output)
  assert.ok(retry.hit() && retry.sealed())
  assert.match(resumed.output, /已核验并复用.*1 个/)
  assert.equal((await fs.stat(path.join(target, asset), { bigint: true })).ino, oldAsset.ino)
  for (const file of [jar, player, asset]) {
    assert.deepEqual(await fs.readFile(path.join(target, file)), await fs.readFile(path.join(base, file)))
    assert.equal((await fs.stat(path.join(target, file))).nlink, 1)
  }

  // The final pause must cover the stage itself, launcher-generated files
  // and directories as well as the copied payload. Retain unexpected data.
  for (const [mode, file, reason] of [
    ['SafeCopy', 'unregistered.txt', /未登记文件/],
    ['FastLink', path.join('backups', 'unregistered.txt'), /未登记文件/],
    ['FastLink', path.join('reports', 'quick-migration-analysis.json'), /文件发生变化/]
  ] as const) {
    const probe = { ...request, mode, label: 'check-' + file, protectSaves: false }
    const destination = (await previewMigration(probe)).targetPath!
    const folder = path.join(root, '.staging', path.basename(destination) + '.pzvault-stage')
    const changed = controls(s => s.phase === '提交前复核', async () => {
      await fs.appendFile(path.join(folder, file), 'added while paused')
    })
    const rejected = await migrateFixture(probe, changed.control)
    assert(changed.hit() && !changed.sealed())
    assert.equal(rejected.ok, false)
    assert.match(rejected.output, reason)
    assert(!existsSync(destination))
    assert.equal((await getSnapshot()).config?.FreezeRoot, target)
    const [saved] = (await fs.readdir(archived)).filter(name => name.startsWith(path.basename(destination)))
    assert.match(await fs.readFile(path.join(archived, saved, file), 'utf8'), /added while paused$/)
  }
  for (const mode of ['SafeCopy', 'FastLink'] as const) {
    const unchanged = controls(s => s.phase === '提交前复核', async () => { await wait(10) })
    const committed = await migrateFixture({ ...request, mode, label: 'unchanged-' + mode, protectSaves: false }, unchanged.control)
    assert.equal(committed.ok, true, committed.output)
    assert(unchanged.hit() && unchanged.sealed())
  }

  for (const mode of ['FastLink', 'Deduplicate'] as const) {
    const phase = mode === 'FastLink' ? '复制薄版存档与配置' : '复制游戏文件'
    const run = controls(s => s.phase === phase && s.completedBytes > 0 && !!s.totalBytes && s.completedBytes < s.totalBytes, async () => {
      const previous = (await getSnapshot()).config?.FreezeRoot
      await wait(50)
      assert.equal((await getSnapshot()).config?.FreezeRoot, previous)
    })
    const result = await migrateFixture({ ...request, mode, label: mode, protectSaves: false }, run.control)
    assert.equal(result.ok, true, result.output)
    assert(run.hit() && run.sealed())
    const complete = run.snapshots.find(s => s.phase === phase && s.totalBytes === s.completedBytes && s.completedBytes > 0)
    assert(complete && complete.etaSeconds === 0 && complete.bytesPerSecond)
    const config = (await getSnapshot()).config!
    assert.equal(config.StorageMode, mode === 'FastLink' ? 'ThinReference' : 'Deduplicated')
    assert.equal((await fs.stat(path.join(config.FreezeRoot, player))).nlink, 1)
  }
  console.log('MIGRATION_PROGRESS_E2E=' + JSON.stringify({
    root, pendingBackupHidden: true, backupNameCollisionProtected: true, unpublishedCancellation: true, copyResumed: true, staleJarAndSaveRejected: true,
    verifiedFilesReused: 1, deduplicated: true, thin: true, commitLocked: true,
    unexpectedStageEntriesRejected: true, changedReportRejected: true, unchangedFinalPauseResumed: true
  }))
}

main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
