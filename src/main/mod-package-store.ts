import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { ManagedMod } from '../shared/mod-package'
import { baselineRoots, checkedDirectory, extendBaseline, fingerprintTree, inspectPath, readRegularFile, sha, stageTree, type Tree } from './incremental-files'
import { moveVerified, replace, resolveTarget } from './incremental-service'
import { discoverLocalMods } from './mod-resolver'
import { maintenanceProof } from './interrupted-maintenance-proof'

export type Destination = Awaited<ReturnType<typeof resolveTarget>>
type Revision = Omit<ManagedMod, 'previous'> & { digest: string; identity: string }
export type Ownership = { current: Revision; previous: (Revision & { operation: string }) | null }
export type Incoming = Pick<ManagedMod, 'name' | 'modId' | 'task'> & { source: string; tree: Tree }

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
export const directoryFor = (id: string) => 'PV_' + sha(id).slice(0, 24)
const entry = ({ directory, digest, identity }: Revision) => ({ name: directory, digest, identity })
const encode = (target: Destination, rows: Ownership[]) => {
  const data = JSON.stringify({ target: target.key, rows })
  return JSON.stringify({ data, checksum: sha(data) })
}

export function summary({ current, previous }: Ownership): ManagedMod {
  const { id, directory, name, modId, files, bytes, installedAt, task } = current
  return { id, directory, name, modId, files, bytes, installedAt, task,
    previous: previous && { version: previous.task.version ?? previous.task.name, name: previous.name,
      ...(previous.task.source === 'Nexus' && previous.task.repositoryId && previous.task.assetId && previous.task.sha256
        ? { nexus: { project: previous.task.repositoryId, file: previous.task.assetId, sha256: previous.task.sha256 } } : {}) } }
}

export async function readStore(target: Destination) {
  const root = path.join(target.root, 'reports', 'mod-packages')
  const file = path.join(root, 'installed.json')
  const marker = path.join(root, 'pending.json')
  const rows: Ownership[] = []
  const exists = await checkedDirectory(root, true)
  if (exists && await inspectPath(marker)) throw new Error('检测到未完成的 MOD 事务，请先核对备份和操作记录。' + marker)
  const ledger = exists && await inspectPath(file) ? await readRegularFile(file) : null
  if (ledger) {
    const invalid = new Error('MOD 安装记录不完整或不属于当前版本，请核对备份。')
    const envelope = JSON.parse(ledger.toString())
    if (typeof envelope.data !== 'string' || sha(envelope.data) !== envelope.checksum) throw invalid
    const saved = JSON.parse(envelope.data)
    if (saved.target !== target.key || !Array.isArray(saved.rows)) throw invalid
    const unique = new Set<string>()
    for (const row of saved.rows as Ownership[]) {
      const { current, previous } = row
      if (unique.has(current.directory) || (previous && !uuid.test(previous.operation))) throw invalid
      for (const rev of previous ? [current, previous] : [current]) {
        if (!uuid.test(rev.id) || typeof rev.modId !== 'string' || rev.modId !== current.modId ||
            rev.directory !== directoryFor(rev.modId) || !/^[A-F0-9]{64}$/.test(rev.digest) ||
            !/^\d+:\d+:\d+$/.test(rev.identity) || !/^[A-F0-9]{64}$/.test(rev.task.sha256 ?? '')) throw invalid
      }
      unique.add(current.directory)
      rows.push(row)
    }
  }
  return { root, file, marker, rows, hash: ledger ? sha(ledger) : null }
}
type Store = Awaited<ReturnType<typeof readStore>>

export async function verifyRevision(folder: string, revision: Revision) {
  const tree = await fingerprintTree(folder, true)
  if (tree.digest !== revision.digest || tree.identity !== revision.identity) throw new Error('已安装的 MOD 或备份已被修改或替换，拒绝移动。' + revision.name)
  return tree
}

// Only remove exact rows owned by this receipt. Preserve all other bytes, even
// if an unrelated file on disk has changed since the freeze was created.
async function subtract(target: Destination, before: Buffer, outgoing: Ownership[]): Promise<Buffer> {
  if (!outgoing.length) return before
  const owned = new Set<string>()
  const roots = new Set<string>()
  for (const { current } of outgoing) {
    const tree = await verifyRevision(path.join(target.mods, current.directory), current)
    roots.add(current.directory.toLowerCase())
    for (const row of tree.entries) owned.add(JSON.stringify([path.join(current.directory, row.relative).toLowerCase(), row.bytes, row.hash]))
  }
  const filtered = before.toString('utf8').replace(/^"([^"]+)","(\d+)","([a-f0-9]{64})"(?:\r?\n|$)/gim, (line, file: string, size, digest) => {
    if (!roots.has(file.split(/[\\/]/)[0].toLowerCase())) return line
    if (!owned.delete(JSON.stringify([path.normalize(file).toLowerCase(), Number(size), digest.toUpperCase()]))) throw new Error('已安装 MOD 的基线与收据不符。')
    return ''
  })
  if (owned.size) throw new Error('已安装 MOD 的文件基线不完整。')
  return Buffer.from(filtered)
}

