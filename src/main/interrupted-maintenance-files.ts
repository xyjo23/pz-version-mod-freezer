import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FreezeConfig } from '../shared/types'
import { checkConfig, directory, identity, location, optional, parse, replace, stamp } from './dedup-files'
import { nativeRecord } from './experimental-agents'
import { assertSegment, baselineRoots, fingerprintTree, inspectPath, readRegularFile, sha } from './incremental-files'
import { checkReferences, moveVerified } from './incremental-service'
import { directoryFor, type Ownership } from './mod-package-store'
import { checkedNative, releaseByVersion, type NativeReceipt } from './zombiebuddy-native'
import { fileNames, folderName, gameFiles } from './zombiebuddy-sources'

const join = path.join
type TreeProof = { digest: string; identity: string }
type Manifest = { before: string; after: string; target: string }
type PackageRecord = Manifest & {
  priorLedger: string | null; nextLedger: string; outgoing: Ownership[]; added: Ownership[]
}
type NativeRecord = Manifest & {
  ledger: string | null; name: string; swap: boolean; adopt: boolean; version: string
  original: TreeProof | null; source: string; staged: string; previous: Awaited<ReturnType<typeof gameFiles>>
}
type ThinRecord = {
  action: 'rebind' | 'archive'; target: string; targetDir: string; destination: string; operation: string
  affected: { root: string; dir: string }[]
  files: { file: string; backup: string; before: string; after: string }[]
}
export type Recovery = {
  root: string; committed: boolean; facts: unknown[]; steps: (() => Promise<void>)[]; markers: string[]
  affected: string[]; description: string
}

function requireMatch(ok: unknown, info: string): asserts ok {
  if (!ok) throw new Error('记录与现场不符，请保留备份并核对 ' + info)
}

async function verify(folder: string, proof: TreeProof) {
  const tree = await fingerprintTree(folder, true)
  requireMatch(tree.identity === proof.identity && tree.digest === proof.digest, folder)
}

// Every rename is reversible. After another interruption, one and only one
// of the two locations must still have the expected identity AND content.
async function swap(plan: Recovery, name: string, live: string, stage: string, archive: string,
  original?: TreeProof | null, next?: TreeProof) {
  const staged = !!await inspectPath(stage)
  const saved = !!await inspectPath(archive)
  const active = !!await inspectPath(live)
  const newLive = !!next && !staged
  const oldLive = !!original && !saved
  requireMatch((!staged || next) && (!saved || original) && !(oldLive && newLive)
    && active === (oldLive || newLive) && (!plan.committed || (!staged && !oldLive)), name)
  if (next) await verify(staged ? stage : live, next)
  if (original) await verify(saved ? archive : live, original)
  plan.facts.push([live, staged, saved, active])
  if (!plan.committed) {
    if (newLive) plan.steps.push(() => moveVerified(live, stage, { name, ...next! }))
    if (saved) plan.steps.push(() => moveVerified(archive, live, { name, ...original! }))
  }
  return newLive
}

async function packages(plan: Recovery, op: string, mods: string, config: FreezeConfig, row: PackageRecord) {
  const current = await optional(join(path.dirname(op), 'installed.json'))
  const ledger = current && sha(current)
  plan.committed = ledger === row.nextLedger
  requireMatch(plan.committed || ledger === row.priorLedger, 'MOD 安装记录')
  const old = join(op, 'old')
  const stage = join(op, 'new')
  await directory(old)
  await directory(stage)
  const map = (items: Ownership[]) => new Map(items.map(({ current }) => {
    requireMatch(current.directory === directoryFor(current.modId), 'MOD 目录')
    return [current.directory, current]
  }))
  const outgoing = map(row.outgoing)
  const added = map(row.added)
  const ids = [...new Set([...row.outgoing, ...row.added].map(item => item.current.modId))]
  plan.description = '涉及 ' + ids.length + ' 个 MOD（' + ids.slice(0, 3).join('、') + (ids.length > 3 ? '…' : '') + '）。'
  const moved: { name: string }[] = []
  for (const name of new Set([...outgoing.keys(), ...added.keys()])) {
    if (await swap(plan, name, join(mods, name), join(stage, name), join(old, name), outgoing.get(name), added.get(name))) {
      moved.push({ name })
    }
  }
  if (!plan.committed && moved.length) {
    await checkReferences({ root: plan.root, version: config.Version!, key: row.target, mods,
      baseline: join(plan.root, 'manifests', 'mods.sha256.csv'), journal: op }, moved)
  }
}

type NativeFile = NonNullable<NativeRecord['previous'][number]>
async function moveNative(source: string, to: string, i: number, expected: NativeFile) {
  await directory(to)
  const name = fileNames[i]
  requireMatch(!await inspectPath(join(to, name)) && stamp((await gameFiles(source))[i]) === stamp(expected), name)
  await fs.rename(join(source, name), join(to, name))
  requireMatch(stamp((await gameFiles(to))[i]) === stamp(expected), name)
}

