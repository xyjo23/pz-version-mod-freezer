import { countModInventory } from '../shared/mod-inventory'
import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import type { CompatibilityModRecord, ModSummary } from '../shared/types'
import { modVersionIssue, parseVersion } from '../shared/mod-sources'
import { checkedDirectory, inspectPath } from './incremental-files'
import { assertScanActive, finishScanReads, mapScanReads, scanProgress, scanReaders } from './scan-activity'
export { gameVersionKey, modVersionIssue } from '../shared/mod-sources'

type ModInfo = Record<string, string[]>

export type ResolvedMod = {
  record: CompatibilityModRecord
  layers: string[]
  metadata: ModInfo
  metadataPath: string | null
  metadataDigest: string | null
  metadataError: string | null
  resolutionIssue: string | null
  tileDefinitions: Array<{ name: string; number: number }>
  variantKeys: Array<{ name: string; key: number }>
}

const readModInfo = async (filePath: string): Promise<{ data: ModInfo; digest: string | null; error: string | null } | null> => {
  try {
    const bytes = await fs.readFile(filePath)
    const raw = bytes.toString('utf8').replace(/^\uFEFF/, '')
    const result: ModInfo = Object.create(null)
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/)
      if (!match) continue
      const key = match[1].trim().toLowerCase()
      const value = match[2].trim().replace(/^['"]|['"]$/g, '')
      if (!result[key]) result[key] = []
      result[key].push(value)
    }
    return { data: result, digest: createHash('sha256').update(bytes).digest('hex').toUpperCase(), error: null }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { data: {}, digest: null, error: error instanceof Error ? error.message : '读取失败' }
  }
}

const firstValue = (info: ModInfo, key: string): string | null => info[key]?.find((value) => value.length > 0) ?? null

export const normalizeModId = (value: string): string => value.trim().replace(/^[\\+]+/, '').trim()

const splitIds = (info: ModInfo, key: string): string[] => {
  const values = info[key] ?? []
  return [...new Set(values.flatMap((value) => value.split(/[;,]/)).map(normalizeModId).filter(Boolean))]
}

const fallbackModName = (directoryName: string): string =>
  directoryName.replace(/^WS\d+__/, '').replace(/[_-]+/g, ' ').trim() || directoryName

