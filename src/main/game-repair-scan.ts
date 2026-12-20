import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FreezeVersionSummary, LauncherSnapshot, SteamInstallation } from '../shared/types'
import { batches, checkConfig, directory, identity, location, same, stamp, verify, type Resource } from './dedup-files'
import { assertDedupSettled } from './dedup-service'
import { readGameIdentity } from './game-identity'
import { assertPackagesSettled, assertSegment, inspectPath, readRegularFile, sha } from './incremental-files'

export type GameRepairOptions = {
  snapshot(): Promise<LauncherSnapshot>
  versions(): Promise<FreezeVersionSummary[]>
  steam(): Promise<Pick<SteamInstallation, 'detected' | 'gamePath' | 'version' | 'buildId'>>
  check(): Promise<void>
}

const core = 'projectzomboid.jar'
const key = (value: string) => value.toLowerCase()
const rootFiles = new Set([
  core, 'ProjectZomboid64.exe', 'ProjectZomboid64.json', 'ProjectZomboid64.bat', 'ProjectZomboid64ShowConsole.bat',
  'ProjectZomboidOpenGLDebug64.bat', 'ProjectZomboidServer.bat', 'ProjectZomboid32.exe', 'ProjectZomboid32.json', 'ProjectZomboid32.bat',
  'PZBullet64.dll', 'PZClipper64.dll', 'PZPathFind64.dll', 'PZPopMan64.dll', 'ZNetJNI64.dll', 'ZNetNoSteam64.dll',
  'Lighting64.dll', 'bink2w64.dll', 'bink64.dll', 'fmod.dll', 'fmodintegration64.dll', 'fmodstudio.dll', 'imgui-java64.dll',
  'jassimp64.dll', 'jnidispatch.dll', 'RakNet64.dll', 'steam_api64.dll', 'stdlib.lua', 'stdlib.lbc', 'steam_appid.txt',
  'terms and conditions.txt'
].map(key))

function withinGame(parts: string[]) {
  if (parts.length === 1) return rootFiles.has(key(parts[0]))
  // The shipped Lua logging system is game code, not a user log directory.
  if (/^media\/lua\/shared\/Logs\/IS(?:LogSystem|PerkLog)\.lua$/i.test(parts.join('/'))) return true
  return /^(?:media|jre64|license|launcher)$/i.test(parts[0]) &&
    !parts.some(segment => /^(?:mods?|workshop|saves?|profiles?|screenshots?|user(?:data)?|backups?|cache|logs?)$/i.test(segment))
}

// This is a repair of the existing game manifest. Do not infer new baseline
// entries from a donor directory, which may contain plugins and personal files.
function parseGameList(raw: Buffer) {
  const lines = raw.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.shift() !== '"RelativePath","Length","SHA256"') throw new Error('无法读取游戏文件基线。')
  const rows = new Map<string, Resource>()
  const seen = new Set<string>()
  let skipped = 0
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^"([^"]+)","(\d+)","([a-f0-9]{64})"$/i.exec(line)
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('游戏文件基线格式异常。')
    const parts = match[1].split(/[\\/]/)
    parts.forEach(assertSegment)
    const file = parts.join(path.sep)
    if (seen.has(key(file))) throw new Error('发现重复的游戏文件基线路径。')
    seen.add(key(file))
    if (!withinGame(parts)) { skipped++; continue }
    rows.set(key(file), { file, bytes: Number(match[2]), hash: match[3].toUpperCase() })
  }
  const jar = rows.get(core)
  if (!jar?.bytes) throw new Error('游戏基线缺少 projectzomboid.jar，无法确认所需的核心文件。')
  return { rows, jar, skipped }
}

async function managedVersion(manager: string, root: string) {
  const loc = location(manager, root)
  for (const dir of [loc.root, loc.version, loc.game, loc.meta, path.dirname(loc.baseline)]) await directory(dir)
  await assertDedupSettled(root)
  const metadata = await readRegularFile(loc.config)
  const config = checkConfig(loc, metadata)
  const baseline = await readRegularFile(loc.baseline)
  const { rows, jar, skipped } = parseGameList(baseline)
  const version = config.Version
  const buildId = config.BuildID
  if (!version || !/^\d+\.\d+\.\d+$/.test(version) || !buildId || !/^[1-9]\d*$/.test(buildId) ||
      (config.GameJarSHA256 && key(config.GameJarSHA256) !== key(jar.hash))) {
    throw new Error('版本、Build ID 或游戏核心指纹与冻结信息不一致。')
  }
  const game = loc.game
  const digest = stamp([root, sha(metadata), sha(baseline), identity(await fs.lstat(game, { bigint: true }))])
  return { loc, game, config, digest, rows, jar, skipped, version, buildId }
}

