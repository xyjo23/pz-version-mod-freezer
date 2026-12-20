import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import { analyzeIntegrity } from '../src/main/integrity-service'
import { executeMigration } from '../src/main/migration-service'
import { exclusiveTask, preservation } from '../src/main/preservation-service'
import { activateVersion, getSnapshot, listCurrentMods, listVersions } from '../src/main/vault-service'
import type { FreezeConfig } from '../src/shared/types'

const createRoot = (): string => {
  const root = process.env.PZ_PRESERVATION_E2E_ROOT
  if (!root || !/^[A-Za-z]:[\\/][ -~]+$/.test(root)) throw new Error('PZ_PRESERVATION_E2E_ROOT must be a new absolute ASCII directory on a local drive.')
  const resolved = path.resolve(root)
  mkdirSync(path.dirname(resolved), { recursive: true })
  mkdirSync(resolved) // Refuse to reuse any pre-existing directory, including a junction.
  return resolved
}

// Synchronous setup precedes Electron readiness. Only synthetic Frozen sources are used here.
const root = createRoot()
const userData = path.join(root, '.launcher-user-data')
mkdirSync(userData)
app.setPath('userData', userData)
app.setPath('sessionData', userData)
delete process.env.PZ_MIGRATION_TEST_READY_FILE
delete process.env.PZ_MIGRATION_TEST_PAUSE_BEFORE_COMMIT_MS
delete process.env.PZ_MIGRATION_TEST_AVAILABLE_BYTES

const write = async (file: string, data: string): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

