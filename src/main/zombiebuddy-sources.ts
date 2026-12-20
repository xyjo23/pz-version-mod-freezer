import path from 'node:path'
import type { AgentIdentity } from '../shared/experimental-agents'
import type { IncrementalSource } from '../shared/incremental'
import type { ZombieChoice } from '../shared/zombiebuddy'
import { readPremain, snapshotFile } from './experimental-agent-inspect'
import { checkedDirectory, fingerprintTree, inspectPath, sha, verifyLayout, type Tree } from './incremental-files'
import { discoverLocalMods, discoverProjectMods, type ResolvedMod } from './mod-resolver'
import { zombieCatalog } from './zombiebuddy-catalog'
import { nativeSource } from './zombiebuddy-native'

export const folderName = 'WS3619862853__ZombieBuddy'
export const fileNames = ['ZombieBuddy.jar', 'zbNative.dll'] as const
export type Pair = Awaited<ReturnType<typeof readPair>>
export type LocalPackage = { root: string; tree: Tree; pair: Pair }
export type Source = { choice: ZombieChoice; local?: LocalPackage }
export type CatalogRelease = typeof zombieCatalog[number]

export async function readPair(root: string) {
  const file = path.join(root, fileNames[0])
  const jar = await snapshotFile(file, 32 * 1024 * 1024)
  const release = zombieCatalog.find(r => r.jar === jar.digest)
  if (!release) throw new Error('ZombieBuddy.jar 指纹与支持的官方版本不匹配。')
  const { premain, classMajor } = await readPremain(jar.bytes)
  const info: AgentIdentity = { source: 'zombiebuddy-native', name: fileNames[0], sha256: jar.digest, bytes: jar.bytes.length, classMajor, premain }
  const dll = await nativeSource(file, info)
  return { jar, dll, info, release }
}

export async function gameFiles(game: string) {
  await checkedDirectory(game)
  return Promise.all(fileNames.map(async name => {
    const file = path.join(game, name)
    const stat = await inspectPath(file)
    if (!stat) return null
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 32n * 1024n * 1024n) {
      throw new Error(name + ' 并非可独立管理的普通文件。')
    }
    if (!stat.size) return { name, identity: [stat.dev, stat.ino, 0, stat.mtimeNs, stat.birthtimeNs].join('-'), digest: sha('') }
    const { identity, digest } = await snapshotFile(file, 32 * 1024 * 1024)
    return { name, identity, digest }
  }))
}

export function selectMod(records: ResolvedMod[]) {
  const matches = records.filter(m => m.record.modId?.toLowerCase() === 'zombiebuddy' && !m.record.sourceIssue)
  if (matches.length > 1) throw new Error('发现多个适用的 ZombieBuddy，请先在 MOD 中心核对重复来源。')
  const match = matches[0]
  if (match?.record.sourceUncertainty) throw new Error(match.record.sourceUncertainty)
  if (match?.record.workshopId && match.record.workshopId !== '3619862853') throw new Error('同名 MOD 的工坊项目号不符。')
  return match?.record.rootPath as string | undefined
}

export async function cachedRoot(mods: string, version: string, managed?: string) {
  if (!await checkedDirectory(mods, true)) return undefined
  await verifyLayout(mods)
  const root = selectMod(await discoverLocalMods(mods, version))
  if (root && path.dirname(root) !== mods) throw new Error('仅支持冻结版 MOD 缓存中的独立目录。')
  if (managed) {
    const expected = path.join(mods, managed)
    if (root && root !== expected) throw new Error('已有其他位置的 ZombieBuddy，请先核对原缓存。')
    return await checkedDirectory(expected, true) ? expected : undefined
  }
  if (!root && await inspectPath(path.join(mods, folderName))) throw new Error('目标 MOD 文件夹已存在但无法唯一识别，请先检查 mod.info。')
  return root
}

export async function packageAt(root: string): Promise<LocalPackage> {
  const tree = await fingerprintTree(root, true)
  if (tree.entries.length > 4096 || tree.bytes > 128 * 1024 * 1024) throw new Error('ZombieBuddy 来源规模异常。')
  const pair = await readPair(path.join(root, 'libs'))
  for (const layer of ['42', 'common', '41']) {
    if (await inspectPath(path.join(root, layer, 'libs', fileNames[0]))) throw new Error('存在额外加载入口，请检查 MOD 来源。')
  }
  return { root, tree, pair }
}

export function sourceChoice(source: ZombieChoice['source'], label: string, release: CatalogRelease, local?: LocalPackage, manifest?: string): Source {
  const { version, jar, dll } = release
  const id = sha(JSON.stringify([source, version, local?.root, local?.tree.digest, local?.tree.identity, manifest]))
  return { choice: { source, label, version, jar, dll, id }, local }
}

export async function workshopPackage(source: IncrementalSource, version: string) {
  if (source.kind !== 'Workshop' || source.project?.id !== '3619862853' || !/^\d+$/.test(source.project.manifest)) {
    throw new Error('无法确认 ZombieBuddy 工坊来源。')
  }
  const dir = path.join(source.modsPath, source.project.id)
  await verifyLayout(path.join(dir, 'mods'))
  const root = selectMod(await discoverProjectMods(dir, source.project.id, version))
  if (!root) throw new Error('工坊中没有与此游戏版本匹配的 ZombieBuddy。')
  const local = await packageAt(root)
  return sourceChoice('workshop', '本机工坊 · 3619862853', local.pair.release, local, source.project.manifest)
}

export async function libraryPackage(parent: string, version: string) {
  const root = await cachedRoot(parent, version)
  if (!root || path.basename(root) !== folderName) throw new Error('已下载的来源缺少适用的 MOD 目录。')
  const local = await packageAt(root)
  const stamp = await snapshotFile(path.join(parent, 'verified.txt'), 256)
  if (stamp.bytes.toString() !== local.tree.digest) throw new Error('本地版本库未通过完整性核对。')
  return sourceChoice('library', '已校验的本地版本库', local.pair.release, local)
}
