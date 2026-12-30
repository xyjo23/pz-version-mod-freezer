import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { FreezeConfig } from '../shared/types'
import type { PreservationApi } from '../shared/preservation'
import type { SaveChange, SaveContext } from '../shared/save-center'
import type { Progress } from './personal-backup-files'
import type { IncrementalSource, IncrementalTarget, IncrementalReceipt } from '../shared/incremental'
import { applyIncremental, previewIncremental, rollbackIncremental } from './incremental-service'
import { assertDedupSettled } from './dedup-service'
import { assertGameIdle } from './launch-guard-process'
import { assertScanDrained, isScanDraining } from './scan-activity'
import { modInventoryCounts, discoverLocalMods } from './mod-resolver'
import { resolveWorkshopSource } from './mod-download-workshop'
import { applySaveRestore, createSaveBackup, exportSaveZip, listSaveCenter, previewSaveRestore, selectedSave, worldPrefix } from './save-center'
import type { ExportChoice } from './save-import'
import { detectSteamInstallation } from './steam-service'
import { getSnapshot, listVersions, listVersionsReadOnly, updateActiveManagedVersionConfig } from './vault-service'

let activeTask = false
export const isVaultTaskActive = (): boolean => activeTask || isScanDraining()

// All commands that can change the active library, launch the game or write into
// the same directories use this gate. Never queue stale user confirmations.
export async function exclusiveTask<T>(work: () => Promise<T>): Promise<T> {
  assertScanDrained()
  if (activeTask) throw new Error('已有操作正在执行，请等待完成后重新确认。')
  activeTask = true
  try { return await work() } finally { activeTask = false }
}

export const checkGameStopped = () => assertGameIdle()

async function stoppedGame<T>(work: () => Promise<T>): Promise<T> {
  return exclusiveTask(async () => {
    await checkGameStopped()
    return work()
  })
}

const same = (left: string, right: string): boolean => path.relative(left, right) === ''
async function requireDirectory(dir: string): Promise<void> {
  const stat = await fs.lstat(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink() || !same(dir, await fs.realpath(dir))) {
    throw new Error('检测到重定向或无效目录，已停止操作。请使用真实路径。')
  }
}

export async function resolveTarget(expected: string) {
  const snapshot = await getSnapshot()
  const { managerRoot, config } = snapshot
  if (!managerRoot) throw new Error('请先在维护工具中选择版本管理目录。')
  await requireDirectory(managerRoot)
  if (snapshot.activeSource === 'Steam') {
    if (expected !== 'Steam') throw new Error('当前版本已切换，请重新打开存档中心。')
    const steam = await detectSteamInstallation()
    if (!steam.detected || !steam.cachePath) throw new Error('未找到 Steam 游戏缓存。')
    await requireDirectory(steam.cachePath)
    const saves: SaveContext = { source: 'Steam', managerRoot, cachePath: steam.cachePath, version: steam.version, buildId: steam.buildId, managed: false }
    return { saves, increment: null }
  }

  if (!config || !snapshot.isHealthy || expected !== config.FreezeRoot) throw new Error('当前冻结版已切换或不可用，请刷新后重试。')
  const current = (await listVersions()).find(version => version.isActive && version.isHealthy && same(version.freezeRoot, config.FreezeRoot))
  if (!current || !same(config.CachePath, path.join(config.FreezeRoot, 'cache'))) throw new Error('版本登记或缓存路径异常。')
  const managed = current.origin === 'Managed' && !!current.managerRoot && same(current.managerRoot, managerRoot)
    && same(config.ManagerRoot, managerRoot) && same(path.dirname(config.FreezeRoot), path.join(managerRoot, 'frozen'))
  if (current.origin === 'Managed' && !managed) throw new Error('该版本不属于当前管理目录。')
  for (const dir of [config.FreezeRoot, path.join(config.FreezeRoot, 'metadata'), config.CachePath]) await requireDirectory(dir)
  const saves: SaveContext = {
    managerRoot, cachePath: config.CachePath, version: config.Version ?? 'unknown', buildId: config.BuildID ?? 'unknown',
    source: 'Frozen', managed
  }
  const increment: IncrementalTarget | null = managed && (current.storageMode === 'FullCopy' || current.storageMode === 'Deduplicated') ? { managerRoot, config } : null
  return { saves, increment }
}

export async function fullTarget(expected: string) {
  const { increment } = await resolveTarget(expected)
  if (!increment) throw new Error('请先切换到本库受管的完整冻结版。')
  await assertDedupSettled(increment.config.FreezeRoot)
  return increment
}

async function resolveSource(sourceId: string): Promise<IncrementalSource> {
  if (typeof sourceId !== 'string') throw new Error('无效的增量来源。')
  if (sourceId.startsWith('Workshop:')) return resolveWorkshopSource(sourceId.slice('Workshop:'.length), detectSteamInstallation)
  if (sourceId === 'Workshop') {
    const steam = await detectSteamInstallation()
    if (!steam.detected || !steam.workshopPath) throw new Error('没有找到本机 Steam 工坊。')
    await requireDirectory(steam.workshopPath)
    return { kind: 'Workshop', modsPath: steam.workshopPath }
  }
  const version = (await listVersions()).find(v => v.id === sourceId && !v.isActive && v.isHealthy && (v.storageMode === 'FullCopy' || v.storageMode === 'Deduplicated'))
  if (!version?.cachePath) throw new Error('请选择另一个健康的完整冻结版作为来源。')
  const modsPath = path.join(version.freezeRoot, 'cache', 'mods')
  await requireDirectory(modsPath)
  return { kind: 'Frozen', modsPath }
}

