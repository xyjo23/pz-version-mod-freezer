import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalTarget } from '../shared/incremental'
import type { ModRepairReceipt } from '../shared/mod-repair'
import { assertSegment, baselineRoots, checkedDirectory, extendBaseline, fingerprintTree, inspectPath, readRegularFile,
  sha, stageTree, verifyLayout, type Tree } from './incremental-files'
import { moveVerified, replace, resolveTarget } from './incremental-service'
import { readStore, type Destination } from './mod-package-store'
import { discoverLocalMods } from './mod-resolver'
import { key, useSource, type RepairServices } from './mod-repair-sources'
import type { Change } from './mod-repair-scan'

type Stamp = Pick<Tree, 'digest' | 'identity'>
type Row = { name: string; modId: string; original: Stamp | null; incoming: Stamp }
type RecordData = {
  id: string; date: string; target: string; status: ModRepairReceipt['status']
  before: string; after: string; ledger: string | null; rows: Row[]
}

const journal = (target: Destination) => path.join(target.root, 'reports', 'mod-repair')
const encode = (entry: RecordData) => JSON.stringify({ entry, checksum: sha(JSON.stringify(entry)) })
const stamp = ({ digest, identity }: Tree): Stamp => ({ digest, identity })
const isStamp = (value: Stamp) => value && /^[A-F0-9]{64}$/.test(value.digest) && /^\d+:\d+:\d+$/.test(value.identity)
const matches = (tree: Stamp | null, expected: Stamp | null) =>
  tree?.identity === expected?.identity && tree?.digest === expected?.digest

export function receipt(target: Destination, entry: RecordData): ModRepairReceipt {
  return { id: entry.id, status: entry.status, date: entry.date, directories: entry.rows.map(row => row.name),
    path: path.join(journal(target), entry.id) }
}

async function readEntry(target: Destination, pending: boolean) {
  const root = journal(target)
  const file = path.join(root, pending ? 'pending.json' : 'latest.json')
  if (!await checkedDirectory(root, true) || !await inspectPath(file)) return null
  const raw = await readRegularFile(file)
  const { entry, checksum }: { entry: RecordData; checksum: string } = JSON.parse(raw.toString())
  const invalid = new Error('MOD 修复收据已损坏或不属于此版本，拒绝继续。')
  if (!entry || entry.target !== target.key || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(entry.id) ||
      !Array.isArray(entry.rows) || !entry.rows.length || sha(JSON.stringify(entry)) !== checksum ||
      ![entry.before, entry.after].every(hash => /^[0-9A-F]{64}$/.test(hash)) ||
      !(pending ? entry.status === 'pending' : ['applied', 'undone'].includes(entry.status))) throw invalid
  const seen = new Set<string>()
  for (const row of entry.rows) {
    assertSegment(row.name)
    if (!row.modId || /^PV_/i.test(row.name) || seen.has(key(row.name)) ||
        !isStamp(row.incoming) || (row.original !== null && !isStamp(row.original))) throw invalid
    seen.add(key(row.name))
  }
  return { data: entry, hash: sha(raw) }
}

export async function lastRepair(target: Destination) {
  const found = await readEntry(target, true) ?? await readEntry(target, false)
  return found ? receipt(target, found.data) : null
}

async function clearMarker(target: Destination, entry: RecordData) {
  const file = path.join(journal(target), 'pending.json')
  if (sha(await readRegularFile(file)) !== sha(encode(entry))) throw new Error('事务标记已变化，请核对修复目录。')
  await fs.unlink(file)
}

async function state(folder: string): Promise<Stamp | null> {
  return await checkedDirectory(folder, true) ? stamp(await fingerprintTree(folder, true)) : null
}