export type GameTarget = Awaited<ReturnType<typeof gameTarget>>

export async function gameTarget(snapshot: LauncherSnapshot, versions: FreezeVersionSummary[], expected: string) {
  const manager = snapshot.managerRoot
  const current = snapshot.config
  const registration = versions.find(v => v.isActive && v.freezeRoot === expected)
  if (!manager || !current || snapshot.activeSource !== 'Frozen' || !snapshot.isHealthy || current.FreezeRoot !== expected ||
      registration?.origin !== 'Managed' || !registration.managerRoot || !same(registration.managerRoot, manager) ||
      !registration.isHealthy || registration.storageMode !== 'FullCopy') throw new Error('请先选择本库已登记的完整冻结版。')
  const target = await managedVersion(manager, expected)
  if (target.version !== current.Version || target.buildId !== current.BuildID || !same(target.game, current.GamePath) ||
      (target.config.StorageMode ?? 'FullCopy') !== 'FullCopy' || await inspectPath(target.loc.refs)) {
    throw new Error('当前版本登记已变化或仍有去重引用，请先重新检查。')
  }
  const reports = path.join(expected, 'reports', 'game-repair')
  await directory(reports, true)
  const pending = path.join(reports, 'pending.json')
  if (!await inspectPath(pending)) await assertPackagesSettled(expected)
  return { ...target, reports, pending }
}

// Fast scan never opens an unrelated game asset. Verify the core separately
// and hash every candidate for publication against the destination baseline.
export async function listMissing(target: GameTarget) {
  const dirs = new Map<string, Promise<boolean>>()
  const results = await batches([...target.rows.values()], async row => {
    const file = path.join(target.game, row.file)
    const parent = path.dirname(file)
    if (!dirs.has(parent)) dirs.set(parent, directory(parent, true))
    const current = await dirs.get(parent) ? await inspectPath(file) : null
    if (!current) return row
    if (!current.isFile()) throw new Error('基线路径已被其他类型的文件占用。' + row.file)
    if (row === target.jar) await verify(file, row)
    return Number(current.size) !== row.bytes ? false : null
  })
  return { missing: results.filter((r): r is Resource => !!r), sizeDrift: results.filter(r => r === false).length }
}

export type GameDonor = Awaited<ReturnType<typeof gameDonor>>

export async function gameDonor(options: GameRepairOptions, versions: FreezeVersionSummary[], sourceId: string,
  target: GameTarget, missing: Resource[]) {
  let source: { game: string; version: string; buildId: string; digest: string }
  if (sourceId === 'Steam') {
    const steam = await options.steam()
    if (!steam.detected || !steam.gamePath) throw new Error('无法定位本机 Steam 游戏文件。')
    await directory(steam.gamePath)
    source = { game: steam.gamePath, version: steam.version, buildId: steam.buildId,
      digest: identity(await fs.lstat(steam.gamePath, { bigint: true })) }
  } else {
    const row = versions.find(v => v.id === sourceId)
    if (row?.origin !== 'Managed' || !row.isHealthy || row.isActive || !row.managerRoot || !same(row.managerRoot, target.loc.root) ||
        row.storageMode === 'ThinReference' || row.shareInstallStatus === 'Quarantined') {
      throw new Error('请选择本库中另一个健康且独立的游戏来源。')
    }
    const donor = await managedVersion(target.loc.root, row.freezeRoot)
    await assertPackagesSettled(row.freezeRoot)
    for (const missingFile of [target.jar, ...missing]) {
      const entry = donor.rows.get(key(missingFile.file))
      if (entry?.hash !== missingFile.hash || entry.bytes !== missingFile.bytes) throw new Error('来源基线不匹配。' + missingFile.file)
    }
    source = donor
  }
  if (source.version !== target.version || source.buildId !== target.buildId) throw new Error('来源版本或 Build ID 不匹配。')
  const nested = (parent: string, child: string) => key(path.resolve(child) + path.sep).startsWith(key(path.resolve(parent) + path.sep))
  if (nested(target.loc.version, source.game) || nested(source.game, target.loc.version)) throw new Error('游戏来源与目标目录重叠。')
  const jar = path.join(source.game, core)
  const known = await verify(jar, target.jar)
  const binary = await readGameIdentity(source.game, source.buildId, null)
  if (binary.source !== 'binary' || binary.version !== target.version || binary.jarSha256 !== target.jar.hash ||
      (target.config.Revision && target.config.Revision !== binary.revision)) throw new Error('来源游戏核心与冻结时的实际版本不符。')
  const files = await batches(missing, async row => {
    const file = path.join(source.game, row.file)
    await directory(path.dirname(file))
    return { ...row, from: await verify(file, row) }
  })
  return { game: source.game, files, digest: stamp([source.game, source.digest, known, files]) }
}
