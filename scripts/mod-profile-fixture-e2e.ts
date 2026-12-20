import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import { analyzeCompatibility, analyzeLaunchCompatibility } from '../src/main/compatibility-service'
import { loadModCenter } from '../src/main/mod-center-service'
import { readGameIdentity } from '../src/main/game-identity'
import { digestModProfile } from '../src/main/mod-profile-format'
import {
  applyModProfile,
  applyModLoadout,
  compareModProfile,
  createModProfile,
  exportModProfileAt,
  importModProfileAt,
  listModProfiles,
  previewModLoadout,
  undoModProfile
} from '../src/main/mod-profile-service'
import type { FreezeConfig, ModProfile } from '../src/shared/types'

const testRoot = process.env.PZ_PROFILE_E2E_ROOT
const sourceJar = process.env.PZ_PROFILE_E2E_JAR
if (!testRoot || !sourceJar) throw new Error('PZ_PROFILE_E2E_ROOT and PZ_PROFILE_E2E_JAR are required.')
if (existsSync(testRoot)) throw new Error(`Refusing to reuse an existing profile fixture root: ${testRoot}`)
if (!existsSync(sourceJar)) throw new Error(`Real game JAR is missing: ${sourceJar}`)

const write = async (filePath: string, contents: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, contents, 'utf8')
}

const saveText = (ids: string[], suffix = ''): string => `VERSION = 1,\n\nmods\n{\n${ids.map((id) => `    mod = ${id},`).join('\n')}\n}\n\nmaps\n{\n}\n${suffix}`

