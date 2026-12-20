import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import type { ThinCatalog, ThinDependent } from '../shared/thin-maintenance'
import { directory, identity, optional, parse, same, stamp } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'

export type Options = {
  base: string
  managerRoot(): Promise<string>
  versions(): Promise<FreezeVersionSummary[]>
  check(): Promise<void>
}
export type Item = { root: string; managed: boolean; name: string; active: boolean; config: FreezeConfig; raw: Buffer; dir: string }
export type Edit = { file: string; before: Buffer; after: Buffer }
export const metadata = (root: string) => path.join(root, 'metadata', 'freeze.json')
export const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const key = (value: string) => path.resolve(value).toLowerCase()
export const problem = (error: unknown) => error instanceof Error ? error.message : String(error)

function inside(root: string, value?: string) {
  if (!value) return false
  const rel = path.relative(root, value)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

// Never count a historical SourceFreezeRoot on an independent copy as a
// dependency. A damaged thin reference still counts, including a path-only hit.
export function dependents(items: Item[], base: string): ThinDependent[] {
  return items.flatMap(({ name, root, managed, config: c }) => {
    if (same(root, base)) return []
    const refs = c.ReferencedMods ?? []
    const count = refs.filter(ref => inside(base, ref.sourcePath)).length
    if (!count && ![c.BaseFreezeRoot, c.BaseGamePath, c.GamePath, c.CachePath].some(p => inside(base, p))) return []
    return [{ name, root, managed, mods: count }]
  })
}

type Registry = { schemaVersion: number; versions: { freezeRoot: string }[] }
type Pointer = { activeVersionRoot?: string; activeSource?: string }
export function related(items: Item[], item: Item) {
  const result = dependents(items, item.root)
  // When a folder is moved, the file still carries the old physical path.
  // Report the old references as well, even before metadata is repaired.
  if (item.config.StorageMode !== 'ThinReference' && !same(item.config.FreezeRoot, item.root)) {
    for (const dep of dependents(items, item.config.FreezeRoot)) {
      if (!same(dep.root, item.root) && !result.some(row => same(row.root, dep.root))) result.push(dep)
    }
  }
  return result
}

export async function inventory(options: Options) {
  const managerRoot = await options.managerRoot()
  const frozen = path.join(managerRoot, 'frozen')
  await directory(frozen)
  await directory(options.base)
  const known = await options.versions()
  const paths = new Map(known.map(v => [key(v.freezeRoot), v.freezeRoot]))
  const currentFile = path.join(managerRoot, 'current-freeze.json')
  const registryFile = path.join(options.base, 'version-registry.json')
  const settingsFile = path.join(options.base, 'launcher-settings.json')
  const registryRaw = await optional(registryFile)
  const settingsRaw = await optional(settingsFile)
  const currentRaw = await optional(currentFile)
  const registry = registryRaw ? parse<Registry>(registryRaw) : null
  const settings = settingsRaw ? parse<Pointer>(settingsRaw) : null
  const current = currentRaw ? parse<FreezeConfig>(currentRaw) : null
  if (registryRaw && (registry?.schemaVersion !== 1 || !Array.isArray(registry.versions))) throw new Error('版本登记文件损坏。')
  if (currentRaw && (!current?.FreezeRoot || !path.isAbsolute(current.FreezeRoot))) throw new Error('活动版本记录损坏。')
  for (const v of registry?.versions ?? []) {
    if (!path.isAbsolute(v.freezeRoot)) throw new Error('版本登记路径无效。')
    paths.set(key(v.freezeRoot), v.freezeRoot)
  }
  if (current) paths.set(key(current.FreezeRoot), current.FreezeRoot)
  if (settings?.activeVersionRoot) paths.set(key(settings.activeVersionRoot), settings.activeVersionRoot)
  const issues: string[] = []
  const unknown: string[] = []
  // The registry can omit a new, unactivated version and retain missing ones.
  // Enumerate the managed library itself and do not silently skip unreadable
  // or redirected entries. External versions are scanned but never modified.
  for (const entry of await fs.readdir(frozen, { withFileTypes: true })) {
    const root = path.join(frozen, entry.name)
    if (entry.isSymbolicLink()) issues.push('库内含无法核对的链接 ' + root)
    else if (entry.isDirectory()) paths.set(key(root), root)
  }
  const items: Item[] = []
  for (const root of [...paths.values()].sort()) {
    try {
      if (!await directory(root, true)) { unknown.push(root); continue }
      const raw = await readRegularFile(metadata(root))
      const c = parse<FreezeConfig>(raw)
      const thin = c.StorageMode === 'ThinReference'
      if (!['FullCopy', 'ThinReference', 'Deduplicated'].includes(c.StorageMode ?? 'FullCopy') ||
          ![c.FreezeRoot, c.GamePath, c.CachePath].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
          (thin && (!c.BaseFreezeRoot || !path.isAbsolute(c.BaseFreezeRoot) || !Array.isArray(c.ReferencedMods))) ||
          (c.ReferencedMods && (!Array.isArray(c.ReferencedMods) || c.ReferencedMods.some(r => !path.isAbsolute(r.sourcePath)))) ||
          (c.BaseGamePath && !path.isAbsolute(c.BaseGamePath)) || (c.BaseFreezeRoot && !path.isAbsolute(c.BaseFreezeRoot))) {
        throw new Error('版本配置或依赖路径异常。')
      }
      const registration = known.find(v => same(root, v.freezeRoot))
      const managed = same(path.dirname(root), frozen) && registration?.origin !== 'External'
        && (!registration?.managerRoot || same(registration.managerRoot, managerRoot))
      const active = !!registration?.isActive || same(current?.FreezeRoot ?? '', root) || same(settings?.activeVersionRoot ?? '', root)
      const dir = identity((await inspectPath(root))!)
      items.push({ root, managed, active, dir, name: c.DisplayName || path.basename(root), config: c, raw })
    } catch (error) { issues.push(root + ' · ' + problem(error)) }
  }
  const catalog: ThinCatalog = {
    managerRoot, issues: [...issues, ...unknown.map(p => '无法访问已登记的路径 ' + p)],
    versions: items.filter(row => row.managed).map(row => ({
      root: row.root, name: row.name, active: row.active, mode: row.config.StorageMode ?? 'FullCopy',
      base: row.config.BaseFreezeRoot ?? null, dependents: related(items, row)
    }))
  }
  const digest = stamp([managerRoot, items.map(i => [i.root, i.dir, i.managed, i.active, sha(i.raw)]),
    catalog.issues, registryRaw && sha(registryRaw), settingsRaw && sha(settingsRaw), currentRaw && sha(currentRaw)])
  return { managerRoot, frozen, catalog, items, issues, unknown, digest, current, currentFile, currentRaw,
    settings, settingsFile, settingsRaw, registry, registryFile, registryRaw }
}

export type Inventory = Awaited<ReturnType<typeof inventory>>

export function removeRegistration(state: Inventory, root: string, edits: Edit[]) {
  const { registry, registryFile, registryRaw } = state
  if (!registry || !registryRaw) return
  const versions = registry.versions.filter(item => !same(item.freezeRoot, root))
  if (versions.length !== registry.versions.length) edits.push({ file: registryFile, before: registryRaw, after: encode({ ...registry, versions }) })
}
