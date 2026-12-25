import path from 'node:path'
import type { IncrementalTarget } from '../shared/incremental'
import type { DownloadTask } from '../shared/mod-download'
import type { ModRepairChoice, ModRepairOptions } from '../shared/mod-repair'
import type { CompatibilityModRecord, FreezeVersionSummary } from '../shared/types'
import { assertPackagesSettled, baselineRoots, checkedDirectory, fingerprintTree, inspectPath, readRegularFile,
  sha, verifyLayout, type Tree } from './incremental-files'
import { workshopRecords, type SteamLocations } from './mod-download-workshop'
import { withPackage } from './mod-package-archive'
import type { Destination } from './mod-package-store'
import { discoverLocalMods, discoverProjectMods, type ResolvedMod } from './mod-resolver'

export type RepairServices = {
  base: string
  versions: () => Promise<FreezeVersionSummary[]>
  target: (expected: string) => Promise<IncrementalTarget>
  check: () => Promise<void>
  checkThin: (input: IncrementalTarget, names: string[]) => Promise<void>
  after: (input: IncrementalTarget) => Promise<string | undefined>
  steam?: () => Promise<SteamLocations>
  downloads?: () => Promise<DownloadTask[]>
  packageFor?: (id: string) => Promise<{ path: string; task: DownloadTask }>
  snapshots?: (input: IncrementalTarget) => Promise<{ label: string; root: string }[]>
}

export type ManifestRoot = { name: string; files: Map<string, string> }
export const key = (name: string) => name.normalize('NFC').toLowerCase()
export const samePath = (a: string, b: string) => key(path.resolve(a)) === key(path.resolve(b))

// Validate the entire CSV first. Keep top-level files (e.g. default.txt) out of
// the set of repairable roots without ever rewriting or re-baselining them.
export function parseManifest(bytes: Buffer) {
  baselineRoots(bytes)
  const roots = new Map<string, ManifestRoot>()
  for (const line of bytes.toString('utf8').split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue
    const [, file, length, hash] = /^"([^"]+)","(\d+)","([a-f0-9]{64})"$/i.exec(line)!
    const [name, ...relative] = file.split(/[\\/]/)
    if (!relative.length) continue
    const root = roots.get(key(name)) ?? { name, files: new Map<string, string>() }
    const item = key(relative.join('/'))
    if (name !== root.name || root.files.has(item)) throw new Error('MOD 基线存在路径冲突。')
    root.files.set(item, length + ':' + hash.toUpperCase())
    roots.set(key(name), root)
  }
  return roots
}

const entryKey = (name: string) => key(name.replaceAll('\\', '/'))
export const matches = (tree: Tree, root: ManifestRoot) =>
  tree.entries.length === root.files.size && tree.entries.every(entry =>
    root.files.get(entryKey(entry.relative)) === entry.bytes + ':' + entry.hash)
export const extraFile = (tree: Tree, root: ManifestRoot) =>
  tree.entries.some(entry => !root.files.has(entryKey(entry.relative)))

export type Candidate = {
  choice: ModRepairChoice
  record: CompatibilityModRecord
  name: string
  tree: Tree
  archive?: DownloadTask
}

async function openArchive<T>(services: RepairServices, download: DownloadTask, work: (folder: string) => Promise<T>,
  scope: 'metadata' | 'full') {
  const item = await services.packageFor!(download.id)
  if (!download.sha256 || item.task.status !== 'completed' || item.task.id !== download.id ||
      item.task.sha256 !== download.sha256) throw new Error('下载记录已变化。')
  return withPackage(services.base, item.path, download.sha256, work, scope)
}

export function useSource<T>(services: RepairServices, source: Pick<Candidate, 'record' | 'archive'>,
  work: (folder: string) => Promise<T>): Promise<T> {
  const { record, archive } = source
  if (!archive) return work(record.rootPath)
  const slot = path.basename(record.rootPath)
  if (!/^mod-\d+$/.test(slot)) throw new Error('缓存包目录无效。')
  return openArchive(services, archive, folder => work(path.join(folder, slot)), 'full')
}