const resolveModRoot = async (
  rootPath: string,
  targetVersion: string,
  workshopId: string | null,
  source: CompatibilityModRecord['source'],
  keyPrefix: string,
  strict = false
): Promise<ResolvedMod> => {
  const target = parseVersion(targetVersion)
  if (strict) await checkedDirectory(rootPath)
  const entries = await fs.readdir(rootPath, { withFileTypes: true })
  if (strict && entries.some(e => e.isSymbolicLink() && (parseVersion(e.name) || /^common$/i.test(e.name)))) {
    throw new Error('MOD 版本目录存在链接，请使用完整启动检查。')
  }
  const allVariants = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, parsed: parseVersion(entry.name) }))
    .filter((entry): entry is { name: string; parsed: NonNullable<ReturnType<typeof parseVersion>> } => Boolean(entry.parsed))
  const variants = allVariants
    .filter((entry) => !target || entry.parsed.major === target.major)
    .sort((left, right) => left.parsed.key - right.parsed.key || left.name.localeCompare(right.name, 'en'))
  const compatible = variants.filter((variant) => !target || variant.parsed.key <= target.key)
  const selected = target && target.major < 42 ? null : compatible.at(-1) ?? null
  const common = entries.find((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'common')
  const commonPath = path.join(rootPath, common?.name ?? 'common')
  const hasCommon = Boolean(common)
  const usesVersionLayout = !(target && target.major < 42) && (hasCommon || allVariants.length > 0)
  const layers = usesVersionLayout
    ? [hasCommon ? commonPath : null, selected ? path.join(rootPath, selected.name) : null].filter((value): value is string => Boolean(value))
    : [rootPath]

  const rootMetadataPath = path.join(rootPath, 'mod.info')
  // Fall back only if the manifest is absent. An unreadable or malformed
  // manifest in the preferred layer must not silently select a different ID.
  let metadata: ModInfo = {}
  let metadataPath: string | null = null
  let metadataDigest: string | null = null
  let metadataError: string | null = null
  const search = usesVersionLayout ? [...layers].reverse().concat(rootPath) : [rootPath]
  for (const layer of search) {
    const file = path.join(layer, 'mod.info')
    if (strict) {
      const stat = await inspectPath(file)
      if (!stat) continue
      if (!stat.isFile() || stat.size > 1_048_576n) throw new Error('MOD 清单类型或大小异常，请使用完整启动检查。')
    }
    const info = await readModInfo(file)
    if (strict && (!info || info.error)) throw new Error('MOD 清单不可读或已变化，请重新检查。')
    if (!info) continue
    metadata = info.data
    metadataPath = file
    metadataDigest = info.digest
    metadataError = info.error && `${file}：${info.error}`
    break
  }
  // Keep the root manifest and files in the catalog. B42 normal mode only
  // discovers manifests in the selected version directory or common.
  let resolutionIssue: string | null = null
  if (target && usesVersionLayout && layers.length === 0) {
    resolutionIssue = `没有适用于游戏 ${targetVersion} 的 common 或版本目录。可见目录为 ${allVariants.map((variant) => variant.name).join('、')}。`
  } else if (target?.major === 42 && metadataPath === rootMetadataPath) {
    resolutionIssue = `游戏 ${targetVersion} 普通模式无法从根目录 mod.info 加载此项。已保留安装记录，未找到适用版本层或 common 下的 mod.info。`
  } else if (target && !metadataPath) {
    resolutionIssue = `未在游戏 ${targetVersion} 可识别的目录中发现 mod.info。`
  }
  const versionMin = firstValue(metadata, 'versionmin')
  const versionMax = firstValue(metadata, 'versionmax')
  const sourceUncertainty = !target
    ? '当前游戏版本未知，无法确定可用的 MOD 来源。'
    : metadataError
      ? '无法完整读取 MOD 元数据。'
      : selected && compatible.filter((variant) => variant.parsed.key === selected.parsed.key).length > 1
        ? '有多个等价的版本目录，无法判断游戏会选用哪一个。'
        : modVersionIssue({ versionMin, versionMax }, targetVersion)
  const modId = firstValue(metadata, 'id') ? normalizeModId(firstValue(metadata, 'id')!) : null
  const name = firstValue(metadata, 'name') ?? fallbackModName(path.basename(rootPath))
  const tileDefinitions = (metadata.tiledef ?? []).flatMap((value) => value.split(',')).flatMap((value) => {
    const match = value.trim().match(/^(.*?)\s+(\d+)$/)
    return match ? [{ name: match[1].trim(), number: Number(match[2]) }] : []
  })

  return {
    record: {
      key: `${keyPrefix}:${path.basename(rootPath)}`,
      name,
      modId,
      workshopId,
      source,
      rootPath,
      sourceIssue: resolutionIssue,
      sourceUncertainty,
      hasCommon: usesVersionLayout && hasCommon,
      selectedVersion: selected?.name ?? null,
      variants: variants.map((variant) => variant.name),
      versionMin,
      versionMax,
      require: splitIds(metadata, 'require'),
      incompatible: splitIds(metadata, 'incompatible'),
      loadAfter: splitIds(metadata, 'loadmodafter'),
      loadBefore: splitIds(metadata, 'loadmodbefore'),
      active: false
    },
    layers,
    metadata,
    metadataPath,
    metadataDigest,
    metadataError,
    resolutionIssue,
    tileDefinitions,
    variantKeys: allVariants.map((variant) => ({ name: variant.name, key: variant.parsed.key }))
  }
}

export const discoverProjectMods = async (projectPath: string, workshopId: string, targetVersion: string, strict = false): Promise<ResolvedMod[]> => {
  const modsPath = path.join(projectPath, 'mods')
  if (strict) await checkedDirectory(modsPath)
  if (!existsSync(modsPath)) return []
  const entries = await fs.readdir(modsPath, { withFileTypes: true })
  if (strict && entries.some(e => e.isSymbolicLink())) throw new Error('工坊项目存在链接，请使用完整启动检查。')
  const folders = entries.filter(entry => entry.isDirectory())
  const resolve = (entry: import('node:fs').Dirent) =>
    resolveModRoot(path.join(modsPath, entry.name), targetVersion, workshopId, 'Workshop', workshopId, strict)
  if (!scanReaders()) return finishScanReads(folders.map(resolve))
  // The outer project list is already concurrent during a launch scan.
  // Do not multiply its read limit by the number of MODs in each project.
  const mods: ResolvedMod[] = []
  for (const folder of folders) {
    assertScanActive()
    mods.push(await resolve(folder))
    scanProgress()
  }
  return mods
}

