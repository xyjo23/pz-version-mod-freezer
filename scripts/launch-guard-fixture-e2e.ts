import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'
import { fixtureIdentity } from './fixture-identity.mjs'

import { analyzeLaunchCompatibility } from '../src/main/compatibility-service'
import { analyzeIntegrity } from '../src/main/integrity-service'
import { createLaunchGuard } from '../src/main/launch-guard-service'
import { undoModProfile } from '../src/main/mod-profile-service'
import { listVersions, runAction, type CheckedLaunch } from '../src/main/vault-service'
import type { FreezeConfig, SteamInstallation } from '../src/shared/types'

const root = process.env.PZ_GUARD_E2E_ROOT
if (!root || !/^[A-Za-z]:[\\/][ -~]+$/.test(root) || path.resolve(root) !== root) throw new Error('Set PZ_GUARD_E2E_ROOT to a new absolute local directory.')
mkdirSync(root) // Refuse existing paths, including junctions.
const userData = path.join(root, '.launcher-user-data')
mkdirSync(userData)
app.setPath('userData', userData)
app.setPath('sessionData', userData)

const freeze = path.join(root, 'frozen', 'fixture')
const game = path.join(freeze, 'game')
const cache = path.join(freeze, 'cache')
const mods = path.join(cache, 'mods')
const save = path.join(cache, 'Saves', 'Sandbox', 'Same', 'mods.txt')
const other = path.join(cache, 'Saves', 'Apocalypse', 'Same', 'mods.txt')
const server = path.join(cache, 'Server', 'fixture.ini')
const data = 'VERSION = 1,\nmods\n{\n    mod = Addon,\n}\n'
const metadata = path.join(freeze, 'metadata', 'freeze.json')
const settings = path.join(userData, 'launcher-settings.json')
const exe = path.join(game, 'ProjectZomboid64.exe')
const jar = path.join(game, 'projectzomboid.jar')
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex').toUpperCase()
const write = async (file: string, data: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

const manifest = async (dir: string, file: string) => {
  const lines = ['\uFEFF"RelativePath","Length","SHA256"']
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const filePath = path.join(entry.parentPath, entry.name)
    const bytes = await fs.readFile(filePath)
    lines.push([path.relative(dir, filePath), bytes.length, digest(bytes)].map(value => '"' + value + '"').join(','))
  }
  await write(file, lines.join('\r\n') + '\r\n')
}

const arrange = async () => {
  await write(exe, 'plain text, cannot run')
  await fs.writeFile(jar, await fixtureIdentity())
  const config = {
    ManagerRoot: root, FreezeRoot: freeze, GamePath: game, CachePath: cache, StorageMode: 'FullCopy',
    ManifestPath: path.join(freeze, 'manifests'), ReportPath: path.join(freeze, 'reports'), BackupPath: path.join(freeze, 'backups'),
    Version: '42.21.0', BuildID: '1', DisplayName: 'Guard fixture', GameJarSHA256: digest(await fs.readFile(jar))
  } satisfies FreezeConfig
  await write(path.join(cache, 'version.txt'), config.Version)
  await write(path.join(mods, 'Addon', 'common', 'mod.info'), 'name=Addon\nid=Addon\nrequire=Library\n')
  await write(path.join(mods, 'Library', 'common', 'mod.info'), 'name=Library\nid=Library\n')
  await write(save, data)
  await write(other, data.replace('Addon', 'Missing'))
  await fs.utimes(save, 1000, 1000)
  await write(server, 'Mods=Library;Addon\n')
  await manifest(game, path.join(config.ManifestPath, 'game.sha256.csv'))
  await manifest(mods, path.join(config.ManifestPath, 'mods.sha256.csv'))
  await write(metadata, JSON.stringify(config))
  await write(settings, JSON.stringify({ managerRoot: root, activeVersionRoot: freeze, activeSource: 'Frozen' }))
  await app.whenReady()
  assert((await listVersions()).some(item => item.freezeRoot === freeze && item.isActive && item.isHealthy))
  return config
}