const inventory = async (directory: string): Promise<string[]> => {
  const files = (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort()
  return Promise.all(files.map(async (file) => {
    const data = await fs.readFile(file)
    return `"${path.relative(directory, file)}","${data.length}","${createHash('sha256').update(data).digest('hex').toUpperCase()}"`
  }))
}

const manifest = async (directory: string, file: string): Promise<void> => {
  await write(file, `\uFEFF"RelativePath","Length","SHA256"\r\n${(await inventory(directory)).join('\r\n')}\r\n`)
}

const addMod = async (mods: string, id: string, dependency?: string): Promise<void> => {
  const layer = path.join(mods, id, 'common')
  await write(path.join(layer, 'mod.info'), `name=${id}\nid=${id}\n${dependency ? 'require=' + dependency : ''}\n`)
  await write(path.join(layer, 'media', 'lua', `${id}.lua`), `return "${id}"`)
}

const world = '保留的世界'
const original = 'fixture player v1'
const edited = 'fixture player v2'
const sandbox = path.join('Saves', 'Sandbox', world)
const other = path.join('Saves', 'Apocalypse', world)

const arrange = async () => {
  const donor = path.join(root, 'frozen', 'donor')
  const config = {
    ManagerRoot: root, FreezeRoot: donor, GamePath: path.join(donor, 'game'), CachePath: path.join(donor, 'cache'),
    ManifestPath: path.join(donor, 'manifests'), ReportPath: path.join(donor, 'reports'), BackupPath: path.join(donor, 'backups'),
    Version: '42.21.0', BuildID: '25485521', Created: new Date().toISOString(), DisplayName: 'Fixture donor', StorageMode: 'FullCopy'
  } satisfies FreezeConfig
  const mods = path.join(config.CachePath, 'mods')
  await write(path.join(config.GamePath, 'media', 'fixture.txt'), 'synthetic game baseline')
  await write(path.join(config.CachePath, 'version.txt'), config.Version)
  await addMod(mods, 'BaseFixture')
  for (const rel of [sandbox, other]) {
    const save = path.join(config.CachePath, rel)
    await write(path.join(save, 'players.db'), rel === sandbox ? original : 'other world')
    await write(path.join(save, 'map_ver.bin'), 'fixture map')
    await write(path.join(save, 'mods.txt'), 'VERSION = 1,\nmods\n{\n    mod = BaseFixture,\n}\n')
    await write(path.join(save, 'map', '0', '1.bin'), 'nested fixture')
  }
  await manifest(config.GamePath, path.join(config.ManifestPath, 'game.sha256.csv'))
  await manifest(mods, path.join(config.ManifestPath, 'mods.sha256.csv'))
  await write(path.join(donor, 'metadata', 'freeze.json'), JSON.stringify(config))
  await write(path.join(userData, 'launcher-settings.json'), JSON.stringify({ managerRoot: root, activeSource: 'Frozen', activeVersionRoot: donor }))
  await app.whenReady()

  const source = (await listVersions()).find((version) => version.isActive)
  assert(source?.isHealthy && source.origin === 'Managed' && source.freezeRoot === donor)
  const migrated = await executeMigration({ sourceType: 'Frozen', sourceId: source.id, mode: 'SafeCopy', label: 'Preservation', protectSaves: true })
  assert(migrated.ok, migrated.output)
  const snapshot = await getSnapshot()
  assert.equal(snapshot.activeSource, 'Frozen')
  const target = snapshot.config?.FreezeRoot
  assert(target && target !== donor && path.dirname(target) === path.join(root, 'frozen'))
  assert.equal(snapshot.config?.CachePath, path.join(target, 'cache'))
  await assert.rejects(preservation.getSaves(donor), /切换|不可用/)
  await exclusiveTask(async () => {
    await assert.rejects(preservation.getSaves(target), /操作正在执行/)
    await assert.rejects(preservation.previewIncrement(target, null), /操作正在执行/)
  })
  return { target, source, mods, config }
}

const checkSaves = async (target: string) => {
  const cache = path.join(target, 'cache')
  const save = path.join(cache, sandbox)
  const players = path.join(save, 'players.db')
  const initial = await inventory(save)
  const otherBefore = await inventory(path.join(cache, other))
  const center = await preservation.getSaves(target)
  assert.equal(center.saves.length, 2)
  assert.equal(new Set(center.saves.map((s) => s.id)).size, 2, 'Same name across modes must not alias.')
  const selected = center.saves.find((s) => s.name === world && s.mode === 'Sandbox')
  assert(selected)
  const migration = center.backups.find((b) => b.kind === 'migration' && b.mode === 'Sandbox' && b.name === world)
  assert(migration?.canCopy && !migration.canReplace)
  await assert.rejects(preservation.previewRestore(target, migration.id, 'replace'))
  await preservation.backupSave(target, selected.id)
  const manual = (await preservation.getSaves(target)).backups.find((b) => b.kind === 'manual')
  assert(manual?.canCopy && manual.canReplace)
  assert.equal(manual.files, initial.length)
  await write(players, edited)
  const copy = await preservation.previewRestore(target, manual.id, 'copy')
  assert.equal(path.dirname(copy.targetPath), path.dirname(save))
  assert.notEqual(copy.targetPath, save)
  await preservation.restoreSave(target, manual.id, 'copy', copy.token)
  assert.deepEqual(await inventory(copy.targetPath), initial)
  assert.equal(await fs.readFile(players, 'utf8'), edited)
  const fromMigration = await preservation.previewRestore(target, migration.id, 'copy')
  assert.notEqual(fromMigration.targetPath, copy.targetPath)
  await preservation.restoreSave(target, migration.id, 'copy', fromMigration.token)
  assert.deepEqual(await inventory(fromMigration.targetPath), initial)

  const stale = await preservation.previewRestore(target, manual.id, 'replace')
  await write(path.join(save, 'post-preview.dat'), 'must survive a stale restore')
  await assert.rejects(preservation.restoreSave(target, manual.id, 'replace', stale.token))
  assert.equal(await fs.readFile(path.join(save, 'post-preview.dat'), 'utf8'), 'must survive a stale restore')
  const changed = await inventory(save)
  const replace = await preservation.previewRestore(target, manual.id, 'replace')
  assert.equal(replace.targetPath, save)
  assert.equal(replace.changed, 1)
  assert.equal(replace.removed, 1)
  const result = await preservation.restoreSave(target, manual.id, 'replace', replace.token)
  assert(result.safetyBackupPath)
  assert.deepEqual(await inventory(save), initial)
  const safety = (await preservation.getSaves(target)).backups.find((b) => b.kind === 'safety')
  assert(safety?.canCopy)
  const rescue = await preservation.previewRestore(target, safety.id, 'copy')
  await preservation.restoreSave(target, safety.id, 'copy', rescue.token)
  assert.deepEqual(await inventory(rescue.targetPath), changed)
  assert.deepEqual(await inventory(path.join(cache, other)), otherBefore)
  return { saves: center.saves.length, migrationHistory: true, copy: true, staleRestoreBlocked: true, replace: true, rescueCopy: true }
}

const verifyBaseline = async (expected: number) => {
  assert.equal((await getSnapshot()).activeSource, 'Frozen')
  const report = await analyzeIntegrity({ submitSteamValidation: false })
  assert.equal(report.verdict, 'pass', report.rawOutput)
  assert.equal(report.summary.checkedFiles, expected)
}

const deriveThin = async (target: string, label: string) => {
  const full = (await listVersions()).find((v) => v.isActive)
  assert(full?.freezeRoot === target && full.storageMode === 'FullCopy')
  const result = await executeMigration({ sourceType: 'Frozen', sourceId: full.id, mode: 'FastLink', label, protectSaves: false })
  assert(result.ok, result.output)
  const thin = (await getSnapshot()).config
  assert(thin?.StorageMode === 'ThinReference' && thin.BaseFreezeRoot === target && thin.ReferencedMods)
  await assert.rejects(preservation.previewIncrement(thin.FreezeRoot, null), /完整冻结版/)
  await activateVersion(full.id)
  return thin.ReferencedMods.map((mod) => mod.sourcePath)
}

const checkIncrement = async ({ target, source, mods, config }: Awaited<ReturnType<typeof arrange>>) => {
  const targetMods = path.join(target, 'cache', 'mods')
  const before = await inventory(targetMods)
  const baselinePath = path.join(target, 'manifests', 'mods.sha256.csv')
  const baseline = await fs.readFile(baselinePath)
  const saves = await inventory(path.join(target, 'cache', 'Saves'))
  await verifyBaseline(1 + before.length)
  await addMod(mods, 'FixtureLibrary')
  await addMod(mods, 'FixtureConsumer', 'FixtureLibrary')
  await manifest(mods, path.join(config.ManifestPath, 'mods.sha256.csv'))
  const donorFiles = await inventory(config.CachePath)
  await assert.rejects(preservation.previewIncrement(target, 'not-registered'))
  const preview = await preservation.previewIncrement(target, source.id)
  const base = preview.items.find((item) => item.modId === 'BaseFixture')
  const library = preview.items.find((item) => item.modId === 'FixtureLibrary')
  const consumer = preview.items.find((item) => item.modId === 'FixtureConsumer')
  assert(base?.blocker && library && !library.blocker && consumer && !consumer.blocker)
  const apply = (ids: string[]) => preservation.applyIncrement(target, source.id, ids, preview.token)
  await assert.rejects(apply([base.id]), /已有相同 Mod ID/)
  await assert.rejects(apply([consumer.id]), /缺少必需依赖/)
  assert.deepEqual(await inventory(targetMods), before)
  const receipt = await apply([consumer.id, library.id])
  assert.equal(receipt.status, 'Applied')
  assert.equal(receipt.files, 4)
  assert.equal((await getSnapshot()).config?.EffectiveModCount, 3)
  assert.equal((await preservation.previewIncrement(target, null)).last?.id, receipt.id)
  assert.deepEqual((await listCurrentMods()).map((mod) => mod.modId).sort(), ['BaseFixture', 'FixtureConsumer', 'FixtureLibrary'])
  await verifyBaseline(1 + before.length + receipt.files)
  assert.deepEqual(await inventory(path.join(target, 'cache', 'Saves')), saves)
  const added = (await fs.readdir(targetMods, { recursive: true })).find((file) => path.basename(file) === 'FixtureConsumer.lua')
  assert(added)
  const filename = path.join(targetMods, added)
  const originalFile = await fs.readFile(filename)
  await write(filename, 'user edit')
  await assert.rejects(preservation.rollbackIncrement(target, receipt.id), /已被修改或替换/)
  assert.equal(await fs.readFile(filename, 'utf8'), 'user edit')
  assert.deepEqual(await inventory(config.CachePath), donorFiles)
  await fs.writeFile(filename, originalFile)
  // A thin version that uses only pre-existing content must not block unrelated rollbacks.
  const unaffected = await deriveThin(target, 'Base only')
  assert.deepEqual(unaffected, [path.join(targetMods, 'BaseFixture')])
  const rollback = await preservation.rollbackIncrement(target, receipt.id)
  assert.equal(rollback.status, 'RolledBack')
  assert.equal((await getSnapshot()).config?.EffectiveModCount, 1)
  assert.deepEqual(await fs.readFile(baselinePath), baseline)
  assert.deepEqual(await inventory(targetMods), before)
  await verifyBaseline(1 + before.length)
  assert.deepEqual(await inventory(config.CachePath), donorFiles)
  assert.deepEqual(await inventory(path.join(target, 'cache', 'Saves')), saves)

  const next = await preservation.previewIncrement(target, source.id)
  const second = await preservation.applyIncrement(target, source.id, [library.id], next.token)
  const syntheticIni = path.join(target, 'cache', 'Server', 'fixture.ini')
  await write(syntheticIni, 'Mods=FixtureLibrary\n')
  const dependent = await deriveThin(target, 'Uses library')
  assert(dependent.includes(path.join(targetMods, 'FixtureLibrary')))
  // Only the derived version now needs this MOD. No active game or server is involved.
  await write(syntheticIni, 'Mods=BaseFixture\n')
  const installed = await inventory(targetMods)
  await assert.rejects(preservation.rollbackIncrement(target, second.id), /薄版/)
  assert.deepEqual(await inventory(targetMods), installed)
  assert.equal((await preservation.previewIncrement(target, null)).last?.status, 'Applied')
  await verifyBaseline(1 + before.length + second.files)
  return { conflictBlocked: true, missingDependencyBlocked: true, copiedFiles: receipt.files, editedRollbackBlocked: true,
    rollback: true, thinDependencyBlocked: true, baseline: 'pass' }
}

const checkExternal = async ({ config, target }: Awaited<ReturnType<typeof arrange>>) => {
  const external = path.join(root, 'external')
  // A copied metadata file still points into the manager. It cannot grant ownership.
  await fs.mkdir(path.join(external, 'game'), { recursive: true })
  await write(path.join(external, 'metadata', 'freeze.json'), JSON.stringify(config))
  await write(path.join(external, 'cache', sandbox, 'players.db'), 'external save')
  const before = await inventory(external)
  const settings = path.join(userData, 'launcher-settings.json')
  const previous = await fs.readFile(settings)
  try {
    await write(settings, JSON.stringify({ managerRoot: root, activeSource: 'Frozen', activeVersionRoot: external }))
    assert.equal((await listVersions()).find((v) => v.isActive)?.origin, 'External')
    const center = await preservation.getSaves(external)
    const backup = center.backups.find((b) => b.kind === 'manual')
    assert(backup && !backup.canCopy && !backup.canReplace)
    await assert.rejects(preservation.previewRestore(external, backup.id, 'copy'), /受管冻结版/)
    await assert.rejects(preservation.previewIncrement(external, null), /受管的完整冻结版/)
    assert.deepEqual(await inventory(external), before)
  } finally {
    await fs.writeFile(settings, previous)
  }
  assert.equal((await getSnapshot()).config?.FreezeRoot, target)
}

const main = async () => {
  const fixture = await arrange()
  const saves = await checkSaves(fixture.target)
  const increment = await checkIncrement(fixture)
  await checkExternal(fixture)
  console.log(`PRESERVATION_E2E=${JSON.stringify({ root, target: fixture.target, saves, increment, externalWriteBlocked: true, exclusive: true })}`)
}

void main().then(() => app.quit()).catch((error) => {
  console.error(`PRESERVATION_E2E_FATAL=${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  app.exit(1)
})
