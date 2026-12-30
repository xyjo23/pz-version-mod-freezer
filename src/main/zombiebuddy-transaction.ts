import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { nativeRecord } from './experimental-agents'
import { discoverZombieBuddy } from './experimental-agent-inspect'
import {
  assertSegment, baselineRoots, checkedDirectory, extendBaseline, fingerprintTree, inspectPath, readRegularFile, sha, stageTree, type Tree
} from './incremental-files'
import { replace } from './incremental-service'
import { checkedNative, checkNativeOptions, installNative, removeNative, type NativeReceipt } from './zombiebuddy-native'
import { fileNames, folderName, gameFiles, readPair, type LocalPackage } from './zombiebuddy-sources'
import type { IncrementalTarget } from '../shared/incremental'
import { maintenanceProof } from './interrupted-maintenance-proof'

type Change = {
  base: string
  target: IncrementalTarget
  record: Awaited<ReturnType<typeof nativeRecord>>
  previous: Awaited<ReturnType<typeof gameFiles>>
  local: LocalPackage
  root: string
  existing?: Tree
  baseline: Buffer
  adopt: boolean
  check(): Promise<void>
}

export function switchBaseline(before: Buffer, name: string, exists: boolean, tree: Tree) {
  assertSegment(name)
  const roots = baselineRoots(before)
  if (!exists && roots.has(name.toLowerCase())) throw new Error('目标目录仍有原有 MOD 基线，请先核对缺失的文件。')
  const lines = before.toString('utf8').split(/(?<=\n)/)
  const keep = lines.filter(line => /^"([^"\\/]+)[\\/]/.exec(line)?.[1].toLowerCase() !== name.toLowerCase())
  return extendBaseline(Buffer.from(keep.join('')), [{ name, tree }])
}

export async function checkedArchiveDirectory(dir: string) {
  await checkedDirectory(dir, true)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await checkedDirectory(dir)
}

async function checkTree(root: string, expected: Tree) {
  const now = await fingerprintTree(root, true)
  if (now.identity !== expected.identity || now.digest !== expected.digest) throw new Error('ZombieBuddy 目录在确认后发生变化。')
}

