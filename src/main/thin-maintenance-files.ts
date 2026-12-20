import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FreezeConfig, ReferencedModRoot } from '../shared/types'
import { batches, directory, fileInfo, location, parse, readReceipt, same, stamp } from './dedup-files'
import { assertDedupSettled } from './dedup-service'
import { readGameIdentity } from './game-identity'
import { assertPackagesSettled, assertSegment, fingerprintTree, inspectPath, readRegularFile, sha, stageTree, type Tree } from './incremental-files'
import { frozenLaunchArguments } from './launch-arguments'
import { assertServerSettled } from './server-management'
import { encode, metadata, type Item } from './thin-maintenance-index'

const join = path.join
const header = '"RelativePath","Length","SHA256"\r\n'

export const rooted = (c: FreezeConfig, root: string): FreezeConfig => {
  const cache = join(root, 'cache')
  if (c.LaunchArguments && (!Array.isArray(c.LaunchArguments) || c.LaunchArguments.some(arg => typeof arg !== 'string'))) {
    throw new Error('版本启动参数无效。')
  }
  return { ...c, ManagerRoot: path.dirname(path.dirname(root)), FreezeRoot: root,
    GamePath: join(root, 'game'), CachePath: cache, ManifestPath: join(root, 'manifests'), ReportPath: join(root, 'reports'),
    BackupPath: join(root, 'backups'), LaunchArguments: frozenLaunchArguments(c.LaunchArguments, cache) }
}

export async function ready(row: Item, manager: string, old?: string) {
  const { root, config: c } = row
  if (!row.managed || !same(c.ManagerRoot, manager) ||
      !(same(c.FreezeRoot, root) || old && same(c.FreezeRoot, old)) ||
      !same(c.CachePath, join(c.FreezeRoot, 'cache')) || c.ShareInstallStatus === 'Quarantined') {
    throw new Error('仅支持当前版本库内、归属和路径明确的受管版本。' + row.name)
  }
  if (c.StorageMode !== 'ThinReference' && !same(c.GamePath, join(c.FreezeRoot, 'game'))) throw new Error('当前游戏目录与登记不符。')
  await directory(join(root, 'cache'))
  await directory(join(root, 'metadata'))
  await assertDedupSettled(root)
  await assertPackagesSettled(root)
  await assertServerSettled(c)
  if (await inspectPath(join(root, 'metadata', 'thin-maintenance-pending.json'))) throw new Error('本版留有中断的薄版维护记录，需先检查。')
}

export async function checkGame(base: Item) {
  const { config: c, root } = base
  if (c.StorageMode === 'ThinReference') throw new Error('基础版不能是其他薄版。')
  const game = join(root, 'game')
  await directory(game)
  await fileInfo(join(game, 'projectzomboid.jar'))
  const id = await readGameIdentity(game, c.BuildID ?? 'unknown', null)
  if (id.source !== 'binary' || !id.jarSha256 || id.version !== c.Version ||
      (c.Revision && id.revision !== c.Revision) || (c.GameJarSHA256 && id.jarSha256 !== c.GameJarSHA256)) {
    throw new Error('无法核对基础版游戏 JAR 的实际身份、版本或 revision。')
  }
  return id
}

export async function verifyRefs(thin: Item, base: Item, game: Awaited<ReturnType<typeof checkGame>>) {
  const c = thin.config
  const old = c.BaseFreezeRoot
  if (c.StorageMode !== 'ThinReference' || !old || !same(c.BaseGamePath ?? '', join(old, 'game')) ||
      !same(c.GamePath, join(old, 'game')) || !Array.isArray(c.ReferencedMods) ||
      (c.BuildID && c.BuildID !== game.buildId) || c.Version !== game.version ||
      c.BaseGameJarSHA256 !== game.jarSha256 || (c.GameJarSHA256 && c.GameJarSHA256 !== game.jarSha256) ||
      (c.BaseRevision && c.BaseRevision !== game.revision) || (c.Revision && c.Revision !== game.revision)) {
    throw new Error('薄版登记与基础版的游戏指纹、版本或来源不符。' + thin.name)
  }
  const names = new Set<string>()
  const mods: ReferencedModRoot[] = []
  const stamps: string[] = []
  for (const ref of c.ReferencedMods) {
    assertSegment(ref.name)
    const sourceName = path.basename(ref.sourcePath)
    assertSegment(sourceName)
    if (names.has(ref.name.toLowerCase()) || ref.linkMode !== 'hardlink' ||
        !same(ref.sourcePath, join(old, 'cache', 'mods', sourceName)) ||
        !same(ref.targetPath, join(c.CachePath, 'mods', ref.name))) {
      throw new Error('MOD 目录重复、路径异常或使用不受支持的目录联接。' + ref.name)
    }
    names.add(ref.name.toLowerCase())
    const sourcePath = join(base.root, 'cache', 'mods', sourceName)
    const targetPath = join(c.CachePath, 'mods', ref.name)
    const source = await fingerprintTree(sourcePath)
    const target = await fingerprintTree(targetPath)
    // FastLink intentionally omits empty directories. Compare every file.
    if (source.bytes !== ref.bytes || source.entries.length !== ref.files || stamp(source.entries) !== stamp(target.entries)) {
      throw new Error('引用的 MOD 已增减或内容不同，不会覆盖。' + ref.name)
    }
    const identities = await batches(source.entries, async ({ relative }) => {
      const from = await fileInfo(join(sourcePath, relative))
      const to = await fileInfo(join(targetPath, relative))
      return [from.id, to.id]
    })
    // Same-volume renames preserve NTFS hardlinks by file ID. If a move
    // produced independent files, retain the verified bytes as fallback copies.
    const linkedFiles = identities.filter(([a, b]) => a === b).length
    mods.push({ ...ref, sourcePath, targetPath, linkedFiles, copiedFiles: ref.files - linkedFiles })
    stamps.push(stamp([source.identity, target.identity, target.digest, identities]))
  }
  return { mods, digest: stamp(stamps) }
}

