import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { ShareGame, ShareManifest, ShareMod } from '../shared/share-v2'
import type { FreezeConfig } from '../shared/types'
import { readGameIdentity } from './game-identity'
import { checkedDirectory, inspectPath, verifyLayout } from './incremental-files'
import { planModLoadout } from './mod-loadout-planner'
import { discoverLocalMods } from './mod-resolver'
import { groupModCandidates } from './mod-sources'
import { fingerprintDirectory } from './share-package-fingerprint'
import { isTrustedShareIdentity } from './share-package-match'

export async function localGame(config: FreezeConfig): Promise<ShareGame> {
  if (!(await inspectPath(path.join(config.GamePath, 'projectzomboid.jar')))?.isFile()) throw new Error('缺少可验证的游戏 JAR。')
  const identity = await readGameIdentity(config.GamePath, config.BuildID ?? 'unknown', null)
  if (!isTrustedShareIdentity(identity) || identity.source !== 'binary' || !identity.jarSha256 || !/^\d{1,20}$/.test(identity.buildId)) {
    throw new Error('无法从当前冻结版确认版本、Build 和 JAR 指纹。')
  }
  if ((config.Version && config.Version !== identity.version)
    || (config.Revision && config.Revision !== identity.revision)
    || (config.GameJarSHA256 && config.GameJarSHA256.toUpperCase() !== identity.jarSha256)) {
    throw new Error('当前游戏二进制与冻结版登记不一致，请先校验版本。')
  }
  const { version, buildId, revision, jarSha256 } = identity
  return { version, buildId, revision, jarSha256 }
}

export function gameDiff(from: Omit<ShareGame, 'jarSha256'> & { jarSha256: string | null }, to: ShareGame) {
  const differences = []
  if (from.version !== to.version) differences.push('版本')
  if (from.buildId !== to.buildId) differences.push('Build ID')
  if (from.revision !== to.revision) differences.push('修订号')
  if (from.jarSha256?.toUpperCase() !== to.jarSha256) differences.push('JAR 指纹')
  return differences.join('、')
}

async function mapFolders(roots: string[]) {
  const names = new Set<string>()
  for (const root of roots) {
    const dir = path.join(root, 'media', 'maps')
    if (!await checkedDirectory(dir, true)) continue
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) names.add(entry.name)
    }
  }
  return names
}

/** Scan the isolated cache. Never seek a missing MOD in the live Workshop or substitute another source. */
export async function checkLoadout(
  config: FreezeConfig, version: string, profile: ShareManifest['profile'], maps: string[], expected?: ShareMod[]
) {
  const root = path.join(config.CachePath, 'mods')
  if (await checkedDirectory(root, true)) await verifyLayout(root)
  const resolved = await discoverLocalMods(root, version)
  const records = resolved.map(mod => mod.record)
  const grouped = groupModCandidates(records)
  const plan = planModLoadout(records, profile.modIds, profile.modIds, profile.workshopIds, version, true)
  const { blockers, warnings } = plan
  if (plan.autoAddedDependencies.length) blockers.push('缺少依赖 MOD ' + plan.autoAddedDependencies.join('、') + '。')
  if (plan.orderChanged) blockers.push('当前 MOD 顺序与依赖关系不一致，建议顺序为 ' + plan.orderedModIds.join(' → ') + '。')
  const selected = new Set(profile.modIds)
  const mods: ShareMod[] = []
  for (const [i, modId] of profile.modIds.entries()) {
    const candidates = grouped.get(modId)
    if (candidates?.length !== 1) continue // the planner records missing / ambiguous IDs
    const { rootPath, workshopId, selectedVersion } = candidates[0]
    const { digest: sha256 } = await fingerprintDirectory(rootPath)
    mods.push({ modId, workshopId, selectedVersion, sha256 })
    if (!expected) continue
    const remote = expected[i]
    if (remote.workshopId !== workshopId) blockers.push('MOD “' + modId + '”的工坊来源不同。')
    if (remote.selectedVersion !== selectedVersion) blockers.push('MOD “' + modId + '”的版本层不同。')
    if (remote.sha256 !== sha256) blockers.push('MOD “' + modId + '”的内容指纹不同。')
  }
  const installed = new Set(records.map(record => record.workshopId))
  const active = new Set(mods.map(mod => mod.workshopId))
  for (const item of profile.workshopIds) {
    if (!installed.has(item)) blockers.push('冻结版缺少工坊项目 ' + item + '。')
    else if (!active.has(item)) warnings.push('工坊项目 ' + item + ' 未对应启用的 MOD，仅比对了项目号。')
  }
  if (maps.length) {
    const layers = resolved.filter(mod => mod.record.modId && selected.has(mod.record.modId) && !mod.record.sourceIssue)
      .flatMap(mod => mod.layers)
    const folders = await mapFolders([config.GamePath, ...layers])
    for (const map of maps) {
      if (!folders.has(map)) blockers.push('当前游戏和已启用 MOD 中找不到地图目录 “' + map + '”。')
    }
  }
  return { blockers, warnings, mods }
}