// No recursive delete. Even an unsuccessful operation keeps its own staging
// files. Only a pair we wrote and can still identify is eligible for removal.
export async function applyZombieFiles(change: Change) {
  const { record, previous, local, root, existing, baseline, adopt } = change
  const { GamePath: game, FreezeRoot, CachePath, LaunchArguments, Version, ManifestPath } = change.target.config
  const mods = path.join(CachePath, 'mods')
  const manifest = path.join(ManifestPath!, 'mods.sha256.csv')
  if (path.dirname(root) !== mods) throw new Error('目标超出当前版本 MOD 缓存。')
  const name = path.basename(root)
  assertSegment(name)
  const swap = local.root !== root
  const reports = path.join(FreezeRoot, 'reports', 'zombiebuddy')
  await checkedArchiveDirectory(reports)
  const id = randomUUID()
  const operation = path.join(reports, id)
  const marker = path.join(reports, 'pending.json')
  const old = path.join(operation, 'previous')
  const stage = path.join(operation, 'next')
  await fs.mkdir(operation)
  await fs.mkdir(old)
  const staged = swap ? await stageTree(local.root, stage, local.tree) : undefined
  const after = staged ? switchBaseline(baseline, name, !!existing || record.entry?.mod?.folder === name, staged) : baseline
  await fs.writeFile(path.join(operation, 'before.csv'), baseline, { flag: 'wx', flush: true })
  const plan = JSON.stringify({ id, name, adopt, swap, previous, installed: record.entry ?? null,
    target: record.key, ledger: record.before, staged: (staged ?? local.tree).identity,
    original: existing ? { digest: existing.digest, identity: existing.identity } : null,
    before: sha(baseline), after: sha(after), version: local.pair.release.version, source: local.tree.digest })
  await fs.writeFile(path.join(operation, 'plan.json'), plan, { flag: 'wx', flush: true })
  await change.check()
  await checkedArchiveDirectory(mods)
  await checkNativeOptions(game, LaunchArguments)
  if (JSON.stringify(previous) !== JSON.stringify(await gameFiles(game))) throw new Error('原生文件已变化，请重新预览。')
  if (existing) await checkTree(root, existing)
  else if (await inspectPath(root)) throw new Error('目标 MOD 目录刚刚出现，请重新预览。')
  if (!(await readRegularFile(manifest)).equals(baseline)) throw new Error('MOD 基线已变化，请重新预览。')
  if (staged) await checkTree(stage, staged)
  const retire = await maintenanceProof(change.base, 'zombie', FreezeRoot, id, plan, true)
  await fs.writeFile(marker, plan, { flag: 'wx', flush: true })
  const owned: NativeReceipt = {}
  const moved: string[] = []
  let oldMoved = false, placed = false, baselineUpdated = false, committed = false
  const archive = path.join(old, folderName)
  try {
    if (staged) {
      if (existing) {
        await fs.rename(root, archive)
        oldMoved = true
        await checkTree(archive, existing)
      }
      if (await inspectPath(root)) throw new Error('MOD 目标已被占用。')
      await fs.rename(stage, root)
      placed = true
      await checkTree(root, staged)
      await replace(manifest, after, sha(baseline))
      baselineUpdated = true
    }
    const jar = await discoverZombieBuddy(mods, Version!)
    if (jar !== path.join(root, 'libs', fileNames[0])) throw new Error('写入后的 MOD 来源不唯一。')
    const pair = await readPair(path.dirname(jar))
    if (pair.release.version !== local.pair.release.version) throw new Error('写入后版本核对失败。')
    if (adopt) {
      for (const file of previous) if (file) owned[file.name] = file.identity
    } else {
      for (const file of previous) {
        if (!file) continue
        const src = path.join(game, file.name)
        const dest = path.join(old, file.name)
        await fs.rename(src, dest)
        moved.push(file.name)
        const saved = (await gameFiles(old)).find(row => row?.name === file.name)
        if (saved?.identity !== file.identity || saved.digest !== file.digest) throw new Error('原生文件在备份时被替换。')
      }
      await installNative(game, pair.jar.bytes, pair.dll.bytes, owned, async () => {
        await fs.writeFile(path.join(operation, 'installed-' + Object.keys(owned).length + '.json'), JSON.stringify(owned), { flag: 'wx', flush: true })
      })
    }
    await checkedNative(game, owned, pair.release.version)
    await checkNativeOptions(game, LaunchArguments)
    await change.check()
    await checkTree(root, staged ?? local.tree)
    await record.commit(pair.info, owned, { folder: name, digest: local.tree.digest })
    committed = true
    await fs.unlink(marker)
    await retire()
    return operation
  } catch (cause) {
    if (committed) throw new Error('登记已提交，事务标记清理失败，请核对 ' + operation)
    try {
      if (!adopt && Object.keys(owned).length) {
        await removeNative(game, owned, local.pair.release.version)
      }
      for (const file of moved.reverse()) {
        const dest = path.join(game, file)
        if (await inspectPath(dest)) throw new Error('原路径已占用。')
        await fs.rename(path.join(old, file), dest)
      }
      if (placed && staged) {
        await checkTree(root, staged)
        await fs.rename(root, stage)
      }
      if (oldMoved) {
        if (await inspectPath(root)) throw new Error('MOD 目录已被占用。')
        await fs.rename(archive, root)
      }
      if (baselineUpdated) await replace(manifest, baseline, sha(after))
      if (JSON.stringify(previous) !== JSON.stringify(await gameFiles(game))) throw new Error('原生文件归属已变化。')
      await fs.unlink(marker)
      await retire()
    } catch {
      throw new Error('未完整恢复。已保留操作记录和原文件，请在再次操作前核对 ' + operation, { cause })
    }
    throw cause
  }
}