export async function commitPackages(target: Destination, store: Store, before: Buffer, outgoing: Ownership[],
  incoming: Incoming[], recheck: () => Promise<void>, base: string): Promise<string> {
  const operation = randomUUID()
  const dir = path.join(store.root, operation)
  const old = path.join(dir, 'old')
  const stage = path.join(dir, 'new')
  const receipt = path.join(dir, 'receipt.json')
  const baseline = await subtract(target, before, outgoing)
  const reserved = baselineRoots(baseline)
  const space = await fs.statfs(target.root, { bigint: true })
  const need = incoming.reduce((n, item) => n + BigInt(item.tree.bytes) + BigInt(item.tree.entries.length) * (space.bsize + 1024n), BigInt(before.length) * 3n)
  if (space.bavail * space.bsize < need + 1048576n) throw new Error('可用空间不足，无法暂存和备份。')
  await checkedDirectory(store.root, true)
  await fs.mkdir(store.root, { recursive: true })
  await fs.mkdir(dir)
  await fs.mkdir(old)
  await fs.mkdir(stage)
  await replace(path.join(dir, 'before.csv'), before, null)
  await replace(path.join(dir, 'before.json'), encode(target, store.rows), null)

  const staged: { name: string; tree: Tree }[] = []
  const added: Ownership[] = []
  for (const { source, task, name, modId, tree } of incoming) {
    const directory = directoryFor(modId)
    if (reserved.has(directory.toLowerCase())) throw new Error('目标基线已有同名内容。')
    const copy = await stageTree(source, path.join(stage, directory), tree)
    const prior = outgoing.find(row => row.current.modId === modId)?.current
    staged.push({ name: directory, tree: copy })
    added.push({
      current: { id: randomUUID(), installedAt: new Date().toISOString(), task, directory, modId, name,
        files: copy.entries.length, bytes: copy.bytes, digest: copy.digest, identity: copy.identity },
      previous: prior ? { ...prior, operation } : null
    })
  }
  const copies = await discoverLocalMods(stage, target.version)
  if (copies.length !== added.length || added.some(({ current }) => !copies.some(({ record }) =>
    record.rootPath === path.join(stage, current.directory) && !record.sourceIssue && !record.sourceUncertainty &&
    !record.workshopId && record.modId === current.modId))) throw new Error('暂存后 MOD 身份变化。')
  const after = staged.length ? extendBaseline(baseline, staged) : baseline
  const rows = store.rows.filter(row => !outgoing.includes(row)).concat(added)
  const ledger = encode(target, rows)
  const data = JSON.stringify({ operation, target: target.key, before: sha(before), after: sha(after),
    priorLedger: store.hash, nextLedger: sha(ledger), outgoing, added }, null, 2)
  await replace(receipt, data, null)
  await recheck()
  const latest = await readStore(target)
  if (latest.hash !== store.hash || sha(await readRegularFile(target.baseline)) !== sha(before)) throw new Error('安装记录或基线变化，请重新预览。')
  await checkedDirectory(target.mods, true)
  await fs.mkdir(target.mods, { recursive: true })
  const retire = await maintenanceProof(base, 'mod', target.root, operation, data, true)
  await replace(store.marker, data, null)
  const moves: { from: string; to: string; revision: Revision }[] = []
  let baselineWritten = false
  const move = async (source: string, destination: string, revision: Revision) => {
    const from = path.join(source, revision.directory)
    const to = path.join(destination, revision.directory)
    if (await inspectPath(to)) throw new Error('MOD 目标目录已被占用，拒绝覆盖。')
    moves.push({ from, to, revision })
    await moveVerified(from, to, entry(revision))
  }
  try {
    for (const row of outgoing) await move(target.mods, old, row.current)
    for (const row of added) await move(stage, target.mods, row.current)
    await replace(target.baseline, after, sha(before))
    baselineWritten = true
    await replace(store.file, ledger, store.hash)
  } catch (error) {
    try {
      for (const { from, to, revision } of moves.reverse()) {
        if (!await inspectPath(from)) await moveVerified(to, from, entry(revision))
      }
      if (baselineWritten) await replace(target.baseline, before, sha(after))
      await fs.unlink(store.marker)
      await retire()
    } catch {
      throw new Error('回退未完成，已保留现场并停止后续写入。请核对操作记录和备份。' + receipt)
    }
    throw error
  }
  // Never undo a committed ledger on a marker cleanup failure.
  try { await fs.unlink(store.marker) } catch { throw new Error('变更已提交，待处理标记无法清除。请核对记录。' + receipt) }
  await retire()
  return receipt
}