async function zombie(plan: Recovery, base: string, op: string, mods: string, config: FreezeConfig, row: NativeRecord) {
  const record = await nativeRecord(base, config)
  const { entry } = record
  const game = config.GamePath
  const old = join(op, 'previous')
  const release = releaseByVersion(row.version)
  plan.description = '目标版本 ' + release.version + '。'
  const original = await gameFiles(old)
  const active = await gameFiles(game)
  const next = { identity: row.staged, digest: row.source }
  plan.facts.push([record.before, active, original])
  plan.committed = record.before !== row.ledger
  if (plan.committed) {
    requireMatch(entry?.mod?.folder === row.name && entry.mod.digest === row.source
      && entry.native?.version === row.version && !entry.enabled, 'ZombieBuddy 登记')
    await checkedNative(game, entry.owned!, row.version)
  }
  for (const [i, name] of fileNames.entries()) {
    const prior = row.previous[i]
    const saved = original[i]
    const live = active[i]
    if (row.adopt) {
      requireMatch(!saved && prior && stamp(live) === stamp(prior), name)
      continue
    }
    if (prior && !saved) {
      requireMatch(!plan.committed && stamp(live) === stamp(prior), name)
      continue
    }
    requireMatch(stamp(saved) === stamp(prior), name)
    if (live) {
      const owned = parse<NativeReceipt>(await readRegularFile(join(op, 'installed-' + (i + 1) + '.json')))
      requireMatch(live.identity === owned[name] && live.digest === (i === 0 ? release.jar : release.dll), name)
      if (!plan.committed) {
        // Never unlink a native binary, even one matching the official release.
        const quarantine = join(op, 'recovered')
        if (await directory(quarantine, true)) requireMatch(!await inspectPath(join(quarantine, name)), name)
        plan.steps.push(async () => {
          await directory(op)
          if (!await directory(quarantine, true)) await fs.mkdir(quarantine)
          await moveNative(game, quarantine, i, live)
        })
      }
    }
    if (saved && !plan.committed) plan.steps.push(() => moveNative(old, game, i, saved))
  }
  assertSegment(row.name)
  const live = join(mods, row.name)
  if (row.swap) await swap(plan, row.name, live, join(op, 'next'), join(old, folderName), row.original, next)
  else await verify(live, next)
}

export async function planInstall(plan: Recovery, manager: string, base: string, op: string, raw: Buffer, isMod: boolean) {
  const loc = location(manager, plan.root)
  const configBytes = await readRegularFile(loc.config)
  const config = checkConfig(loc, configBytes)
  const mods = join(plan.root, 'cache', 'mods')
  await directory(mods)
  await directory(loc.game)
  const baseline = join(plan.root, 'manifests', 'mods.sha256.csv')
  const before = await readRegularFile(join(op, 'before.csv'))
  const active = await readRegularFile(baseline)
  const row = parse<Manifest>(raw)
  const target = stamp([path.resolve(plan.root).toLowerCase(), config.Version, config.BuildID, config.GameJarSHA256, config.Created])
  requireMatch(row.target === target && sha(before) === row.before, '原版登记和 MOD 基线')
  baselineRoots(before)
  if (isMod) await packages(plan, op, mods, config, parse<PackageRecord>(raw))
  else await zombie(plan, base, op, mods, config, parse<NativeRecord>(raw))
  const digest = sha(active)
  requireMatch(digest === row.after || (!plan.committed && digest === row.before), '当前 MOD 基线')
  plan.facts.push([sha(configBytes), digest])
  if (!plan.committed && digest !== row.before) plan.steps.push(() => replace(baseline, before, row.after))
}

export async function planThin(plan: Recovery, manager: string, base: string, op: string, raw: Buffer) {
  const row = parse<ThinRecord>(raw)
  const { target, destination, affected, files } = row
  location(manager, target)
  plan.root = target
  plan.affected = [target, ...affected.map(item => item.root)]
  requireMatch(op === row.operation && ['rebind', 'archive'].includes(row.action), op)
  const allowed = new Set([join(manager, 'current-freeze.json'), join(base, 'version-registry.json'),
    join(base, 'launcher-settings.json')])
  if (row.action === 'archive') {
    plan.description = '移出版本列表。'
    requireMatch(destination === join(op, 'archived', path.basename(target)) && !affected.length, destination)
    await directory(path.dirname(destination))
    const moved = await directory(destination, true)
    const original = await directory(target, true)
    const where = moved ? destination : target
    requireMatch(moved !== original && identity((await inspectPath(where))!) === row.targetDir, where)
    plan.committed = moved
    plan.facts.push(moved)
  } else {
    plan.description = '重新绑定基础版，涉及 ' + affected.length + ' 个版本目录。'
    location(manager, destination)
    plan.committed = true
    const markers: string[] = []
    for (const { root, dir } of affected) {
      const loc = location(manager, root)
      await directory(loc.meta)
      requireMatch(identity((await inspectPath(root))!) === dir, root)
      allowed.add(loc.config)
      allowed.add(join(loc.meta, 'reuse-record.json'))
      const file = join(loc.meta, 'thin-maintenance-pending.json')
      const marker = await optional(file)
      if (marker) {
        requireMatch(marker.equals(raw), file)
        markers.push(file)
      }
    }
    requireMatch(markers.includes(plan.markers[0]), '薄版记录')
    plan.markers = markers
  }
  const changes: (() => Promise<void>)[] = []
  for (const [i, edit] of files.entries()) {
    const { file, backup, before, after } = edit
    requireMatch(allowed.delete(file) && backup === i + '.bak', '薄版文件范围')
    const prior = await readRegularFile(join(op, backup))
    const current = sha(await readRegularFile(file))
    requireMatch(sha(prior) === before && (current === before || current === after), file)
    plan.facts.push([file, current])
    if (current !== after) plan.committed = false
    if (current !== before) changes.push(() => replace(file, prior, after))
  }
  if (plan.committed) return
  plan.steps.push(...changes.reverse())
  if (row.action === 'archive' && await directory(destination, true)) {
    plan.steps.push(async () => {
      await directory(destination)
      await directory(path.dirname(target))
      requireMatch(!await inspectPath(target) && identity((await inspectPath(destination))!) === row.targetDir, target)
      await fs.rename(destination, target)
    })
  }
}
