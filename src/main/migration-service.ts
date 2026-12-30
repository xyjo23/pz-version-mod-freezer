import { discoverLocalMods, modInventoryCounts } from './mod-resolver'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app } from 'electron'

import type { ActionResult, FreezeConfig, LauncherAction, MigrationPreview, MigrationRequest, SteamInstallation } from '../shared/types'
import { readGameIdentity } from './game-identity'
import { managedNativeExclusions } from './experimental-agents'
import { analyzeQuickMigration, materializeQuickMigration } from './quick-migration-service'
import { frozenLaunchArguments } from './launch-arguments'
import { assertPathWithin, atomicWriteJsonIfChanged, isPathWithin } from './safe-write'
import { detectSteamInstallation } from './steam-service'
import { assertGameIdle } from './launch-guard-process'
import { assertServerSettled } from './server-management'
import { assertDedupSettled, deduplicateNewCopy } from './dedup-service'
import { batches, directory, fileInfo, identity, location, readReceipt } from './dedup-files'
import { assertPackagesSettled, inspectPath, readRegularFile } from './incremental-files'
import { activateVersion, getSnapshot, listVersionsReadOnly } from './vault-service'
import { checkConfirmation, checkDestination, consumeConfirmation, issueConfirmation, type ConfirmedMigration, type Inspection } from './migration-confirmation'

import { checkExcludedGameFiles, MigrationProgress, type MigrationControl } from './migration-progress'
export type { MigrationControl, MigrationSnapshot } from './migration-progress'

const safeName = (value: string): string => value.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').replace(/^\.+|\.+$/g, '').slice(0, 80)
const safeProfileId = (value: string): string => {
  const ascii = value.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[_\.]+|[_\.]+$/g, '').slice(0, 55)
  const digest = createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 10)
  return `${ascii || 'profile'}_${digest}`
}
const isAsciiPath = (value: string): boolean => /^[\x20-\x7E]+$/.test(value)
const timeStamp = (): string => new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
const METADATA_ALLOWANCE_BYTES = 16 * 1024 * 1024
const MINIMUM_FREE_RESERVE_BYTES = 64 * 1024 * 1024
const PROTECTED_ROOT_EXTENSIONS = new Set(['.ini', '.json', '.db', '.cfg', '.properties'])

// A later preview is a fresh inspection. Only coalesce work while a
// directory walk is actually in flight, including during fast label edits.
const sizeReads = new Map<string, Promise<number>>()

const directoryBytes = async (root: string): Promise<number> => {
  if (!existsSync(root)) return 0
  let total = 0
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) pending.push(entryPath)
      else if (entry.isFile()) total += (await fs.stat(entryPath)).size
    }
  }
  return total
}

const sharedDirectoryBytes = (root: string): Promise<number> => {
  const key = path.resolve(root).toLowerCase()
  const pending = sizeReads.get(key)
  if (pending) return pending
  const value = directoryBytes(root).finally(() => {
    // An independent execution may already have started a new walk.
    if (sizeReads.get(key) === value) sizeReads.delete(key)
  })
  sizeReads.set(key, value)
  return value
}

const availableBytes = async (root: string): Promise<number> => {
  const injected = process.env.PZ_MIGRATION_TEST_AVAILABLE_BYTES
  if (injected !== undefined) {
    const parsed = Number(injected)
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error('PZ_MIGRATION_TEST_AVAILABLE_BYTES 必须是非负数字。')
    return Math.floor(parsed)
  }
  const stats = await fs.statfs(root, { bigint: true })
  return Number(stats.bavail * stats.bsize)
}

const assessSpace = async (managerRoot: string, estimatedWriteBytes: number): Promise<NonNullable<MigrationPreview['space']>> => {
  const requiredBytes = Math.max(0, Math.ceil(estimatedWriteBytes)) + METADATA_ALLOWANCE_BYTES
  const reserveBytes = Math.max(MINIMUM_FREE_RESERVE_BYTES, Math.ceil(requiredBytes * 0.05))
  const freeBytes = await availableBytes(managerRoot)
  return { requiredBytes, reserveBytes, availableBytes: freeBytes, sufficient: freeBytes >= requiredBytes + reserveBytes }
}

const formatBytes = (bytes: number): string => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