function manifest(tree: Tree, prefix = '') {
  let text = header
  for (const file of tree.entries) {
    if (prefix && !file.relative.startsWith(prefix)) continue
    text += '"' + file.relative.slice(prefix.length) + '","' + file.bytes + '","' + file.hash + '"\r\n'
  }
  return text
}

export async function copyPlan(base: Item, thin: Item) {
  const gameRoot = join(base.root, 'game')
  const loc = location(base.config.ManagerRoot, base.root)
  const baseline = await readRegularFile(loc.baseline)
  const lines = baseline.toString().replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.shift() !== header.trim()) throw new Error('游戏完整性清单标题异常。')
  const tracked = new Map<string, [number, string]>()
  for (const line of lines) {
    if (!line.trim()) continue
    const m = /^"([^"]+)","(\d+)","([a-f0-9]{64})"$/i.exec(line)
    if (!m) throw new Error('游戏基线格式异常。')
    const parts = m[1].split(/[\\/]/)
    parts.forEach(assertSegment)
    const relative = parts.join(path.sep).toLowerCase()
    if (tracked.has(relative)) throw new Error('游戏基线中存在重复文件。')
    tracked.set(relative, [Number(m[2]), m[3].toUpperCase()])
  }
  if (!tracked.has('projectzomboid.jar') || tracked.has('zombiebuddy.jar') || tracked.has('zbnative.dll')) {
    throw new Error('原游戏基线缺少游戏 JAR 或已含原生插件，请先核对。')
  }
  const all = await fingerprintTree(gameRoot)
  const entries = all.entries.filter(row => {
    const ref = tracked.get(row.relative.toLowerCase())
    if (!ref) return false
    if (ref[0] !== row.bytes || ref[1] !== row.hash) throw new Error('基础版游戏文件不符合基线。' + row.relative)
    return true
  })
  if (entries.length !== tracked.size) throw new Error('基础版游戏文件缺失，请先补齐。')
  const game: Tree = { ...all, entries, digest: stamp([all.directories, entries]), bytes: entries.reduce((n, row) => n + row.bytes, 0) }
  const cache = await fingerprintTree(thin.config.CachePath)
  const refs = base.config.StorageMode === 'Deduplicated' ? readReceipt(loc, await readRegularFile(loc.refs), baseline) : []
  return { gameRoot, game, cache, refs, omitted: all.entries.length - entries.length,
    digest: stamp([game.identity, game.digest, cache.identity, cache.digest, sha(baseline), refs]) }
}

async function independent(source: string, dest: string, tree: Tree) {
  const output = await stageTree(source, dest, tree)
  await batches(output.entries, async row => {
    if ((await fileInfo(join(dest, row.relative))).links !== 1) throw new Error('副本文件仍存在硬链接。')
  })
}

export async function copyIndependent(thin: Item, plan: Awaited<ReturnType<typeof copyPlan>>, stage: string, destination: string) {
  // Create fresh launcher metadata. Never propagate source paths, custom
  // JVM arguments or unknown legacy fields that may address another cache.
  const c = thin.config
  const config = rooted({
    ManagerRoot: '', FreezeRoot: '', GamePath: '', CachePath: '', ReportPath: '', BackupPath: '',
    Version: c.Version, Revision: c.Revision, FullVersion: c.FullVersion, BuildID: c.BuildID,
    GameJarSHA256: c.BaseGameJarSHA256, IdentityStatus: c.IdentityStatus,
    EffectiveModCount: c.EffectiveModCount, WorkshopProjectCount: c.WorkshopProjectCount
  }, destination)
  config.Created = new Date().toISOString()
  config.DisplayName = thin.name + ' · 独立副本'
  config.StorageMode = 'FullCopy'
  config.MigrationMode = 'SafeCopy'
  await fs.mkdir(stage)
  for (const folder of ['metadata', 'manifests', 'reports', 'backups']) await fs.mkdir(join(stage, folder))
  await independent(plan.gameRoot, join(stage, 'game'), plan.game)
  await batches(plan.refs, row => fs.chmod(join(stage, 'game', row.file), row.mode))
  await independent(thin.config.CachePath, join(stage, 'cache'), plan.cache)
  const save = (file: string, data: Buffer | string) => fs.writeFile(file, data, { flag: 'wx' })
  await save(join(stage, 'manifests', 'game.sha256.csv'), manifest(plan.game))
  await save(join(stage, 'manifests', 'mods.sha256.csv'), manifest(plan.cache, 'mods' + path.sep))
  await save(metadata(stage), encode(config))
  if (!same(parse<FreezeConfig>(await readRegularFile(metadata(stage))).FreezeRoot, destination)) throw new Error('独立版本登记回读失败。')
}