const run = async () => {
  const config = await arrange()
  const steam: SteamInstallation = {
    detected: true, issue: null, steamPath: path.join(freeze, 'fake-steam'), libraryPath: null, manifestPath: null, gamePath: game,
    executablePath: exe, workshopPath: null, cachePath: cache, version: config.Version, fullVersion: config.Version, revision: null,
    gameJarSha256: config.GameJarSHA256, identityStatus: 'verified', cachedVersion: config.Version, cachedRevision: null,
    buildId: config.BuildID, installedAt: null, workshopProjectCount: 0
  }
  let busy = false
  let waitedForSteam = false
  let onStart: (() => Promise<void>) | undefined
  let onLogin: (() => Promise<void>) | undefined
  let client = steam.steamPath
  let preparations = 0
  let installationChecks = 0
  const starts: CheckedLaunch[] = []
  const runtime = {
    steam: async () => { installationChecks++; return steam },
    client: async () => client,
    prepareSteam: async (root: string, beforeStart: () => Promise<void>) => {
      assert.equal(root, steam.steamPath)
      await beforeStart()
      preparations++
      await onLogin?.()
    },
    processes: async (name: string) => busy && name === 'ProjectZomboid64.exe' ? [123] : [],
    start: async (target: CheckedLaunch, beforeStart: (waitedForSteam?: boolean) => Promise<void>) => {
      await onStart?.()
      await beforeStart(waitedForSteam)
      starts.push(target)
      return { ok: true, action: 'Launch' as const, message: 'mock', output: '', finishedAt: new Date().toISOString() }
    },
    integrity: async (options?: { submitSteamValidation?: boolean }, scan?: Parameters<typeof analyzeIntegrity>[1]) => {
      assert.equal(options?.submitSteamValidation, false)
      return analyzeIntegrity(options, scan)
    },
    compatibility: analyzeLaunchCompatibility
  }
  const stages: string[] = []
  const guard = createLaunchGuard(runtime, stage => stages.push(stage))
  await assert.rejects(runAction('Launch'), /启动守卫/)
  busy = true
  assert.match((await guard.inspect()).findings[0].title, /运行/)
  assert.deepEqual(stages.splice(0), ['identity'])
  busy = false
  const pending = path.join(freeze, 'reports', 'mod-packages', 'pending.json')
  await write(pending, '{}')
  const interrupted = await guard.inspect()
  assert(!interrupted.canLaunch)
  assert.match(interrupted.findings[0].title, /安装状态/)
  await fs.unlink(pending)
  const unsettled = path.join(freeze, 'metadata', 'dedup-pending.json')
  await write(unsettled, '{}')
  const paused = await guard.inspect()
  assert(!paused.canLaunch)
  assert.match(paused.findings[0].title, /去重/)
  await fs.unlink(unsettled)
  const latest = await guard.inspect()
  assert.equal(latest.context?.path, other)
  assert.equal(latest.contexts.length, 3)
  assert(!latest.canLaunch && !latest.repair)
  await assert.rejects(guard.inspect(path.join(freeze, 'unlisted.ini')), /已变化/)
  const preview = await guard.inspect(save)
  assert.equal(preview.version, config.Version)
  assert(preview.compatibilityPath)
  assert.match(await fs.readFile(preview.compatibilityPath, 'utf8'), /游戏核心复用本轮已核验的 SHA-256/)
  assert.equal(preview.installedMods, 2)
  assert(preview.findings.some(item => item.category === 'dependency' && item.severity === 'blocker'))
  assert.deepEqual(preview.repair?.orderedModIds, ['Library', 'Addon'], JSON.stringify(preview.findings))
  await assert.rejects(guard.launch(preview.token, true), /阻断/)
  assert.equal(await fs.readFile(save, 'utf8'), data)
  const stale = await guard.inspect(save)
  await fs.appendFile(save, '\n')
  await assert.rejects(guard.repair(stale.token), /变化/)
  await write(save, data)
  const blockedRepair = await guard.inspect(save)
  busy = true
  await assert.rejects(guard.repair(blockedRepair.token))
  assert.equal(await fs.readFile(save, 'utf8'), data)
  busy = false
  const ready = await guard.inspect(save)
  const result = await guard.repair(ready.token)
  assert(result.ok && result.backupPath)
  await assert.rejects(guard.repair(ready.token), /失效/)
  assert.equal(await fs.readFile(result.backupPath, 'utf8'), data)
  assert.equal(await fs.readFile(other, 'utf8'), data.replace('Addon', 'Missing'))
  const fixed = await guard.inspect(save)
  assert(fixed.timing && fixed.timing.total >= 0)
  assert(fixed.timing.integrity >= 0 && fixed.timing.compatibility >= 0)
  assert(fixed.timing.integrity + fixed.timing.compatibility <= fixed.timing.total + 1)
  assert(fixed.canLaunch && !fixed.repair, JSON.stringify(fixed.findings))
  assert.deepEqual(fixed.context?.modIds, ['Library', 'Addon'])
  assert.equal(preparations, 0)
  stages.length = 0
  await guard.launch(fixed.token, true)
  assert.equal(preparations, 1)
  assert.deepEqual(stages, ['waitingSteam', 'identity', 'integrity', 'compatibility', 'review', 'starting'])
  await assert.rejects(guard.launch(fixed.token, true), /失效/)
  assert.equal(fixed.localModsOnly, true)
  assert.deepEqual(starts[0].args, ['-cachedir=' + cache, '-modfolders', 'mods'])
  assert.deepEqual(starts[0].session, {
    directory: path.join(userData, 'game-sessions'), context: 'save', contextPath: save,
    modIds: ['Library', 'Addon'], installedIds: ['Addon', 'Library'], monitorVram: true
  })
  assert(result.operationId)
  await assert.rejects(undoModProfile('different-operation', runtime.processes), /拒绝撤销/)
  busy = true
  await assert.rejects(undoModProfile(result.operationId, runtime.processes), /运行/)
  busy = false
  assert((await undoModProfile(result.operationId, runtime.processes)).ok)
  assert.equal(await fs.readFile(save, 'utf8'), data)
  const fakeSaves = path.join(cache, 'Saves')
  const parked = path.join(cache, 'HiddenSaves')
  await fs.rename(fakeSaves, parked)
  try {
    const inferred = await guard.inspect()
    assert.equal(inferred.context?.kind, 'server')
    assert.equal(inferred.localModsOnly, true)
  } finally { await fs.rename(parked, fakeSaves) }
  const serverReview = await guard.inspect(server)
  assert(serverReview.canLaunch, JSON.stringify(serverReview.findings))
  await guard.launch(serverReview.token, true)
  assert.equal(starts[1].session.context, 'server')
  // Selecting a server checklist still launches to the local menu.
  assert.equal(serverReview.localModsOnly, true)
  assert.deepEqual(starts[1].args, ['-cachedir=' + cache, '-modfolders', 'mods'])
  assert.equal(starts[1].session.contextPath, server)
  const staleIdentity = await guard.inspect(server)
  await write(metadata, JSON.stringify({ ...config, GameJarSHA256: '0'.repeat(64) }))
  await assert.rejects(guard.launch(staleIdentity.token, true), /变化/)
  assert.equal(preparations, 2)
  assert((await guard.inspect(server)).findings.some(f => f.severity === 'blocker' && f.category === 'identity'))
  await write(metadata, JSON.stringify(config))
  const dependency = path.join(mods, 'Library', 'common', 'mod.info')
  const originalDependency = await fs.readFile(dependency, 'utf8')
  const staleClient = await guard.inspect(server)
  client = path.join(freeze, 'replacement')
  await assert.rejects(guard.launch(staleClient.token, true), /变化/)
  client = steam.steamPath
  assert.equal(preparations, 2)
  const coldLogin = await guard.inspect(server)
  stages.length = 0
  onLogin = async () => { await fs.appendFile(dependency, 'incompatible=Addon\n') }
  await assert.rejects(guard.launch(coldLogin.token, true), /变化/)
  assert.deepEqual(stages, ['waitingSteam', 'identity', 'integrity', 'compatibility', 'review'])
  onLogin = undefined
  await write(dependency, originalDependency)
  const duringLogin = await guard.inspect(server)
  waitedForSteam = true
  stages.length = 0
  onStart = async () => { await fs.appendFile(dependency, 'incompatible=Addon\n') }
  await assert.rejects(guard.launch(duringLogin.token, true), /变化/)
  assert.equal(stages.filter(stage => stage === 'integrity').length, 2)
  assert.equal(starts.length, 2)
  await write(dependency, originalDependency)
  waitedForSteam = false
  const lastCheck = await guard.inspect(server)
  onStart = async () => { await fs.appendFile(exe, 'changed') }
  await assert.rejects(guard.launch(lastCheck.token, true), /变化/)
  onStart = undefined
  assert(!(await guard.inspect(server)).canLaunch)
  assert.equal(starts.length, 2)
  await write(exe, 'plain text, cannot run')

  // A reused identity digest is never sufficient for final dispatch.
  const lastJar = await guard.inspect(server)
  const jarBytes = await fs.readFile(jar)
  onStart = async () => { await fs.appendFile(jar, 'changed') }
  await assert.rejects(guard.launch(lastJar.token, true), /变化/)
  onStart = undefined
  assert.equal(starts.length, 2)
  await fs.writeFile(jar, jarBytes)

  // Capture frozen reports before switching the isolated settings. Both Steam
  // analyzers are replaced so nothing can reach a real installation.
  const integrity = await analyzeIntegrity({ submitSteamValidation: false })
  const { report } = await analyzeLaunchCompatibility(server)
  await write(settings, JSON.stringify({ managerRoot: root, activeSource: 'Steam' }))
  const original = createLaunchGuard({
    ...runtime,
    integrity: async options => {
      assert.equal(options?.submitSteamValidation, false)
      return { ...integrity, source: 'Steam', verdict: 'unknown', findings: [{ ...integrity.findings[0], severity: 'unknown', category: 'external' }] }
    },
    compatibility: async () => ({ report: { ...report, source: 'Steam', analysisContext: null }, contexts: [] })
  })
  const first = await original.inspect()
  assert.equal(installationChecks, 1)
  const beforeOriginal = preparations
  assert(first.canLaunch && first.requiresAcknowledgement && !first.repair)
  await assert.rejects(original.launch(first.token, false), /核对/)
  await original.launch((await original.inspect()).token, true)
  assert.equal(starts.length, 3)
  assert.equal(starts[2].source, 'Steam')
  assert.deepEqual(starts[2].args, [])
  assert.equal(starts[2].session.context, 'installed')
  assert.equal(starts[2].session.monitorVram, true)
  assert.equal(preparations, beforeOriginal)
  console.log('PASS launch guard fixture: scoped checks, consent, stale state, backup/undo, identity, process and mock dispatch')
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