const mutableBackupBytes = async (sourceCache: string): Promise<number> => {
  if (!existsSync(sourceCache)) return 0
  let total = await sharedDirectoryBytes(path.join(sourceCache, 'Saves'))
  for (const entry of await fs.readdir(sourceCache, { withFileTypes: true })) {
    if (!entry.isFile() || !PROTECTED_ROOT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
    total += (await fs.stat(path.join(sourceCache, entry.name))).size
  }
  return total
}

const workshopModBytes = async (workshopPath: string | null): Promise<number> => {
  if (!workshopPath || !existsSync(workshopPath)) return 0
  const projects = (await fs.readdir(workshopPath, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  const sizes = await Promise.all(projects.map((project) => sharedDirectoryBytes(path.join(workshopPath, project.name, 'mods'))))
  return sizes.reduce((sum, size) => sum + size, 0)
}

const frozenSafeCopyBytes = async (sourceRoot: string, config: FreezeConfig, protectSaves: boolean): Promise<number> => {
  const [game, cache, manifests, metadata] = await Promise.all([
    sharedDirectoryBytes(config.GamePath || path.join(sourceRoot, 'game')),
    sharedDirectoryBytes(config.CachePath || path.join(sourceRoot, 'cache')),
    sharedDirectoryBytes(path.join(sourceRoot, 'manifests')),
    directoryBytes(path.join(sourceRoot, 'metadata'))
  ])
  const backup = protectSaves ? await mutableBackupBytes(config.CachePath || path.join(sourceRoot, 'cache')) : 0
  return game + cache + manifests + metadata + backup
}

const steamSafeCopyBytes = async (steam: SteamInstallation, protectSaves: boolean): Promise<number> => {
  const [game, cache, workshop] = await Promise.all([
    steam.gamePath ? sharedDirectoryBytes(steam.gamePath) : 0,
    steam.cachePath ? sharedDirectoryBytes(steam.cachePath) : 0,
    workshopModBytes(steam.workshopPath)
  ])
  const backup = protectSaves && steam.cachePath ? await mutableBackupBytes(steam.cachePath) : 0
  return game + cache + workshop + backup
}

const buildTargetPath = (managerRoot: string, version: string, buildId: string, label?: string): string => {
  const name = label?.trim()
    ? safeProfileId(label.trim())
    : `B${safeName(version)}_build${safeName(buildId)}_${timeStamp()}`
  return path.join(managerRoot, 'frozen', name)
}

const readFrozenConfig = async (freezeRoot: string): Promise<FreezeConfig> => {
  const raw = (await readRegularFile(path.join(freezeRoot, 'metadata', 'freeze.json'))).toString('utf8')
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as FreezeConfig
}

type FrozenSource = { root: string; config: FreezeConfig; excludeRootFiles: string[] }

const resolveFrozenSource = async ({ sourceId, mode }: MigrationRequest): Promise<FrozenSource | null> => {
  if (!sourceId) return null
  const version = (await listVersionsReadOnly()).find((candidate) => candidate.id === sourceId)
  if (!version?.isHealthy || version.shareInstallStatus === 'Quarantined') return null
  const root = version.freezeRoot
  const config = await readFrozenConfig(root)
  if (config.ShareInstallStatus === 'Quarantined') return null
  await assertDedupSettled(root)
  await assertPackagesSettled(root)
  if (config.StorageMode !== 'ThinReference') {
    // Match the launcher's registered locations, including after an external copy was moved.
    config.FreezeRoot = root
    config.GamePath = path.join(root, 'game')
    config.CachePath = path.join(root, 'cache')
    config.ManifestPath = path.join(root, 'manifests')
    await Promise.all([directory(root), directory(config.GamePath), directory(config.CachePath), directory(config.ManifestPath, true)])
    await assertServerSettled(config)
  }
  const excludeRootFiles = mode !== 'FastLink' && config.StorageMode !== 'ThinReference'
    ? await managedNativeExclusions(app.getPath('userData'), config)
    : []
  await checkExcludedGameFiles(path.join(root, 'manifests'), excludeRootFiles)
  return { root, config, excludeRootFiles }
}

const migrationSteps = (request: MigrationRequest): string[] => request.mode === 'Deduplicate'
  ? ['按完整复制检查峰值空间', '复制游戏并隔离缓存、存档和 MOD', '按基线校验游戏资源，接入本库只读对象仓后再切换']
  : request.mode === 'SafeCopy'
    ? ['验证来源、目标空间与版本元数据', '完整复制游戏、独立缓存与本地 MOD', '登记新版本并写入隔离配置']
    : ['分析存档、服务器配置、MOD 依赖和文件体积', '引用不可变游戏核心与启用 MOD，仅复制存档和配置', '写入基础版本依赖并执行身份复核']

async function validateLibrary(root: string, ...sources: Array<string | undefined | null>) {
  await directory(root)
  for (const name of ['frozen', '.staging', 'incomplete', 'save-backups']) {
    await directory(path.join(root, name), true)
  }
  for (const dir of sources) {
    if (!dir) continue
    const actual = existsSync(dir) ? await fs.realpath(dir) : dir
    const relative = path.relative(actual, root)
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
      throw new Error('版本库不能位于游戏、缓存或工坊来源目录内。')
    }
  }
}

export const previewMigration = async (request: MigrationRequest): Promise<MigrationPreview> => {
  try {
    const inspection = await inspectMigration(request)
    const confirmationToken = await issueConfirmation(request, inspection)
    const { steam: _steam, ...preview } = inspection
    return { ...preview, confirmationToken }
  } catch (error) {
    return {
      canRun: false, mode: request.mode, sourceLabel: '迁移受阻', sourcePath: null, targetPath: null,
      warnings: [error instanceof Error ? error.message : String(error)], steps: migrationSteps(request)
    }
  }
}

const inspectMigration = async (request: MigrationRequest): Promise<Inspection> => {
  if (!['SafeCopy', 'FastLink', 'Deduplicate'].includes(request.mode)) throw new Error('无法识别的迁移模式。')
  if (!['Steam', 'Frozen'].includes(request.sourceType) || typeof request.protectSaves !== 'boolean' ||
      (request.sourceType === 'Steam' ? !!request.sourceId : typeof request.sourceId !== 'string') ||
      (request.label !== undefined && (typeof request.label !== 'string' || request.label.length > 256 || /[\x00-\x1f]/.test(request.label)))) {
    throw new Error('迁移来源、名称或保护设置无效，请重新预检。')
  }
  const snapshot = await getSnapshot()
  const warnings: string[] = []
  if (request.mode === 'Deduplicate') warnings.push('先完整复制，再共享相同的只读游戏资源。请保留完整副本所需空间，勿直接修改共享文件。')
  if (!request.label?.trim()) warnings.push('请为新版本填写一个便于识别的名称；版本号只作为技术信息显示。')
  if (!snapshot.managerRoot) {
    return { canRun: false, sourceLabel: '未选择来源', sourcePath: null, targetPath: null, mode: request.mode, warnings: ['请先选择版本管理目录。'], steps: migrationSteps(request) }
  }

  if (request.sourceType === 'Steam') {
    const steam = await detectSteamInstallation()
    if (!steam.detected || !steam.gamePath) {
      return { canRun: false, sourceLabel: 'Steam 原版', sourcePath: steam.gamePath, targetPath: null, mode: request.mode, warnings: [steam.issue ?? '未检测到 Steam 原版。'], steps: migrationSteps(request) }
    }
    await validateLibrary(snapshot.managerRoot, steam.gamePath, steam.cachePath, steam.workshopPath)
    if (request.mode === 'FastLink') warnings.push('Steam 原版会自动更新，不能作为薄版本的稳定基础；请先创建完整冻结版。')
    if (steam.cachePath) warnings.push(request.protectSaves
      ? '存档保护已开启，迁移前将额外创建存档快照。'
      : '存档将独立复制。如需额外快照，请先在设置中开启存档保护。')
    const targetPath = buildTargetPath(snapshot.managerRoot, steam.version, steam.buildId, request.label)
    if (existsSync(targetPath)) warnings.push('目标版本目录已经存在，请修改新版本目录名称。')
    if (!isAsciiPath(targetPath)) warnings.push('Project Zomboid 无法可靠解析含中文或其他非 ASCII 字符的 -cachedir 路径；请把版本管理目录移动到纯英文路径。')
    let space: MigrationPreview['space']
    if (request.label?.trim()) {
      try {
        space = await assessSpace(snapshot.managerRoot, await steamSafeCopyBytes(steam, request.protectSaves))
        if (!space.sufficient) warnings.push(`目标磁盘空间不足：预计写入 ${formatBytes(space.requiredBytes)}，还需保留 ${formatBytes(space.reserveBytes)} 安全余量，当前可用 ${formatBytes(space.availableBytes)}。`)
      } catch (error) {
        warnings.push(`无法确认目标磁盘可用空间：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {
      canRun: request.mode !== 'FastLink' && Boolean(request.label?.trim()) && !existsSync(targetPath) && isAsciiPath(targetPath) && space?.sufficient === true,
      sourceLabel: `Steam 原版 ${steam.version}`,
      steam,
      sourcePath: steam.gamePath,
      targetPath,
      mode: request.mode,
      warnings,
      steps: migrationSteps(request),
      space
    }
  }

  const source = await resolveFrozenSource(request)
  if (!source) {
    return { canRun: false, sourceLabel: '冻结版本', sourcePath: null, targetPath: null, mode: request.mode, warnings: ['所选冻结版本缺失、已隔离或不可用。请先检查版本健康状态。'], steps: migrationSteps(request) }
  }
  await validateLibrary(snapshot.managerRoot, source.root)
  if (source.excludeRootFiles.length) {
    warnings.push('仅本版本授权的 ZombieBuddy 原生加载器不会复制。新版本保留 MOD 缓存，如需使用请在实验功能中重新安装。')
  }
  if (source.config.StorageMode === 'ThinReference') {
    warnings.push('当前来源本身是薄版本。为避免形成依赖链，请选择它所依赖的完整冻结版。')
  }
  warnings.push(request.protectSaves
    ? '存档保护已开启，迁移前将额外创建存档快照。'
    : '存档将独立复制。如需额外快照，请先在设置中开启存档保护。')
  const targetPath = buildTargetPath(snapshot.managerRoot, source.config.Version ?? 'unknown', source.config.BuildID ?? 'unknown', request.label)
  if (existsSync(targetPath)) warnings.push('目标版本目录已经存在，请修改新版本目录名称。')
  if (!isAsciiPath(targetPath)) warnings.push('Project Zomboid 无法可靠解析含中文或其他非 ASCII 字符的 -cachedir 路径；请把版本管理目录移动到纯英文路径。')
  let analysis: MigrationPreview['analysis']
  if (request.mode === 'FastLink' && source.config.StorageMode !== 'ThinReference') {
    try {
      const plan = await analyzeQuickMigration(source.root, source.config)
      analysis = plan.analysis
      if (path.parse(plan.sourceCachePath).root.toLowerCase() !== path.parse(targetPath).root.toLowerCase()) {
        analysis = {
          ...analysis,
          estimatedWriteBytes: analysis.estimatedWriteBytes + analysis.referencedModBytes,
          estimatedSavedBytes: Math.max(0, analysis.estimatedSavedBytes - analysis.referencedModBytes)
        }
        warnings.push('目标版本与基础 MOD 不在同一磁盘卷，NTFS 硬链接不可用；所需 MOD 将回退为真实复制。')
      }
      warnings.push(`快速薄版本依赖基础冻结版“${source.config.DisplayName?.trim() || path.basename(source.root)}”；基础版本不可移动或删除。`)
      if (analysis.fallbackToAllMods) warnings.push('没有找到存档或服务器 MOD 上下文，将引用全部已安装 MOD，空间节省仍主要来自游戏核心。')
      if (analysis.missingModIds.length) warnings.push(`启用列表中有 ${analysis.missingModIds.length} 个 Mod ID 未安装；快速版本会保留缺失证据并挂接当前全部已安装 MOD，但不会补全这些缺失内容：${analysis.missingModIds.slice(0, 8).join('、')}`)
    } catch (error) {
      warnings.push(`快速迁移分析失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let space: MigrationPreview['space']
  if (request.label?.trim()) {
    try {
      const estimatedWriteBytes = request.mode === 'FastLink'
        ? analysis
          ? analysis.estimatedWriteBytes + (request.protectSaves ? await mutableBackupBytes(source.config.CachePath || path.join(source.root, 'cache')) : 0)
          : undefined
        : await frozenSafeCopyBytes(source.root, source.config, request.protectSaves)
      if (estimatedWriteBytes !== undefined) {
        space = await assessSpace(snapshot.managerRoot, estimatedWriteBytes)
        if (!space.sufficient) warnings.push(`目标磁盘空间不足：预计写入 ${formatBytes(space.requiredBytes)}，还需保留 ${formatBytes(space.reserveBytes)} 安全余量，当前可用 ${formatBytes(space.availableBytes)}。`)
      }
    } catch (error) {
      warnings.push(`无法确认目标磁盘可用空间：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    canRun: Boolean(request.label?.trim()) && !existsSync(targetPath) && isAsciiPath(targetPath) && source.config.StorageMode !== 'ThinReference' && (request.mode !== 'FastLink' || Boolean(analysis)) && space?.sufficient === true,
    sourceLabel: source.config.DisplayName?.trim() || `冻结版本 ${source.config.Version ?? request.sourceId}`,
    sourcePath: source.root,
    targetPath,
    mode: request.mode,
    warnings,
    steps: migrationSteps(request),
    analysis,
    space
  }
}

const backupMutableData = async (progress: MigrationProgress, managerRoot: string, sourceCache: string, sourceLabel: string): Promise<string | null> => {
  if (!existsSync(sourceCache)) return null
  const id = randomUUID()
  const backupRoot = path.join(managerRoot, 'save-backups', '.pz-save-migration-' + id)
  const published = path.join(managerRoot, 'save-backups', `${timeStamp()}_${safeName(sourceLabel)}_${id.slice(0, 8)}`)
  await fs.mkdir(path.dirname(backupRoot), { recursive: true })
  await directory(path.dirname(backupRoot))
  await fs.mkdir(backupRoot)
  await progress.watchDirectory(backupRoot, false, true)
  const saves = path.join(sourceCache, 'Saves')
  if (await directory(saves, true)) await progress.copyTree(saves, path.join(backupRoot, 'Saves'), '迁移前存档')
  await progress.begin('备份迁移前的配置和数据库')
  const rootFiles = await fs.readdir(sourceCache, { withFileTypes: true })
  for (const entry of rootFiles) {
    if (!entry.isFile() || !PROTECTED_ROOT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
    await progress.checkpoint()
    // A user-owned backup.json must not occupy or be overwritten by the
    // launcher's snapshot receipt.
    const dir = entry.name.toLowerCase() === 'backup.json' ? path.join(backupRoot, 'root-config') : backupRoot
    if (dir !== backupRoot) {
      await fs.mkdir(dir)
      await progress.watchDirectory(dir, false, true)
    }
    await progress.transfer(path.join(sourceCache, entry.name), path.join(dir, entry.name))
  }
  await progress.checkpoint()
  await assertGameIdle()
  await directory(backupRoot)
  if (await inspectPath(path.join(backupRoot, 'backup.json')) || await inspectPath(published)) throw new Error('备份目录已被占用。')
  await atomicWriteJsonIfChanged(path.join(backupRoot, 'backup.json'), {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    sourceCache,
    sourceLabel,
    policy: 'Saves plus root configuration and database files; no automatic deletion'
  })
  await fs.rename(backupRoot, published)
  progress.releaseBackup(backupRoot)
  return published
}

const writeRegisteredConfig = async (
  progress: MigrationProgress,
  managerRoot: string,
  workingRoot: string,
  targetRoot: string,
  sourceConfig: FreezeConfig,
  mode: MigrationRequest['mode'],
  displayName: string,
  overrides: Partial<FreezeConfig> = {}
): Promise<FreezeConfig> => {
  const config: FreezeConfig & Record<string, unknown> = {
    ...sourceConfig,
    DisplayName: displayName.trim(),
    ManagerRoot: managerRoot,
    FreezeRoot: targetRoot,
    GamePath: path.join(targetRoot, 'game'),
    CachePath: path.join(targetRoot, 'cache'),
    ManifestPath: path.join(targetRoot, 'manifests'),
    ReportPath: path.join(targetRoot, 'reports'),
    BackupPath: path.join(targetRoot, 'backups'),
    Created: new Date().toISOString(),
    LaunchArguments: frozenLaunchArguments(sourceConfig.LaunchArguments, path.join(targetRoot, 'cache')),
    MigrationMode: mode,
    SourceFreezeRoot: sourceConfig.FreezeRoot,
    StorageMode: 'FullCopy',
    ShareInstallStatus: undefined,
    SharePackageID: undefined,
    SharePackageDigest: undefined,
    ...overrides
  }
  for (const name of ['metadata', 'reports', 'backups']) await progress.prepareDirectory(path.join(workingRoot, name))
  await progress.writeGenerated(path.join(workingRoot, 'metadata', 'freeze.json'), config)
  return config
}

// Copying preserves file modes. Only undo the pool's read-only flag on
// distinct files in staging. A source file that was read-only stays that way.
async function restoreCopiedModes(sourceRoot: string, destination: string, progress: MigrationProgress) {
  const loc = location(path.dirname(path.dirname(sourceRoot)), sourceRoot)
  const rows = readReceipt(loc, await readRegularFile(loc.refs), await readRegularFile(loc.baseline))
  await progress.begin('还原共享资源的独立权限')
  const restore = async (row: typeof rows[number]) => {
    const file = path.join(destination, row.file)
    await directory(path.dirname(file))
    const info = await fileInfo(file)
    if (info.links !== 1 || info.id === row.object || info.bytes !== row.bytes) {
      throw new Error('复制后的文件并非独立副本或大小有变化。' + row.file)
    }
    if (info.mode !== row.mode) {
      await fs.chmod(file, row.mode)
      await progress.watchFile(file)
    }
  }
  for (let i = 0; i < rows.length; i += 64) {
    await progress.checkpoint()
    await batches(rows.slice(i, i + 64), restore)
  }
}

const migrateFromFrozen = async (request: MigrationRequest, source: FrozenSource, workingRoot: string, targetRoot: string, managerRoot: string, progress: MigrationProgress, oldGame?: string): Promise<string> => {
  if (source.config.StorageMode === 'ThinReference') throw new Error('薄版本不能作为迁移来源。')
  await validateLibrary(managerRoot, source.root)
  await progress.watchFile(path.join(source.root, 'metadata', 'freeze.json'))
  await progress.watchDirectory(source.config.GamePath, true)
  await progress.watchDirectory(source.config.CachePath, true)
  const sourceCachePath = source.config.CachePath || path.join(source.root, 'cache')
  const saveBackup = request.protectSaves
    ? await backupMutableData(progress, managerRoot, sourceCachePath, `frozen_${source.config.Version ?? request.sourceId ?? 'unknown'}`)
    : null
  await fs.mkdir(workingRoot, { recursive: true })
  if (request.mode !== 'FastLink') {
    await progress.copyTree(source.config.GamePath, path.join(workingRoot, 'game'), '游戏文件', {
      oldGame, excludeRootFiles: source.excludeRootFiles
    })
    if (source.config.StorageMode === 'Deduplicated') await restoreCopiedModes(source.root, path.join(workingRoot, 'game'), progress)
    await progress.copyTree(sourceCachePath, path.join(workingRoot, 'cache'), '缓存、MOD 与存档')
    if (existsSync(path.join(source.root, 'manifests'))) await progress.copyTree(path.join(source.root, 'manifests'), path.join(workingRoot, 'manifests'), '校验清单')
    if (existsSync(path.join(source.root, 'metadata'))) await progress.copyTree(path.join(source.root, 'metadata'), path.join(workingRoot, 'metadata'), '版本元数据', { ignore: ['freeze.json', 'dedup.json', 'dedup-pending.json'] })
    await progress.begin('写入版本配置')
    await writeRegisteredConfig(progress, managerRoot, workingRoot, targetRoot, source.config, request.mode, request.label!)
    const description = request.mode === 'Deduplicate' ? '已复制游戏并隔离 MOD、配置和存档。' : '安全完整复制完成；游戏、MOD、配置与存档均为独立文件。'
    return `${description}${saveBackup ? `\n迁移前存档快照：${saveBackup}` : ''}`
  }

  await progress.begin('分析薄版引用与依赖')
  const plan = await analyzeQuickMigration(source.root, source.config)
  const baseIdentity = await readGameIdentity(plan.sourceGamePath, source.config.BuildID ?? 'unknown', plan.sourceCachePath)
  if (source.config.Revision && baseIdentity.revision !== source.config.Revision) throw new Error(`基础版本 revision 已变化：预期 ${source.config.Revision}，实际 ${baseIdentity.revision ?? 'unknown'}`)
  if (source.config.GameJarSHA256 && baseIdentity.jarSha256 !== source.config.GameJarSHA256) throw new Error('基础版本游戏 JAR 与冻结身份不一致，请先执行完整性校验')
  const workingCache = path.join(workingRoot, 'cache')
  const targetCache = path.join(targetRoot, 'cache')
  const materializedMods = await materializeQuickMigration(plan, workingCache, progress)
  const referencedMods = materializedMods.map((mod) => ({
    ...mod,
    targetPath: path.join(targetCache, path.relative(workingCache, mod.targetPath))
  }))
  const hardLinkedModFiles = referencedMods.reduce((sum, mod) => sum + (mod.linkedFiles ?? 0), 0)
  const copiedModFiles = referencedMods.reduce((sum, mod) => sum + (mod.copiedFiles ?? 0), 0)
  await progress.begin('写入薄版引用记录')
  const config = await writeRegisteredConfig(progress, managerRoot, workingRoot, targetRoot, source.config, request.mode, request.label!, {
    GamePath: plan.sourceGamePath,
    CachePath: targetCache,
    StorageMode: 'ThinReference',
    BaseFreezeRoot: source.root,
    BaseGamePath: plan.sourceGamePath,
    BaseRevision: baseIdentity.revision ?? undefined,
    BaseGameJarSHA256: baseIdentity.jarSha256 ?? undefined,
    Version: baseIdentity.version,
    FullVersion: [baseIdentity.version, baseIdentity.revision].filter(Boolean).join(' '),
    Revision: baseIdentity.revision ?? undefined,
    GameJarSHA256: baseIdentity.jarSha256 ?? undefined,
    IdentityStatus: baseIdentity.status,
    MutableCachePolicyVersion: 1,
    ReferencedMods: referencedMods,
    EffectiveModCount: new Set(referencedMods.flatMap((mod) => mod.modIds)).size,
    WorkshopProjectCount: new Set(referencedMods.flatMap((mod) => mod.workshopId ? [mod.workshopId] : [])).size
  })
  const record = { schemaVersion: 2, createdAt: new Date().toISOString(), source: source.root, target: targetRoot, storageMode: config.StorageMode, analysis: plan.analysis, referencedMods }
  await progress.writeGenerated(path.join(workingRoot, 'metadata', 'reuse-record.json'), record)
  await progress.writeGenerated(path.join(workingRoot, 'reports', 'quick-migration-analysis.json'), plan.analysis)
  return `快速薄版本创建完成：游戏核心引用 ${plan.analysis.sourceGameFiles} 个文件；可用 MOD ${referencedMods.length} 个根目录，硬链接 ${hardLinkedModFiles} 个文件、回退复制 ${copiedModFiles} 个；独立数据 ${plan.analysis.copiedMutableFiles} 个文件。${plan.analysis.missingModIds.length ? ` 启用上下文仍有 ${plan.analysis.missingModIds.length} 个 Mod ID 在来源中缺失，证据已写入分析报告。` : ''}基础冻结版不可移动或删除。${saveBackup ? `\n迁移前存档快照：${saveBackup}` : ''}`
}

const migrateFromSteam = async (request: MigrationRequest, steam: SteamInstallation, workingRoot: string, targetRoot: string, managerRoot: string, progress: MigrationProgress, oldGame?: string): Promise<string> => {
  if (request.mode === 'FastLink') throw new Error('Steam 原版不能作为薄版本基础，请先创建完整冻结版。')
  if (!steam.gamePath || !steam.cachePath || !steam.manifestPath) throw new Error('Steam 来源信息不完整。')
  await validateLibrary(managerRoot, steam.gamePath, steam.cachePath, steam.workshopPath)
  await progress.watchFile(steam.manifestPath)
  const gameWorking = path.join(workingRoot, 'game')
  const cacheWorking = path.join(workingRoot, 'cache')
  const manifestsWorking = path.join(workingRoot, 'manifests')
  const metadataWorking = path.join(workingRoot, 'metadata')
  const gameTarget = path.join(targetRoot, 'game')
  const cacheTarget = path.join(targetRoot, 'cache')
  const manifestsTarget = path.join(targetRoot, 'manifests')
  const saveBackup = request.protectSaves
    ? await backupMutableData(progress, managerRoot, steam.cachePath, `steam_${steam.version}_${steam.buildId}`)
    : null
  await progress.copyTree(steam.gamePath, gameWorking, '游戏文件', { oldGame })
  if (existsSync(steam.cachePath)) await progress.copyTree(steam.cachePath, cacheWorking, '缓存与存档')
  else await progress.prepareDirectory(cacheWorking)

  let localizedMods = 0
  const workshopPath = steam.workshopPath
  const projects = workshopPath && existsSync(workshopPath)
    ? await fs.readdir(workshopPath, { withFileTypes: true })
    : []
  for (const project of projects.filter((entry) => entry.isDirectory())) {
    const modsRoot = path.join(workshopPath!, project.name, 'mods')
    if (!existsSync(modsRoot)) continue
    for (const modRoot of (await fs.readdir(modsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory())) {
      const destinationName = safeName(`WS${project.name}__${modRoot.name}`)
      await progress.copyTree(path.join(modsRoot, modRoot.name), path.join(cacheWorking, 'mods', destinationName), '工坊 MOD · 第 ' + (localizedMods + 1) + ' 项')
      localizedMods += 1
    }
  }

  await progress.begin('复核 Steam 和游戏身份')
  await progress.prepareDirectory(metadataWorking)
  await progress.transfer(steam.manifestPath, path.join(metadataWorking, 'appmanifest_108600.original.acf'))
  const versionFile = path.join(steam.cachePath, 'version.txt')
  if (existsSync(versionFile)) await progress.transfer(versionFile, path.join(metadataWorking, 'game-version.txt'))
  const frozenIdentity = await readGameIdentity(gameWorking, steam.buildId, cacheWorking)
  if (frozenIdentity.version !== steam.version || frozenIdentity.revision !== steam.revision || frozenIdentity.jarSha256 !== steam.gameJarSha256) {
    throw new Error(`冻结后身份复核失败：来源 ${steam.version}/${steam.revision ?? 'unknown'}，目标 ${frozenIdentity.version}/${frozenIdentity.revision ?? 'unknown'}`)
  }
  await progress.writeGenerated(path.join(metadataWorking, 'game-identity.json'), frozenIdentity)
  await progress.prepareDirectory(manifestsWorking)
  const gameFiles = await progress.hashManifest(gameWorking, path.join(manifestsWorking, 'game.sha256.csv'), '游戏')
  const modFiles = await progress.hashManifest(path.join(cacheWorking, 'mods'), path.join(manifestsWorking, 'mods.sha256.csv'), 'MOD')
  const config: FreezeConfig & Record<string, unknown> = {
    ManagerRoot: managerRoot,
    FreezeRoot: targetRoot,
    GamePath: gameTarget,
    CachePath: cacheTarget,
    ManifestPath: manifestsTarget,
    ReportPath: path.join(targetRoot, 'reports'),
    BackupPath: path.join(targetRoot, 'backups'),
    Version: frozenIdentity.version,
    FullVersion: [frozenIdentity.version, frozenIdentity.revision].filter(Boolean).join(' '),
    BuildID: steam.buildId,
    Revision: frozenIdentity.revision ?? undefined,
    GameJarSHA256: frozenIdentity.jarSha256 ?? undefined,
    IdentityStatus: frozenIdentity.status,
    DisplayName: request.label!.trim(),
    Created: new Date().toISOString(),
    WorkshopProjectCount: steam.workshopProjectCount,
    ...modInventoryCounts(await discoverLocalMods(path.join(cacheWorking, 'mods'), frozenIdentity.version)),
    SourceGame: steam.gamePath,
    SourceWorkshop: steam.workshopPath,
    SourceCache: steam.cachePath,
    SourceSteamManifest: steam.manifestPath
  }
  await writeRegisteredConfig(progress, managerRoot, workingRoot, targetRoot, config, request.mode, request.label!)
  const report = { schemaVersion: 1, createdAt: new Date().toISOString(), source: 'Steam', gameFiles, modFiles, localizedMods, saveProtection: request.protectSaves }
  await progress.writeGenerated(path.join(workingRoot, 'reports', 'creation-summary.json'), report)
  return `Steam 原版安全复制完成。游戏文件 ${gameFiles} 个，MOD 文件 ${modFiles} 个，本地化 MOD 根目录 ${localizedMods} 个。\n新版本目录：${targetRoot}${saveBackup ? `\n迁移前存档快照：${saveBackup}` : ''}`
}

const stagingRootFor = (managerRoot: string, targetRoot: string): string => path.join(managerRoot, '.staging', `${path.basename(targetRoot)}.pzvault-stage`)

const archiveIncomplete = async (managerRoot: string, workingRoot: string): Promise<string | null> => {
  if (!await directory(workingRoot, true)) return null
  await directory(path.join(managerRoot, 'incomplete'), true)
  const incompleteRoot = path.join(managerRoot, 'incomplete')
  await fs.mkdir(incompleteRoot, { recursive: true })
  let destination = path.join(incompleteRoot, `${path.basename(workingRoot, '.pzvault-stage')}_${timeStamp()}`)
  let suffix = 1
  while (existsSync(destination)) {
    destination = path.join(incompleteRoot, `${path.basename(workingRoot, '.pzvault-stage')}_${timeStamp()}_${suffix}`)
    suffix += 1
  }
  await fs.rename(workingRoot, destination)
  return destination
}

const writeTransaction = async (workingRoot: string, targetRoot: string, resumeKey: string, phase: 'copying' | 'ready'): Promise<void> => {
  await fs.mkdir(workingRoot, { recursive: true })
  await atomicWriteJsonIfChanged(path.join(workingRoot, '.pzvault-migration.json'), {
    schemaVersion: 1,
    phase,
    resumeKey,
    targetRoot,
    updatedAt: new Date().toISOString()
  })
}

const pauseBeforeAtomicCommitForTest = async (): Promise<void> => {
  const readyFile = process.env.PZ_MIGRATION_TEST_READY_FILE
  if (readyFile) {
    await fs.mkdir(path.dirname(readyFile), { recursive: true })
    await fs.writeFile(readyFile, new Date().toISOString(), 'utf8')
  }
  const pauseMs = Number(process.env.PZ_MIGRATION_TEST_PAUSE_BEFORE_COMMIT_MS ?? 0)
  if (Number.isFinite(pauseMs) && pauseMs > 0) await delay(Math.min(pauseMs, 10 * 60_000))
}

export const executeMigration = async (request: ConfirmedMigration, control?: MigrationControl): Promise<ActionResult> => {
  const started = Date.now()
  let preview: Inspection | undefined
  let ticket: ReturnType<typeof consumeConfirmation> | undefined
  const action: LauncherAction = request.mode === 'Deduplicate' ? 'MigrateDedup' : request.mode === 'SafeCopy' ? 'MigrateSafe' : 'MigrateFast'
  let workingRoot: string | null = null
  let managerRoot: string | null = null
  let committed = false
  let stageIdentity = ''
  const checkStage = async (stage: string) => {
    await directory(stage)
    if (identity(await fs.lstat(stage, { bigint: true })) !== stageIdentity) {
      throw new Error('暂存目录被替换，已停止移动。')
    }
  }
  const progress = new MigrationProgress(control, async () => {
    await assertGameIdle()
    if (managerRoot) {
      if ((await getSnapshot()).managerRoot !== managerRoot) throw new Error('暂停期间版本库已切换。')
      await validateLibrary(managerRoot)
      if (ticket && preview) await checkConfirmation(ticket, preview, managerRoot)
      if (preview?.targetPath && existsSync(preview.targetPath)) throw new Error('迁移目标已被占用。')
    }
  })
  try {
    ticket = consumeConfirmation(request)
    await progress.begin('检查来源和可用空间')
    const selected = (await getSnapshot()).managerRoot
    if (!selected) throw new Error('请先选择版本管理目录。')
    await checkDestination(ticket, selected)
    // The previous preview may be up to ten minutes old. Recount sources
    // before trusting its estimate, even when a UI preview was just cached.
    sizeReads.clear()
    preview = await inspectMigration(request)
    if (!preview.canRun || !preview.targetPath) {
      return { ok: false, action, message: '迁移条件未满足。', output: preview.warnings.join('\n'), finishedAt: new Date().toISOString() }
    }
    await progress.begin('准备迁移暂存目录')
    const snapshot = await getSnapshot()
    if (!snapshot.managerRoot) throw new Error('请先选择版本管理目录。')
    await assertGameIdle()
    managerRoot = snapshot.managerRoot
    await checkConfirmation(ticket, preview, managerRoot)
    const frozenLibraryRoot = path.join(managerRoot, 'frozen')
    if (!isPathWithin(frozenLibraryRoot, preview.targetPath)) throw new Error('版本管理目录在预览后发生变化，请重新预览迁移。')
    await assertPathWithin(managerRoot, frozenLibraryRoot, '版本库真实路径归属异常，拒绝迁移')
    if (existsSync(preview.targetPath)) throw new Error(`目标目录已经存在：${preview.targetPath}`)
    await validateLibrary(managerRoot)
    const stage = stagingRootFor(managerRoot, preview.targetPath)
    const resumeKey = createHash('sha256').update(JSON.stringify([
      request.sourceType, request.sourceId, request.mode, request.protectSaves, preview.sourcePath, preview.sourceLabel, preview.targetPath
    ])).digest('hex')
    let resumeGame = false
    if (await directory(stage, true)) {
      const marker = await readRegularFile(path.join(stage, '.pzvault-migration.json'))
      const tx = JSON.parse(marker.toString('utf8').replace(/^\uFEFF/, ''))
      if (tx.schemaVersion !== 1 || !['copying', 'ready'].includes(tx.phase) || tx.targetRoot !== preview.targetPath) {
        throw new Error('暂存目录不属于当前迁移任务，已保留原目录。')
      }
      resumeGame = tx.resumeKey === resumeKey && request.mode !== 'FastLink'
    }
    const recovered = await archiveIncomplete(managerRoot, stage)
    const oldGame = recovered && resumeGame ? path.join(recovered, 'game') : undefined
    await fs.mkdir(path.dirname(stage), { recursive: true })
    await directory(path.dirname(stage))
    await fs.mkdir(stage)
    stageIdentity = identity(await fs.lstat(stage, { bigint: true }))
    workingRoot = stage
    await progress.watchDirectory(workingRoot, false, true)
    await writeTransaction(workingRoot, preview.targetPath, resumeKey, 'copying')
    await progress.watchFile(path.join(workingRoot, '.pzvault-migration.json'))
    const frozen = request.sourceType === 'Steam' ? null : await resolveFrozenSource(request)
    if (request.sourceType !== 'Steam' && (!frozen || frozen.root !== preview.sourcePath)) {
      throw new Error('原始冻结版本已变化，请重新预检。')
    }
    await checkConfirmation(ticket, preview, managerRoot)
    let output = frozen
      ? await migrateFromFrozen(request, frozen, workingRoot, preview.targetPath, managerRoot, progress, oldGame)
      : await migrateFromSteam(request, preview.steam!, workingRoot, preview.targetPath, managerRoot, progress, oldGame)
    if (frozen?.excludeRootFiles.length) output += '\n未复制原版本授权的 ZombieBuddy 原生加载器。'
    if (progress.reusedFiles) output += '\n已核验并复用上次中断前复制的游戏资源 ' + progress.reusedFiles + ' 个，共 ' + formatBytes(progress.reusedBytes) + '。'
    await progress.begin('提交前复核')
    progress.seal('提交完整版本')
    await writeTransaction(workingRoot, preview.targetPath, resumeKey, 'ready')
    await pauseBeforeAtomicCommitForTest()
    await validateLibrary(managerRoot)
    await assertGameIdle()
    await checkStage(workingRoot)
    if (frozen && request.mode !== 'FastLink') {
      const names = await managedNativeExclusions(app.getPath('userData'), frozen.config)
      if (names.length !== frozen.excludeRootFiles.length || names.some(name => !frozen.excludeRootFiles.includes(name))) {
        throw new Error('迁移期间原生插件登记已变化，请重新预检。')
      }
      await checkExcludedGameFiles(path.join(workingRoot, 'manifests'), names)
      for (const name of names) if (await inspectPath(path.join(workingRoot, 'game', name))) {
        throw new Error('暂存目录出现未授权的原生插件文件，已停止提交。')
      }
    }
    const marker = path.join(workingRoot, '.pzvault-migration.json')
    const tx = JSON.parse((await readRegularFile(marker)).toString('utf8'))
    if (tx.resumeKey !== resumeKey || tx.phase !== 'ready' || tx.targetRoot !== preview.targetPath) throw new Error('迁移登记已变化。')
    if ((await getSnapshot()).managerRoot !== managerRoot) throw new Error('提交前版本库已切换，请重新预检。')
    await checkConfirmation(ticket, preview, managerRoot)
    await fs.mkdir(path.dirname(preview.targetPath), { recursive: true })
    await directory(path.dirname(preview.targetPath))
    if (await inspectPath(preview.targetPath)) throw new Error('迁移目标已被占用。')
    await fs.unlink(marker)
    await fs.rename(workingRoot, preview.targetPath)
    committed = true
    if (request.mode === 'Deduplicate') {
      try {
        progress.seal('核验并接入去重仓库')
        await deduplicateNewCopy(managerRoot, preview.targetPath, assertGameIdle)
        output += '\n已将校验通过的游戏资源接入本库去重仓库。'
      } catch (error) {
        return {
          ok: false, action, message: '复制成功，去重未完成。未自动切换版本。',
          output: String(error) + '\n副本已保留在 ' + preview.targetPath + '，请在去重仓库检查该版本并恢复或重试。',
          finishedAt: new Date().toISOString()
        }
      }
    }
    progress.seal('切换到新版本')
    await activateVersion(preview.targetPath)
    return {
      ok: true,
      action,
      message: `版本迁移完成，用时 ${Math.round((Date.now() - started) / 1000)} 秒。`,
      output: `${output}${recovered ? `\n已将上次中断的暂存数据移入诊断目录：${recovered}` : ''}`,
      finishedAt: new Date().toISOString()
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (committed) {
      return { ok: false, action, message: '版本已完整提交，但自动切换失败。', output: `${detail}\n完整版本保留在 ${preview?.targetPath}，可从版本管理页面手动切换。`, finishedAt: new Date().toISOString() }
    }
    let archived: string | null = null
    if (managerRoot && workingRoot) {
      try {
        if (ticket) await checkDestination(ticket, managerRoot)
        await checkStage(workingRoot)
        archived = await archiveIncomplete(managerRoot, workingRoot)
      } catch (archiveError) {
        return { ok: false, action, message: '版本迁移失败，且暂存数据归档失败。', output: `${detail}\n归档失败：${archiveError instanceof Error ? archiveError.message : String(archiveError)}\n暂存目录：${workingRoot}`, finishedAt: new Date().toISOString() }
      }
    }
    return { ok: false, action, message: detail.includes('已取消') ? '已取消迁移。' : '版本迁移失败。', output: `${detail}${archived ? `\n未完成数据已移入诊断目录：${archived}` : ''}`, finishedAt: new Date().toISOString() }
  }
}