async function guard(services: RepairServices, input: IncrementalTarget, target: Destination, entry: RecordData) {
  await services.check()
  await services.checkThin(input, entry.rows.map(row => row.name))
  const current = await services.target(input.config.FreezeRoot)
  if ((await resolveTarget(current, true)).key !== target.key || (await readStore(target)).hash !== entry.ledger) {
    throw new Error('当前版本或包管理记录已变化，请重新检查。')
  }
}

// Prior and staged trees never leave the same volume. Each rename is reversible.
// A crash may happen before or after any one rename, including during rollback.
// First account for every tree by identity AND hash before moving any of them.
async function restore(services: RepairServices, input: IncrementalTarget, target: Destination, entry: RecordData, undo: boolean) {
  const root = journal(target)
  const backup = path.join(root, entry.id)
  const pending: RecordData = { ...entry, status: 'pending' }
  if (sha(await readRegularFile(path.join(backup, 'record.json'))) !== sha(encode(pending))) {
    throw new Error('修复备份与当前收据不符，拒绝回滚。')
  }
  const before = await readRegularFile(path.join(backup, 'before.csv'))
  const after = await readRegularFile(path.join(backup, 'after.csv'))
  const baseline = sha(await readRegularFile(target.baseline))
  if (sha(before) !== entry.before || sha(after) !== entry.after ||
      (baseline !== entry.after && (undo || baseline !== entry.before))) throw new Error('基线或备份已变化，拒绝回滚。')
  const last = await readEntry(target, false)
  const moves: { from: string; to: string; row: Stamp & { name: string } }[] = []
  await checkedDirectory(path.join(backup, 'prior'))
  await checkedDirectory(path.join(backup, 'incoming'))
  for (const { name, original, incoming } of entry.rows) {
    const active = path.join(target.mods, name)
    const incomingPath = path.join(backup, 'incoming', name)
    const priorPath = path.join(backup, 'prior', name)
    const current = await state(active)
    const staged = await state(incomingPath)
    const prior = await state(priorPath)
    const applied = matches(current, incoming)
    const originalInPlace = !!original && matches(current, original)
    if ((undo && !applied) || (current && !applied && !originalInPlace) ||
        !matches(staged, applied ? null : incoming) || !matches(prior, originalInPlace ? null : original)) {
      throw new Error(name + ' 已修改、被替换或备份不完整，未自动移动。')
    }
    if (applied) moves.push({ from: active, to: incomingPath, row: { name, ...incoming } })
    if (original && !originalInPlace) moves.push({ from: priorPath, to: active, row: { name, ...original } })
  }
  await guard(services, input, target, entry)
  const marker = path.join(root, 'pending.json')
  if (undo) await replace(marker, encode(pending), null)
  else if (sha(await readRegularFile(marker)) !== sha(encode(pending))) throw new Error('待恢复记录已变化。')
  for (const move of moves) await moveVerified(move.from, move.to, move.row)
  if (baseline !== entry.before) await replace(target.baseline, before, baseline)
  if (sha(await readRegularFile(target.baseline)) !== entry.before) throw new Error('回滚后基线校验失败。')
  const done: RecordData = { ...entry, status: 'undone' }
  // Aborting an uncommitted transaction must not discard a previous usable receipt.
  if (!last || last.data.id === entry.id) await replace(path.join(root, 'latest.json'), encode(done), last?.hash ?? null)
  await clearMarker(target, pending)
  return receipt(target, done)
}

export async function reverseRepair(services: RepairServices, input: IncrementalTarget, target: Destination, id: string, recover: boolean) {
  const pending = await readEntry(target, true)
  const current = recover ? pending : await readEntry(target, false)
  if (!!pending !== recover || !current || current.data.id !== id || current.data.status === 'undone') {
    throw new Error('修复收据已过期，或操作与当前状态不符。')
  }
  return restore(services, input, target, current.data, !recover)
}