const main = async (): Promise<void> => {
  const userData = path.join(testRoot, '.launcher-user-data')
  const freezeRoot = path.join(testRoot, 'frozen', 'profile-fixture')
  const gamePath = path.join(freezeRoot, 'game')
  const cachePath = path.join(freezeRoot, 'cache')
  const savePath = path.join(cachePath, 'Saves', 'Sandbox', 'ProfileFixture', 'mods.txt')
  const modsPath = path.join(cachePath, 'mods')
  const libraryPath = path.join(modsPath, 'WS200__A', 'common')
  const serverPath = path.join(cachePath, 'Server', 'ProfileFixture.ini')
  await fs.mkdir(gamePath, { recursive: true })
  await fs.copyFile(sourceJar, path.join(gamePath, 'projectzomboid.jar'))
  await write(path.join(cachePath, 'version.txt'), '42.21.0 4a0e9546ec\nrevision=4a0e9546ec pzbullet=1.0.0.28\n')
  await write(path.join(modsPath, 'WS100__Legacy', 'mod.info'), 'name=A legacy\nid=Profile.A\nversionMin=41.73')
  await write(path.join(libraryPath, 'mod.info'), 'name=A\nid=Profile.A')
  await write(path.join(libraryPath, 'media', 'lua', 'a.lua'), 'return "a"')
  await write(path.join(modsPath, 'WS300__B', '42', 'mod.info'), 'name=B\nid=Profile.B\nrequire=Profile.A')
  await write(path.join(modsPath, 'WS300__B', '42', 'media', 'lua', 'b.lua'), 'return "b"')
  await write(path.join(modsPath, 'WS500__Extra', 'common', 'mod.info'), 'name=Extra\nid=Profile.Extra')
  await write(path.join(modsPath, 'Local', 'common', 'mod.info'), 'name=Local\nid=Profile.Local')
  const serverText = 'Mods=Profile.A;Profile.B\nWorkshopItems=300;500;200\n'
  await write(serverPath, serverText)
  await write(savePath, saveText(['Profile.A', 'Profile.B']))
  const identity = await readGameIdentity(gamePath, 'profile-build', cachePath)
  assert(identity.jarSha256, 'Fixture game JAR identity must be available.')
  const config: FreezeConfig = {
    ManagerRoot: testRoot,
    FreezeRoot: freezeRoot,
    GamePath: gamePath,
    CachePath: cachePath,
    ManifestPath: path.join(freezeRoot, 'manifests'),
    ReportPath: path.join(freezeRoot, 'reports'),
    BackupPath: path.join(freezeRoot, 'backups'),
    Version: identity.version,
    BuildID: identity.buildId,
    Revision: identity.revision ?? undefined,
    GameJarSHA256: identity.jarSha256,
    IdentityStatus: identity.status,
    DisplayName: 'Profile fixture',
    StorageMode: 'FullCopy'
  }
  await write(path.join(freezeRoot, 'metadata', 'freeze.json'), JSON.stringify(config, null, 2))
  await write(path.join(testRoot, 'current-freeze.json'), JSON.stringify(config, null, 2))
  await write(path.join(userData, 'launcher-settings.json'), JSON.stringify({ managerRoot: testRoot, activeSource: 'Frozen', activeVersionRoot: freezeRoot }, null, 2))
  await write(path.join(userData, 'version-registry.json'), JSON.stringify({
    schemaVersion: 1,
    managerRoots: [testRoot],
    versions: [{ id: 'profile-fixture', freezeRoot, origin: 'Managed', managerRoot: testRoot, registeredAt: new Date().toISOString() }]
  }, null, 2))
  app.setPath('userData', userData)
  await app.whenReady()

  const profile = await createModProfile('Fixture profile', savePath)
  assert.deepEqual(profile.loadout.modIds, ['Profile.A', 'Profile.B'])
  assert.deepEqual(profile.loadout.workshopIds, ['200', '300'])
  assert.equal(profile.binding.kind, 'save')
  assert.equal(profile.game.jarSha256, identity.jarSha256)
  assert.equal((await listModProfiles()).profiles.length, 1)

  const exportPath = path.join(testRoot, 'transport', 'fixture.pzprofile')
  const exported = await exportModProfileAt(profile.id, exportPath)
  assert.equal(exported.profile?.binding.sourcePath, null)
  const imported = await importModProfileAt(exportPath)
  assert(imported.profile && imported.profile.id !== profile.id, 'Duplicate import must receive a new ID.')
  assert.equal((await listModProfiles()).profiles.length, 2)
  const tampered = JSON.parse(await fs.readFile(exportPath, 'utf8')) as ModProfile
  tampered.name = 'Tampered'
  const tamperedPath = path.join(testRoot, 'transport', 'tampered.pzprofile')
  await write(tamperedPath, JSON.stringify(tampered, null, 2))
  await assert.rejects(importModProfileAt(tamperedPath), /摘要校验失败/)

  const server = await createModProfile('Explicit server list', serverPath)
  assert.deepEqual(server.loadout.workshopIds, ['300', '500', '200'])
  assert.equal((await compareModProfile(server.id, serverPath)).status, 'exact')
  const serverPlan = await previewModLoadout(serverPath, server.loadout.modIds)
  assert.equal(serverPlan.status, 'exact')
  assert.deepEqual(serverPlan.workshopIds, server.loadout.workshopIds)

  const localServerPath = path.join(cachePath, 'Server', 'Local.ini')
  const localServerText = 'Mods=Profile.Local\nWorkshopItems=\nPauseEmpty=true\n'
  await write(localServerPath, localServerText)
  const localServer = await createModProfile('Explicit empty list', localServerPath)
  assert.deepEqual(localServer.loadout.workshopIds, [])
  assert.equal((await compareModProfile(localServer.id, localServerPath)).status, 'exact')
  const localPlan = await previewModLoadout(localServerPath, localServer.loadout.modIds)
  assert.equal(localPlan.status, 'exact')
  assert.deepEqual(localPlan.workshopIds, [])
  assert.equal(await fs.readFile(localServerPath, 'utf8'), localServerText)

  const oldProfile = structuredClone(exported.profile!)
  oldProfile.loadout.workshopIds = ['100', '300']
  oldProfile.profileDigest = digestModProfile(oldProfile)
  const oldPath = path.join(testRoot, 'transport', 'old-source.pzprofile')
  await write(oldPath, JSON.stringify(oldProfile))
  const oldImported = await importModProfileAt(oldPath)
  const oldComparison = await compareModProfile(oldImported.profile!.id, savePath)
  assert.equal(oldComparison.status, 'blocked')
  assert.deepEqual(oldComparison.differences.missingWorkshopIds, ['100'])
  assert.equal(oldComparison.previewToken, null)

  // An otherwise valid Workshop item does not satisfy a different Mod ID.
  await write(path.join(modsPath, 'WS100__Unrelated', '42', 'mod.info'), 'name=Unrelated\nid=Profile.Unrelated')
  const mismatchPath = path.join(cachePath, 'Server', 'Mismatch.ini')
  for (const declared of [[], ['100']]) {
    const text = 'Mods=Profile.A\nWorkshopItems=' + declared.join(';') + '\nPauseEmpty=true\n'
    await write(mismatchPath, text)
    const captured = await createModProfile('Mismatched list', mismatchPath)
    assert.deepEqual(captured.loadout.workshopIds, declared)
    const rejected = await compareModProfile(captured.id, mismatchPath)
    assert.equal(rejected.status, 'blocked')
    assert.equal(rejected.previewToken, null)
    assert.deepEqual(rejected.differences.missingWorkshopIds, [])
    assert.match(rejected.blockers.join(' '), /WorkshopItems.*Profile\.A.*200/)
    const mismatchPlan = await previewModLoadout(mismatchPath, captured.loadout.modIds)
    assert.equal(mismatchPlan.status, 'blocked')
    assert.deepEqual(mismatchPlan.workshopIds, declared)
    assert.match(mismatchPlan.blockers.join(' '), /WorkshopItems.*Profile\.A.*200/)
    assert.equal(await fs.readFile(mismatchPath, 'utf8'), text)
  }

  // An older world with the same visible name must not be resolved by basename or mtime.
  const older = path.join(cachePath, 'Saves', 'Apocalypse', 'ProfileFixture', 'mods.txt')
  const historical = saveText(['Profile.Local', 'Profile.A'], '# original order\n')
  const sandboxBefore = await fs.readFile(savePath, 'utf8')
  await write(older, historical)
  await fs.utimes(older, 100, 100)
  const recent = await analyzeCompatibility()
  assert.equal(recent.analysisContext?.path, savePath)
  assert.equal(recent.saveContexts?.length, 2)
  const scoped = await loadModCenter(older)
  assert.equal(scoped.analysisContext?.path, older)
  assert.deepEqual(scoped.mods.filter(row => row.active).map(row => row.modId).sort(), ['Profile.A', 'Profile.Local'])
  assert.equal((await analyzeLaunchCompatibility(older)).report.analysisContext?.path, older)
  const archive = await createModProfile('Same name, older save', older)
  assert.deepEqual(archive.loadout.modIds, ['Profile.Local', 'Profile.A'])
  assert.equal((await compareModProfile(archive.id, older)).status, 'exact')
  const moved = ['Profile.A', 'Profile.Local']
  const sorted = await previewModLoadout(older, moved)
  assert.equal(sorted.status, 'different')
  assert.deepEqual(sorted.orderedModIds, moved)
  await assert.rejects(applyModLoadout(savePath, moved, sorted.previewToken!))
  assert.ok((await applyModLoadout(older, moved, sorted.previewToken!)).ok)
  assert.deepEqual((await analyzeCompatibility(older)).analysisContext?.modIds, moved)
  assert.equal((await undoModProfile(undefined, undefined, savePath)).ok, false)
  assert.equal((await compareModProfile(archive.id, older)).status, 'different')
  assert.ok((await undoModProfile(undefined, undefined, older)).ok)
  assert.equal(await fs.readFile(older, 'utf8'), historical)
  assert.equal(await fs.readFile(savePath, 'utf8'), sandboxBefore)
  await fs.rename(older, older + '.parked')
  await assert.rejects(loadModCenter(older), /已变化/)
  await assert.rejects(previewModLoadout(older, moved), /已变化/)
  await assert.rejects(analyzeCompatibility(path.join(testRoot, 'mods.txt')), /已变化/)
  assert.equal(await fs.readFile(savePath, 'utf8'), sandboxBefore)
  console.log('WORLD_SELECTION_PASS', JSON.stringify({ sameName: true, scopedUndo: true, staleBlocked: true, order: moved }))

  const changedBeforeApply = saveText(['Profile.B'], '# user change before apply\n')
  await write(savePath, changedBeforeApply)
  const preview = await compareModProfile(profile.id, savePath)
  assert.equal(preview.status, 'different')
  assert.equal(preview.canApply, true)
  assert.deepEqual(preview.differences.enableModIds, ['Profile.A'])
  assert(preview.previewToken)
  const applied = await applyModProfile(profile.id, preview.previewToken!, savePath)
  assert.equal(applied.ok, true)
  assert(applied.operationId && applied.backupPath)
  const appliedRaw = await fs.readFile(savePath, 'utf8')
  assert.match(appliedRaw, /mod = Profile\.A,[\s\S]*mod = Profile\.B,/)
  assert.match(appliedRaw, /# user change before apply/)

  const undone = await undoModProfile()
  assert.equal(undone.ok, true)
  assert.equal(await fs.readFile(savePath, 'utf8'), changedBeforeApply)

  const stalePreview = await compareModProfile(profile.id, savePath)
  await fs.appendFile(savePath, '# changed after preview\n', 'utf8')
  await assert.rejects(applyModProfile(profile.id, stalePreview.previewToken!, savePath), /预览后发生变化/)

  const plannerBefore = saveText(['Profile.A'], '# planner fixture\n')
  await write(savePath, plannerBefore)
  const plannerPreview = await previewModLoadout(savePath, ['Profile.B'])
  assert.equal(plannerPreview.status, 'different')
  assert.deepEqual(plannerPreview.autoAddedDependencies, ['Profile.A'])
  assert.deepEqual(plannerPreview.orderedModIds, ['Profile.A', 'Profile.B'])
  assert(plannerPreview.previewToken)
  const plannerApplied = await applyModLoadout(savePath, ['Profile.B'], plannerPreview.previewToken!)
  assert.equal(plannerApplied.ok, true)
  assert.match(await fs.readFile(savePath, 'utf8'), /mod = Profile\.A,[\s\S]*mod = Profile\.B,/)
  assert.equal((await undoModProfile()).ok, true)
  assert.equal(await fs.readFile(savePath, 'utf8'), plannerBefore)

  await write(savePath, saveText(['Profile.B'], '# receipt tamper fixture\n'))
  const receiptPreview = await compareModProfile(profile.id, savePath)
  const receiptApplied = await applyModProfile(profile.id, receiptPreview.previewToken!, savePath)
  assert(receiptApplied.operationId)
  const receiptPath = path.join(userData, 'mod-profile-operations', receiptApplied.operationId, 'receipt.json')
  const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8')) as { backupPath: string }
  receipt.backupPath = sourceJar
  await write(receiptPath, JSON.stringify(receipt, null, 2))
  const unsafeUndo = await undoModProfile()
  assert.equal(unsafeUndo.ok, false, 'A receipt pointing outside its operation directory must be ignored.')

  // Keep the save, game version and requested IDs unchanged across these checks.
  const original = saveText(['Profile.A'], '# source change\n')
  await write(savePath, original)
  const comparison = await compareModProfile(profile.id, savePath)
  const plan = await previewModLoadout(savePath, ['Profile.B'])
  assert(comparison.previewToken && plan.previewToken)
  const second = path.join(modsPath, 'WS400__Second', '42', 'mod.info')
  await write(second, 'name=Unresolved')
  await assert.rejects(createModProfile('Unresolved', savePath), /Unresolved/)
  const unresolved = await compareModProfile(profile.id, savePath)
  assert.equal(unresolved.status, 'blocked')
  assert.equal(unresolved.previewToken, null)
  assert.equal((await applyModProfile(profile.id, comparison.previewToken, savePath)).ok, false)
  assert.equal(await fs.readFile(savePath, 'utf8'), original)

  await write(second, 'name=Second\nid=Profile.A')
  await assert.rejects(createModProfile('Ambiguous', savePath), /2 个来源/)
  assert.equal((await applyModProfile(profile.id, comparison.previewToken, savePath)).ok, false)
  assert.equal((await applyModLoadout(savePath, ['Profile.B'], plan.previewToken)).ok, false)
  assert.equal(await fs.readFile(savePath, 'utf8'), original)

  // A replacement in a different directory can have the very same Workshop ID.
  await write(second, 'name=Second\nid=Unrelated')
  await write(path.join(libraryPath, 'mod.info'), 'name=Original\nid=Retired')
  const replacement = path.join(modsPath, 'WS200__Replacement', 'common', 'mod.info')
  await write(replacement, 'name=A\nid=Profile.A')
  await assert.rejects(applyModProfile(profile.id, comparison.previewToken, savePath), /预览后发生变化/)
  await assert.rejects(applyModLoadout(savePath, ['Profile.B'], plan.previewToken), /预览后发生变化/)
  assert.equal(await fs.readFile(savePath, 'utf8'), original)

  await write(replacement, 'name=Other\nid=Profile.Other')
  await assert.rejects(createModProfile('Legacy only', savePath), /Profile\.A/)
  const legacyOnly = await compareModProfile(profile.id, savePath)
  assert.equal(legacyOnly.status, 'blocked')
  assert.deepEqual(legacyOnly.differences.missingInstalledModIds, ['Profile.A'])
  assert.equal((await previewModLoadout(savePath, ['Profile.A'])).status, 'blocked')
  assert.equal(await fs.readFile(serverPath, 'utf8'), serverText)

  console.log(`MOD_PROFILE_E2E=${JSON.stringify({
    root: testRoot,
    profileId: profile.id,
    mods: profile.loadout.modIds.length,
    exportedPathRedacted: exported.profile?.binding.sourcePath === null,
    duplicateImportedAsCopy: imported.profile.id !== profile.id,
    tamperBlocked: true,
    previewApplyUndo: true,
    stalePreviewBlocked: true,
    selectedWorkshopIds: profile.loadout.workshopIds,
    explicitServerOrderPreserved: true,
    explicitEmptyServerListPreserved: true,
    serverPlannerPreservedDeclarations: true,
    mismatchedServerSourceBlocked: true,
    unresolvedSourceBlocked: true,
    staleProfileSourceBlocked: true,
    ambiguousSourceBlocked: true,
    replacedSourceBlocked: true,
    legacyOnlyBlocked: true,
    plannerApplyUndo: true,
    unsafeReceiptIgnored: true
  })}`)
}

void main().then(() => app.quit()).catch((error) => {
  console.error(`MOD_PROFILE_E2E_FATAL=${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  app.exit(1)
})