export async function assertNoThinReferences(active: IncrementalTarget, names: string[]): Promise<void> {
  const moving = names.map(name => path.join(active.config.CachePath, 'mods', name))
  for (const version of (await listVersions()).filter(item => item.storageMode === 'ThinReference')) {
    const raw = await fs.readFile(path.join(version.freezeRoot, 'metadata', 'freeze.json'), 'utf8')
    const thin: FreezeConfig = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (thin.ReferencedMods?.some(ref => moving.some(dir => same(ref.sourcePath, dir)))) {
      throw new Error('薄版“' + version.name + '”仍依赖此 MOD，无法移动。')
    }
  }
}

export async function refreshModCount(target: IncrementalTarget): Promise<string | undefined> {
  // A count refresh is informational. Do not invalidate a successful transaction
  // or encourage a second apply if metadata was temporarily locked.
  try {
    const { CachePath, Version, FreezeRoot } = target.config
    const mods = await discoverLocalMods(path.join(CachePath, 'mods'), Version ?? 'unknown')
    await updateActiveManagedVersionConfig(FreezeRoot, current => ({ ...current, ...modInventoryCounts(mods) }))
  } catch {
    return '文件事务已完成，版本摘要数量未能刷新，请在 MOD 中心核对实际安装项。'
  }
}

async function refreshCount(target: IncrementalTarget, receipt: IncrementalReceipt): Promise<IncrementalReceipt> {
  const warning = await refreshModCount(target)
  return warning ? { ...receipt, warning } : receipt
}

// A destination is accepted only from the native picker, never from the renderer.
export function exportSelectedZip(target: string, saveId: string, options: {
  base: string
  confirm: ExportChoice
  pick(name: string): Promise<string | null>
  run(work: (progress: Progress) => Promise<SaveChange>): Promise<SaveChange>
}) {
  return stoppedGame(async () => {
    const { saves } = await resolveTarget(target)
    const save = await selectedSave(saves, saveId)
    const date = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    const file = await options.pick('PZ-' + worldPrefix(save.name, 96) + '-' + date + '.zip')
    if (!file) return null
    return options.run(async progress => {
      const blocked = [options.base, path.join(os.homedir(), 'Zomboid')]
      for (const version of await listVersionsReadOnly()) {
        for (const dir of [version.freezeRoot, version.gamePath, version.cachePath, version.backupPath]) {
          if (dir && path.isAbsolute(dir)) blocked.push(dir)
        }
      }
      return exportSaveZip((await resolveTarget(target)).saves, saveId, file, blocked, checkGameStopped, progress, options.confirm)
    })
  })
}

export function backupSelectedSave(target: string, saveId: string, progress?: Progress) {
  return stoppedGame(async () => createSaveBackup((await resolveTarget(target)).saves, saveId, checkGameStopped, progress))
}

export const preservation: Omit<PreservationApi, 'exportSaveZip'> = {
  getSaves: target => exclusiveTask(async () => listSaveCenter((await resolveTarget(target)).saves)),
  backupSave: backupSelectedSave,
  previewRestore: (target, id, mode) => exclusiveTask(async () => previewSaveRestore((await resolveTarget(target)).saves, id, mode)),
  restoreSave: (target, id, mode, token) => stoppedGame(async () => applySaveRestore((await resolveTarget(target)).saves, id, mode, token, checkGameStopped)),
  previewIncrement: (target, source) => exclusiveTask(async () => previewIncremental(await fullTarget(target), source === null ? null : await resolveSource(source))),
  applyIncrement: (target, source, ids, token) => stoppedGame(async () => {
    const active = await fullTarget(target)
    const selected = await resolveSource(source)
    const recheck = async () => {
      if (selected.kind === 'Workshop' && selected.project) {
        const current = await resolveWorkshopSource(selected.project.id, detectSteamInstallation)
        if (!same(current.modsPath, selected.modsPath) || current.project?.manifest !== selected.project.manifest) {
          throw new Error('工坊安装位置或清单已变化，请重新扫描。')
        }
      }
      await checkGameStopped()
    }
    return refreshCount(active, await applyIncremental(active, selected, ids, token, recheck))
  }),
  rollbackIncrement: (target, id) => stoppedGame(async () => {
    const active = await fullTarget(target)
    // A cross-volume thin copy can still depend on source paths even with no hard links.
    const { last } = await previewIncremental(active, null)
    if (!last || last.id !== id) throw new Error('最近一次迁移已变化，请刷新记录。')
    await assertNoThinReferences(active, last.names)
    return refreshCount(active, await rollbackIncremental(active, id, checkGameStopped))
  })
}