const directoryEntries = async (rootPath: string): Promise<import('node:fs').Dirent[]> => {
  const entries = await fs.readdir(rootPath, { withFileTypes: true })
  const result: import('node:fs').Dirent[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) result.push(entry)
    else if (entry.isSymbolicLink()) {
      try {
        if ((await fs.stat(path.join(rootPath, entry.name))).isDirectory()) result.push(entry)
      } catch {
        // Broken junctions are intentionally ignored; the health check reports them.
      }
    }
  }
  return result
}

export const discoverWorkshopMods = async (workshopPath: string | null, targetVersion: string): Promise<ResolvedMod[]> => {
  if (!workshopPath || !existsSync(workshopPath)) return []
  const projects = await fs.readdir(workshopPath, { withFileTypes: true })
  const folders = projects.filter(entry => entry.isDirectory())
  const inspect = (entry: import('node:fs').Dirent) =>
    discoverProjectMods(path.join(workshopPath, entry.name), entry.name, targetVersion)
  const groups = scanReaders() ? await mapScanReads(folders, inspect) : await finishScanReads(folders.map(inspect))
  return groups.flat()
}

export const discoverLocalMods = async (modsPath: string | null, targetVersion: string, strict = false): Promise<ResolvedMod[]> => {
  if (strict && modsPath && !await checkedDirectory(modsPath, true)) return []
  if (!modsPath || !existsSync(modsPath)) return []
  const entries = strict ? await fs.readdir(modsPath, { withFileTypes: true }) : await directoryEntries(modsPath)
  const inspect = async (entry: import('node:fs').Dirent) => {
    assertScanActive()
    if (strict && entry.isSymbolicLink()) throw new Error('MOD 目录存在链接，请使用完整启动检查。')
    if (strict && !entry.isDirectory()) return []
    const entryPath = path.join(modsPath, entry.name)
    if (/^\d+$/.test(entry.name) && existsSync(path.join(entryPath, 'mods'))) {
      return discoverProjectMods(entryPath, entry.name, targetVersion, strict)
    }
    const workshopId = entry.name.match(/^WS(\d+)__/)?.[1] ?? null
    return [await resolveModRoot(entryPath, targetVersion, workshopId, workshopId ? 'Workshop' : 'Local', workshopId ?? 'local', strict)]
  }
  // Independent manifest reads can overlap. Keep the directory order used
  // for duplicate reporting and settle the whole batch before cancellation.
  if (!strict && scanReaders()) return (await mapScanReads(entries, inspect)).flat()
  const result: ResolvedMod[] = []
  for (const entry of entries) {
    result.push(...await inspect(entry))
    scanProgress()
  }
  return result
}

export const modInventoryCounts = (mods: ResolvedMod[]) => {
  const counts = countModInventory(mods.map(mod => mod.record))
  return { EffectiveModCount: counts.identified, UnresolvedModCount: counts.unresolved }
}

export const toModSummaries = (mods: ResolvedMod[]): ModSummary[] => mods.map(({ record }) => ({
  key: record.key,
  name: record.name,
  modId: record.modId,
  workshopId: record.workshopId,
  source: record.source
})).sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))

export const collectLayerFiles = async (layers: string[]): Promise<Map<string, string>> => {
  const files = new Map<string, string>()
  for (const layer of layers) {
    if (!existsSync(layer)) continue
    const pending = ['']
    while (pending.length) {
      const relativeDirectory = pending.pop()!
      const directory = path.join(layer, relativeDirectory)
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const relative = path.join(relativeDirectory, entry.name)
        if (entry.isDirectory()) pending.push(relative)
        else if (entry.isFile() && relative.toLowerCase() !== 'mod.info') files.set(relative.toLowerCase(), relative)
      }
    }
  }
  return files
}
