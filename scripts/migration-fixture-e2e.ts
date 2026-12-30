import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import { executeMigration, previewMigration } from '../src/main/migration-service'
import { activateVersion, getSnapshot, listVersions, runAction } from '../src/main/vault-service'
import type { FreezeConfig, MigrationRequest } from '../src/shared/types'
import { holdExclusiveFileLock } from './file-lock'

const testRoot = process.env.PZ_MIGRATION_E2E_ROOT
if (!testRoot) throw new Error('PZ_MIGRATION_E2E_ROOT is required.')
if (existsSync(testRoot)) throw new Error(`Refusing to reuse an existing migration test root: ${testRoot}`)

const write = async (filePath: string, contents: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, contents, 'utf8')
}

const main = async (): Promise<void> => {
  const baseRoot = path.join(testRoot, 'frozen', 'round2-base')
  const baseGame = path.join(baseRoot, 'game')
  const baseCache = path.join(baseRoot, 'cache')
  const userData = path.join(testRoot, '.launcher-user-data')
  await write(path.join(baseGame, 'media', 'base.txt'), 'immutable game fixture')
  await write(path.join(baseCache, 'version.txt'), '42.22.2')
  await write(path.join(baseCache, 'options.ini'), 'fullscreen=true')
  await write(path.join(baseCache, 'Saves', 'Sandbox', 'Round2', 'mods.txt'), 'mod = Mod.A,')
  await write(path.join(baseCache, 'mods', 'A', 'common', 'mod.info'), 'name=A\nid=Mod.A\nrequire=Mod.B')
  await write(path.join(baseCache, 'mods', 'A', 'common', 'media', 'a.lua'), 'return "a"')
  await write(path.join(baseCache, 'mods', 'B', 'common', 'mod.info'), 'name=B\nid=Mod.B')
  await write(path.join(baseCache, 'mods', 'B', 'common', 'media', 'b.lua'), 'return "b"')

  const baseConfig: FreezeConfig = {
    ManagerRoot: testRoot,
    FreezeRoot: baseRoot,
    GamePath: baseGame,
    CachePath: baseCache,
    ManifestPath: path.join(baseRoot, 'manifests'),
    ReportPath: path.join(baseRoot, 'reports'),
    BackupPath: path.join(baseRoot, 'backups'),
    Version: '42.22.2',
    BuildID: 'fixture-26486631',
    DisplayName: 'Round 2 fixture base',
    Created: new Date().toISOString(),
    StorageMode: 'FullCopy',
    ShareInstallStatus: 'Verified',
    SharePackageID: '00000000-0000-4000-8000-000000000099',
    SharePackageDigest: 'A'.repeat(64),
    LaunchArguments: ['-nosteam', '-cachedir=E:\\obsolete-cache']
  }
  await write(path.join(baseRoot, 'metadata', 'freeze.json'), JSON.stringify(baseConfig, null, 2))
  await write(path.join(userData, 'launcher-settings.json'), JSON.stringify({ managerRoot: testRoot, activeSource: 'Frozen', activeVersionRoot: baseRoot }, null, 2))

  app.setPath('userData', userData)
  await app.whenReady()

  const baseVersion = (await listVersions()).find((version) => path.resolve(version.freezeRoot) === path.resolve(baseRoot))
  assert(baseVersion, 'Fixture base was not registered.')
  const original = path.join(baseRoot, 'metadata', 'freeze.json')
  await write(original, JSON.stringify({ ...baseConfig, ShareInstallStatus: 'Quarantined' }))
  for (const mode of ['SafeCopy', 'FastLink', 'Deduplicate'] as const) {
    const invalid: MigrationRequest = { sourceType: 'Frozen', sourceId: baseVersion.id, mode, label: 'Reject quarantine', protectSaves: false }
    assert.equal((await previewMigration(invalid)).canRun, false)
    assert.equal((await executeMigration({ ...invalid, confirmationToken: '' })).ok, false)
  }
  await write(original, JSON.stringify(baseConfig, null, 2))
  const pending = path.join(baseRoot, 'metadata', 'dedup-pending.json')
  await write(pending, '{}')
  const before = await fs.readFile(original)
  await assert.rejects(activateVersion(baseVersion.id), /去重/)
  assert.deepEqual(await fs.readFile(original), before)
  await fs.unlink(pending)
  console.log('Migration rejected all three quarantined modes and pending activation.')
  process.env.PZ_MIGRATION_TEST_AVAILABLE_BYTES = '1'
  const diskFullRequest: MigrationRequest = { sourceType: 'Frozen', sourceId: baseVersion.id, mode: 'SafeCopy', label: 'Round6 Disk Full', protectSaves: false }
  const diskFullPreview = await previewMigration(diskFullRequest)
  delete process.env.PZ_MIGRATION_TEST_AVAILABLE_BYTES
  assert.equal(diskFullPreview.canRun, false)
  assert.equal(diskFullPreview.space?.sufficient, false)
  assert(diskFullPreview.warnings.some((warning) => warning.includes('空间不足')))
  assert(diskFullPreview.targetPath && !existsSync(diskFullPreview.targetPath))

  // A completed estimate must not poison later previews for up to a minute.
  // The old ticket must still be rejected if the source changes after it.
  const sizeCheck = { ...diskFullRequest, label: 'Recount on refresh' }
  const oldPreview = await previewMigration(sizeCheck)
  assert(oldPreview.confirmationToken && oldPreview.space)
  const extraFile = path.join(baseRoot, 'cache', 'recount.txt')
  await write(extraFile, 'updated')
  const refreshed = await previewMigration(sizeCheck)
  assert.equal(refreshed.space?.requiredBytes, oldPreview.space.requiredBytes + 7, 'fresh preview reused stale size')
  const changed = await executeMigration({ ...sizeCheck, confirmationToken: oldPreview.confirmationToken })
  assert.equal(changed.ok, false)
  assert.match(changed.output, /重新预检/)
  assert(oldPreview.targetPath && !existsSync(oldPreview.targetPath))
  await fs.unlink(extraFile)
  assert.equal((await previewMigration(sizeCheck)).space?.requiredBytes, oldPreview.space.requiredBytes)
  console.log('MIGRATION_SIZE_REFRESH_PASS')
  const lockedRequest: MigrationRequest = { sourceType: 'Frozen', sourceId: baseVersion.id, mode: 'SafeCopy', label: 'Round5 Locked Source', protectSaves: false }
  const outside = path.join(testRoot, 'unrelated-library')
  await write(path.join(outside, 'marker'), 'untouched')
  for (const part of ['.staging', 'incomplete', 'save-backups']) {
    const preview = await previewMigration(lockedRequest)
    assert(preview.confirmationToken)
    const link = path.join(testRoot, part)
    await fs.symlink(outside, link, 'junction')
    try {
      const result = await executeMigration({ ...lockedRequest, confirmationToken: preview.confirmationToken })
      assert.equal(result.ok, false)
      assert.match(result.output, /联接|重定向|链接/)
      assert.deepEqual(await fs.readdir(outside), ['marker'])
    } finally { await fs.unlink(link) }
  }
  console.log('Migration rejected redirected staging, archive and backup directories.')
  const lockedPreview = await previewMigration(lockedRequest)
  assert.equal(lockedPreview.canRun, true, lockedPreview.warnings.join(' | '))
  const exclusiveLock = await holdExclusiveFileLock(path.join(baseGame, 'media', 'base.txt'))
  let lockedSourceBlocked = false
  try {
    const lockedResult = await executeMigration({ ...lockedRequest, confirmationToken: lockedPreview.confirmationToken! })
    assert.equal(lockedResult.ok, false)
    assert.match(lockedResult.output, /Robocopy failed|未完成数据已移入诊断目录/)
    assert(lockedPreview.targetPath && !existsSync(lockedPreview.targetPath), 'Failed migration exposed a partial final version.')
    assert((await fs.readdir(path.join(testRoot, 'incomplete'))).length > 0, 'Failed migration did not preserve its partial data for diagnosis.')
    lockedSourceBlocked = true
  } finally {
    await exclusiveLock.release()
  }
  const staleCache = path.join(testRoot, 'unrelated-cache')
  await write(path.join(staleCache, 'unrelated.txt'), 'must not copy')
  await write(original, JSON.stringify({ ...baseConfig, CachePath: staleCache, GamePath: staleCache }))
  const safeRequest: MigrationRequest = { sourceType: 'Frozen', sourceId: baseVersion.id, mode: 'SafeCopy', label: 'Round2 Full', protectSaves: true }
  const safePreview = await previewMigration(safeRequest)
  assert.equal(safePreview.canRun, true, safePreview.warnings.join(' | '))
  const interruptedStage = path.join(testRoot, '.staging', `${path.basename(safePreview.targetPath!)}.pzvault-stage`)
  await write(path.join(interruptedStage, '.pzvault-migration.json'), JSON.stringify({ schemaVersion: 1, phase: 'ready', targetRoot: safePreview.targetPath }))
  await write(path.join(interruptedStage, 'partial.txt'), 'simulated interrupted process')
  const safeResult = await executeMigration({ ...safeRequest, confirmationToken: safePreview.confirmationToken! })
  assert.equal(safeResult.ok, true, safeResult.output)
  assert.match(safeResult.output, /上次中断的暂存数据移入诊断目录/)
  const duplicatePreview = await previewMigration(safeRequest)
  assert.equal(duplicatePreview.canRun, false)
  assert(duplicatePreview.warnings.some((warning) => warning.includes('已经存在')))
  const fullSnapshot = await getSnapshot()
  assert.equal(fullSnapshot.config?.StorageMode, 'FullCopy')
  assert.equal(fullSnapshot.config?.ShareInstallStatus, undefined)
  assert.equal(fullSnapshot.config?.SharePackageID, undefined)
  assert.equal(fullSnapshot.config?.SharePackageDigest, undefined)
  assert.equal(path.resolve(fullSnapshot.config!.FreezeRoot), path.resolve(safePreview.targetPath!))
  assert(!fullSnapshot.config!.FreezeRoot.includes(`${path.sep}.staging${path.sep}`))
  assert(!fullSnapshot.config?.LaunchArguments?.some((argument) => argument.toLowerCase() === '-nosteam'))
  assert(fullSnapshot.config?.LaunchArguments?.some((argument) => argument === `-cachedir=${fullSnapshot.config?.CachePath}`))
  await fs.writeFile(path.join(fullSnapshot.config!.CachePath, 'options.ini'), 'fullscreen=false', 'utf8')
  assert.equal(await fs.readFile(path.join(baseCache, 'options.ini'), 'utf8'), 'fullscreen=true')

  const fullVersion = (await listVersions()).find((version) => path.resolve(version.freezeRoot) === path.resolve(fullSnapshot.config!.FreezeRoot))
  assert(fullVersion, 'Full-copy fixture was not registered.')
  await activateVersion(fullVersion.id)
  assert(!existsSync(path.join(fullVersion.freezeRoot, 'cache', 'unrelated.txt')))
  assert(existsSync(path.join(fullVersion.freezeRoot, 'game', 'media', 'base.txt')))
  await write(original, JSON.stringify(baseConfig, null, 2))
  const fastRequest: MigrationRequest = { sourceType: 'Frozen', sourceId: fullVersion.id, mode: 'FastLink', label: 'Round2 Thin', protectSaves: false }
  const fastPreview = await previewMigration(fastRequest)
  assert.equal(fastPreview.canRun, true, fastPreview.warnings.join(' | '))
  assert.equal(fastPreview.analysis?.referencedModRoots, 2)
  const fastResult = await executeMigration({ ...fastRequest, confirmationToken: fastPreview.confirmationToken! })
  assert.equal(fastResult.ok, true, fastResult.output)
  const thinSnapshot = await getSnapshot()
  assert.equal(thinSnapshot.config?.StorageMode, 'ThinReference')
  assert.equal(thinSnapshot.config?.BaseFreezeRoot, fullSnapshot.config?.FreezeRoot)
  assert(thinSnapshot.config?.ReferencedMods?.every((mod) => mod.targetPath.startsWith(thinSnapshot.config!.CachePath)))
  assert(!thinSnapshot.config?.LaunchArguments?.some((argument) => argument.toLowerCase() === '-nosteam'))
  assert(thinSnapshot.config?.LaunchArguments?.some((argument) => argument === `-cachedir=${thinSnapshot.config?.CachePath}`))
  const verify = await runAction('Verify')
  assert.equal(verify.ok, true, verify.output)
  const thinVersion = (await listVersions()).find((version) => path.resolve(version.freezeRoot) === path.resolve(thinSnapshot.config!.FreezeRoot))
  assert(thinVersion, 'Thin fixture was not registered.')
  const chainedPreview = await previewMigration({ sourceType: 'Frozen', sourceId: thinVersion.id, mode: 'FastLink', label: 'Invalid chain', protectSaves: false })
  assert.equal(chainedPreview.canRun, false)
  assert(chainedPreview.warnings.some((warning) => warning.includes('薄版本')))

  const reference = thinSnapshot.config?.ReferencedMods?.[0]
  assert(reference, 'Thin fixture did not contain a MOD reference.')
  const offlinePath = `${reference.targetPath}.round2-offline`
  await fs.rename(reference.targetPath, offlinePath)
  let missingReferenceDetected = false
  try {
    await runAction('Verify')
    assert.fail('Missing MOD reference was not detected.')
  } catch (error) {
    assert.match(error instanceof Error ? error.message : String(error), /薄版本 MOD 引用不存在/)
    missingReferenceDetected = true
  } finally {
    await fs.rename(offlinePath, reference.targetPath)
  }
  const restoredVerify = await runAction('Verify')
  assert.equal(restoredVerify.ok, true, restoredVerify.output)

  const settingsFile = path.join(userData, 'launcher-settings.json')
  const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
  const managerB = path.join(testRoot, 'library-b')
  const frozenB = path.join(managerB, 'frozen')
  const switchLibrary = async (managerRoot: string) => write(settingsFile, JSON.stringify({ ...settings, managerRoot }))
  await fs.mkdir(frozenB, { recursive: true })
  const move = { ...safeRequest, label: 'Moved', protectSaves: false }
  const planA = await previewMigration(move)
  assert(planA.confirmationToken && planA.targetPath)
  const movedInB = path.join(frozenB, path.basename(planA.targetPath))
  await switchLibrary(managerB)
  const fromA = { ...move, confirmationToken: planA.confirmationToken }
  const stale = await executeMigration(fromA)
  assert(!stale.ok && /版本管理目录/.test(stale.output), stale.output)
  assert(!existsSync(planA.targetPath) && !existsSync(movedInB) && !existsSync(path.join(managerB, '.staging')))
  await switchLibrary(testRoot)
  assert.match((await executeMigration(fromA)).output, /已使用/)
  const inside = await previewMigration(move)
  assert(inside.confirmationToken)
  let switchDuringInspection = false
  const internal = await executeMigration({ ...move, confirmationToken: inside.confirmationToken }, {
    progress: state => { switchDuringInspection = state.phase === '准备迁移暂存目录' },
    checkpoint: async () => { if (switchDuringInspection) await switchLibrary(managerB) }
  })
  assert(!internal.ok && /版本管理目录/.test(internal.output), internal.output)
  assert(!existsSync(planA.targetPath) && !existsSync(movedInB))

  // A fresh preview for B may use the same name as the already existing
  // version in A. Activation must write only the pointer for library B.
  const pointerA = path.join(testRoot, 'current-freeze.json')
  const untouched = await fs.readFile(pointerA)
  const existingMetadata = path.join(safePreview.targetPath!, 'metadata', 'freeze.json')
  const existing = await fs.readFile(existingMetadata)
  const planB = await previewMigration(safeRequest)
  assert(planB.confirmationToken && planB.targetPath, planB.warnings.join(' | '))
  assert.equal(planB.targetPath, path.join(frozenB, path.basename(safePreview.targetPath!)))
  const approved = { ...safeRequest, confirmationToken: planB.confirmationToken }
  const moved = await executeMigration(approved)
  assert(moved.ok, moved.output)
  assert.match((await executeMigration(approved)).output, /已使用/)
  assert.equal((await getSnapshot()).config?.FreezeRoot, planB.targetPath)
  assert.deepEqual(await fs.readFile(pointerA), untouched)
  assert.deepEqual(await fs.readFile(existingMetadata), existing)
  assert.equal(JSON.parse(await fs.readFile(path.join(managerB, 'current-freeze.json'), 'utf8')).FreezeRoot, planB.targetPath)

  console.log(`MIGRATION_E2E=${JSON.stringify({
    staleLibraryRejected: true, reusedTokenRejected: true, internalSwitchRejected: true, sameNameActivationIsolated: true,
    root: testRoot,
    fullRoot: fullSnapshot.config?.FreezeRoot,
    thinRoot: thinSnapshot.config?.FreezeRoot,
    fullLaunchArguments: fullSnapshot.config?.LaunchArguments,
    thinLaunchArguments: thinSnapshot.config?.LaunchArguments,
    referencedMods: thinSnapshot.config?.ReferencedMods?.length,
    duplicateTargetBlocked: true,
    diskFullPreflightBlocked: true,
    lockedSourceBlocked,
    interruptedStageRecovered: true,
    thinChainBlocked: true,
    missingReferenceDetected,
    verify: restoredVerify.message
  })}`)
}

void main().then(() => app.quit()).catch((error) => {
  console.error(`MIGRATION_E2E_FATAL=${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  app.exit(1)
})