export async function commitRepair(services: RepairServices, input: IncrementalTarget, target: Destination,
  changes: Change[], before: Buffer, ledger: string | null) {
  const root = journal(target)
  const id = randomUUID()
  if (await readEntry(target, true)) throw new Error('请先恢复中断的修复。')
  const last = await readEntry(target, false)
  const backup = path.join(root, id)
  const additions = changes.filter(change => !change.restore).map(({ name, source }) => ({ name, tree: source.tree }))
  const after = additions.length ? extendBaseline(before, additions) : before
  baselineRoots(after)
  const space = await fs.statfs(target.root)
  const need = changes.reduce((sum, { source: { tree } }) => sum + tree.bytes + tree.entries.length * space.bsize, 0)
  if (space.bavail * space.bsize < need + before.length + 2 * after.length) throw new Error('空间不足，无法暂存全部修复文件。')
  await checkedDirectory(root, true)
  await fs.mkdir(root, { recursive: true })
  await checkedDirectory(root)
  await fs.mkdir(backup)
  const rows: Row[] = []
  const pending: RecordData = { target: target.key, id, date: new Date().toISOString(), rows,
    status: 'pending', before: sha(before), after: sha(after), ledger }
  const marker = path.join(root, 'pending.json')
  try {
    await fs.mkdir(path.join(backup, 'incoming'))
    await fs.mkdir(path.join(backup, 'prior'))
    await replace(path.join(backup, 'before.csv'), before, null)
    await replace(path.join(backup, 'after.csv'), after, null)
    for (const { name, source, old } of changes) {
      const incoming = await useSource(services, source, async folder =>
        stageTree(folder, path.join(backup, 'incoming', name), source.tree))
      rows.push({ name, modId: source.choice.modId, original: old ? stamp(old) : null, incoming: stamp(incoming) })
    }
    for (const { name, original } of rows) {
      if (!matches(await state(path.join(target.mods, name)), original)) throw new Error('目标目录已变化，拒绝覆盖 ' + name)
    }
    await guard(services, input, target, pending)
    if (sha(await readRegularFile(target.baseline)) !== pending.before) throw new Error('基线已变化，请重新扫描。')
    await replace(path.join(backup, 'record.json'), encode(pending), null)
    await replace(marker, encode(pending), null)
  } catch (error) {
    // No live files have been moved yet. Only discard our private staging dir.
    if (!await inspectPath(marker) && await checkedDirectory(backup, true)) await fs.rm(backup, { recursive: true, force: true })
    throw error
  }
  try {
    if (!await checkedDirectory(target.mods, true)) await fs.mkdir(target.mods)
    for (const { name, original, incoming } of rows) {
      const active = path.join(target.mods, name)
      if (original) await moveVerified(active, path.join(backup, 'prior', name), { name, ...original })
      await moveVerified(path.join(backup, 'incoming', name), active, { name, ...incoming })
    }
    if (pending.after !== pending.before) await replace(target.baseline, after, pending.before)
    if (sha(await readRegularFile(target.baseline)) !== pending.after) throw new Error('修复后基线校验失败。')
    await verifyLayout(target.mods)
    const installed = await discoverLocalMods(target.mods, target.version)
    for (const { name, modId } of rows) {
      const records = installed.filter(item => item.record.modId === modId)
      if (records.length !== 1 || records[0].record.sourceIssue || records[0].record.sourceUncertainty ||
          path.relative(target.mods, records[0].record.rootPath) !== name) throw new Error('修复后游戏无法唯一识别 ' + modId)
    }
    const done: RecordData = { ...pending, status: 'applied' }
    await replace(path.join(root, 'latest.json'), encode(done), last?.hash ?? null)
    await clearMarker(target, pending)
    return receipt(target, done)
  } catch (error) {
    try { await restore(services, input, target, pending, false) } catch (rollbackError) {
      throw new Error('修复失败，保留中断记录和备份，请在 MOD 修复中恢复。' + String(error) + ' / ' + String(rollbackError))
    }
    throw new Error('修复失败，已自动回滚。' + String(error))
  }
}