// Only resolve the metadata up front. Verify the entire source tree against
// its own baseline before offering a candidate, and again before committing.
export async function sourceIndex(services: RepairServices, input: IncrementalTarget, target: Destination,
  options: ModRepairOptions, warnings: string[]) {
  type Source = Omit<Candidate, 'tree' | 'choice'> & {
    choice: Omit<ModRepairChoice, 'digest' | 'bytes' | 'files' | 'luaFiles'>
    baseline?: ManifestRoot; metadataHash?: string
  }
  const sources: Source[] = []
  const attempted = new Map<string, Promise<Candidate | null>>()
  async function attempt(label: string, work: () => Promise<void>) {
    try { await work() } catch (error) {
      warnings.push(label + ' 无法作为来源，已跳过。' + (error instanceof Error ? error.message : ''))
    }
  }
  async function add(kind: ModRepairChoice['kind'], label: string, identity: string, mods: ResolvedMod[],
    origin: string, baseline?: Map<string, ManifestRoot>, archive?: DownloadTask) {
    for (const { record, metadataPath } of mods) {
      const { modId, workshopId, rootPath, sourceIssue, sourceUncertainty } = record
      if (!modId || !metadataPath || !samePath(path.dirname(rootPath), origin)) continue
      if (sourceIssue || sourceUncertainty) continue
      const name = path.basename(rootPath)
      const root = baseline?.get(key(name))
      if (baseline && !root) continue
      const id = sha(JSON.stringify([kind, identity, name, modId]))
      if (sources.some(source => source.choice.id === id)) continue
      const choice = { id, kind, label: label + ' · ' + (archive ? modId : name), modId, workshopId,
        requires: record.require, incompatible: record.incompatible }
      const metadataHash = root ? root.files.get(entryKey(path.relative(rootPath, metadataPath)))?.split(':')[1]
        : sha(await readRegularFile(metadataPath))
      sources.push({ choice, record, name, archive, baseline: root, metadataHash })
    }
  }
  async function managed(root: string, label: string) {
    const mods = path.join(root, 'cache', 'mods')
    const baseline = parseManifest(await readRegularFile(path.join(root, 'manifests', 'mods.sha256.csv')))
    if (!await checkedDirectory(mods, true)) return
    await verifyLayout(mods)
    await add('frozen', label, key(root), await discoverLocalMods(mods, target.version), mods, baseline)
  }
  const manager = input.managerRoot
  await attempt('冻结版本库', async () => {
    for (const version of await services.versions()) {
      const root = version.freezeRoot
      if (version.origin !== 'Managed' || !version.isHealthy || version.shareInstallStatus === 'Quarantined' ||
          (version.managerRoot && !samePath(version.managerRoot, manager)) ||
          (version.storageMode && !['FullCopy', 'Deduplicated'].includes(version.storageMode)) ||
          !samePath(path.dirname(root), path.join(manager, 'frozen')) || samePath(root, target.root) ||
          !version.cachePath || !samePath(version.cachePath, path.join(root, 'cache')) ||
          version.version !== target.version || !version.buildId || version.buildId === 'unknown' ||
          version.buildId !== input.config.BuildID) continue
      await attempt(version.name, async () => {
        await assertPackagesSettled(root)
        await managed(root, '冻结版 ' + version.name)
      })
    }
  })
  if (services.snapshots) await attempt('历史快照', async () => {
    for (const { root, label } of await services.snapshots!(input)) {
      if (path.basename(root) !== 'payload' || !samePath(path.dirname(path.dirname(root)), path.join(manager, 'world-snapshots'))) continue
      await attempt(label, () => managed(root, label.startsWith('快照 ') ? label : '快照 ' + label))
    }
  })
  if (options.workshop && services.steam) await attempt('本机工坊', async () => {
    for (const row of await workshopRecords(await services.steam!())) {
      const project = row.source?.project
      if (row.state !== 'installed' || !row.source || !project || row.id !== project.id) continue
      const folder = path.join(row.source.modsPath, row.id)
      await attempt('工坊 ' + row.id, async () => {
        const mods = path.join(folder, 'mods')
        await verifyLayout(mods)
        await add('workshop', '工坊 ' + row.id, folder + ':' + project.manifest,
          await discoverProjectMods(folder, row.id, target.version), mods)
      })
    }
  })
  if (options.archives && services.downloads && services.packageFor) await attempt('下载缓存', async () => {
    for (const task of await services.downloads!()) {
      if (task.status !== 'completed' || !task.sha256) continue
      await attempt(task.name, () => openArchive(services, task, async folder =>
        add('archive', task.source + ' · ' + task.name, task.id + ':' + task.sha256,
          await discoverLocalMods(folder, target.version), folder, undefined, task), 'metadata'))
    }
  })
  async function verify(source: Source) {
    let verified: Candidate | null = null
    await attempt(source.choice.label, async () => {
      const tree = await useSource(services, source, root => fingerprintTree(root))
      if (source.baseline && !matches(tree, source.baseline)) throw new Error('来源与自身基线不一致。')
      if (tree.entries.some(row => /\.(exe|dll|com|bat|cmd|ps1|vbs|js|mjs|msi|scr|reg|sh|so|dylib|jar|class|lnk|url|sys|node|wasm|luac)$/i.test(row.relative))) {
        throw new Error('含可执行文件或插件，请单独核实。')
      }
      const choice = { ...source.choice, digest: tree.digest, bytes: tree.bytes, files: tree.entries.length,
        luaFiles: tree.entries.filter(file => /\.lua$/i.test(file.relative)).length }
      verified = { ...source, tree, choice }
    })
    return verified
  }
  return async (id: string | null, root?: ManifestRoot) => {
    const results: Candidate[] = []
    const hashes = new Set(root && [...root.files].filter(([file]) => /(^|\/)mod\.info$/i.test(file)).map(([, value]) => value.split(':')[1]))
    for (const source of sources) {
      if (root ? !hashes.has(source.metadataHash ?? '') : id !== source.choice.modId) continue
      if (!attempted.has(source.choice.id)) attempted.set(source.choice.id, verify(source))
      const candidate = await attempted.get(source.choice.id)
      if (candidate && (!root || matches(candidate.tree, root))) results.push(candidate)
    }
    return results.sort((a, b) => a.choice.id.localeCompare(b.choice.id))
  }
}
