import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { IncrementalItem, IncrementalPreview, IncrementalReceipt, IncrementalSource, IncrementalTarget } from '../shared/incremental'
import type { CompatibilityModRecord } from '../shared/types'
import { assertPackagesSettled, assertSegment, baselineRoots, checkedDirectory, extendBaseline, fingerprintTree, inspectPath, readRegularFile, sha, stageTree, verifyLayout, type Tree } from './incremental-files'
import { planModLoadout } from './mod-loadout-planner'
import { discoverLocalMods, discoverProjectMods, discoverWorkshopMods, gameVersionKey, normalizeModId } from './mod-resolver'
import { validWorkshopId } from './mod-download-workshop'
import { groupModCandidates } from './mod-sources'
import { isPathWithin } from './safe-write'

type Target = { root: string; mods: string; baseline: string; journal: string; version: string; key: string }
type Addition = { name: string; digest: string; identity: string }
type Transaction = IncrementalReceipt & { target: string; before: string; after: string; additions: Addition[] }
type Candidate = { item: IncrementalItem; record: CompatibilityModRecord; tree?: Tree }

const keyOf = (file: string) => path.resolve(file).toLowerCase()
const same = (a: string, b: string) => keyOf(a) === keyOf(b)
const busy = new Set<string>()
const exclusive = async <T>(input: IncrementalTarget, operation: (target: Target) => Promise<T>): Promise<T> => {
  const key = keyOf(input.config.FreezeRoot)
  if (busy.has(key)) throw new Error('此版本正在迁移或撤销，请等待完成。')
  busy.add(key)
  try {
    return await operation(await resolveTarget(input))
  } finally {
    busy.delete(key)
  }
}

export const resolveTarget = async ({ managerRoot, config }: IncrementalTarget, allowModRepair = false): Promise<Target> => {
  const root = config.FreezeRoot
  const version = config.Version ?? ''
  if (!same(config.ManagerRoot, managerRoot) || !same(path.dirname(root), path.join(managerRoot, 'frozen')) ||
      !same(config.CachePath, path.join(root, 'cache')) || !same(config.GamePath, path.join(root, 'game')) ||
      !same(config.ManifestPath ?? '', path.join(root, 'manifests')) ||
      (config.StorageMode && config.StorageMode !== 'FullCopy' && config.StorageMode !== 'Deduplicated') || config.ShareInstallStatus === 'Quarantined' ||
      gameVersionKey(version) < 0) throw new Error('增量迁移仅支持当前版本库内身份明确且正常的完整冻结版。')
  const mods = path.join(root, 'cache', 'mods')
  const baseline = path.join(root, 'manifests', 'mods.sha256.csv')
  const journal = path.join(root, 'reports', 'incremental')
  await checkedDirectory(config.CachePath)
  await checkedDirectory(config.GamePath)
  await checkedDirectory(mods, true)
  await checkedDirectory(journal, true)
  await assertPackagesSettled(root, allowModRepair)
  const key = sha(JSON.stringify([keyOf(root), version, config.BuildID, config.GameJarSHA256, config.Created]))
  return { root, mods, baseline, journal, version, key }
}

const publicReceipt = ({ id, path, status, names, files, bytes, createdAt }: Transaction): IncrementalReceipt =>
  ({ id, path, status, names, files, bytes, createdAt })

// Replace only our own transaction files and the existing hash list. Never unlink
// an existing destination as a fallback if the OS refuses atomic replacement.
export const replace = async (file: string, content: Buffer | string, expected: string | null): Promise<void> => {
  await checkedDirectory(path.dirname(file))
  const temp = `${file}.${randomUUID()}.tmp`
  const handle = await fs.open(temp, 'wx')
  try {
    await handle.writeFile(content)
    await handle.sync()
  } finally {
    await handle.close()
  }
  const current = await inspectPath(file) ? sha(await readRegularFile(file)) : null
  if (current !== expected) throw new Error('清单或收据已变化，拒绝覆盖。')
  await fs.rename(temp, file)
}

const serialize = (transaction: Transaction): string =>
  JSON.stringify({ transaction, digest: sha(JSON.stringify(transaction)) }, null, 2)

const updateStatus = async (tx: Transaction, status: Transaction['status']): Promise<Transaction> => {
  const next = { ...tx, status }
  await replace(tx.path, serialize(next), sha(serialize(tx)))
  return next
}

const loadLast = async (target: Target): Promise<Transaction | null> => {
  const pointer = path.join(target.journal, 'latest')
  if (!await inspectPath(pointer)) return null
  const id = (await readRegularFile(pointer)).toString()
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('增量事务指针无效。')
  const receipt = path.join(target.journal, id, 'receipt.json')
  const raw = await readRegularFile(receipt)
  const { transaction: tx, digest } = JSON.parse(raw.toString()) as { transaction: Transaction; digest: string }
  if (!tx || tx.id !== id || tx.target !== target.key || tx.path !== receipt || sha(JSON.stringify(tx)) !== digest ||
      !['Prepared', 'Applied', 'RollingBack', 'RolledBack'].includes(tx.status) ||
      !Array.isArray(tx.additions) || !tx.additions.length || !Array.isArray(tx.names) ||
      tx.names.length !== tx.additions.length || new Set(tx.names.map((n) => n.toLowerCase())).size !== tx.names.length) {
    throw new Error('增量收据损坏或不属于当前版本，拒绝执行。')
  }
  for (const [index, row] of tx.additions.entries()) {
    assertSegment(row.name)
    if (row.name !== tx.names[index]) throw new Error('收据目录与事务不匹配。')
  }
  return tx
}

const destination = (record: CompatibilityModRecord): string => {
  const folder = path.basename(record.rootPath)
  if (!record.workshopId || folder.startsWith(`WS${record.workshopId}__`)) return folder
  return `WS${record.workshopId}__${folder}`.replace(/\s+/g, '_').slice(0, 80)
}

const scan = async (target: Target, source: IncrementalSource) => {
  const sourcePath = source.modsPath
  if (same(sourcePath, target.root) || isPathWithin(target.root, sourcePath) || isPathWithin(sourcePath, target.root)) {
    throw new Error('增量来源与目标目录重叠。')
  }
  const before = await readRegularFile(target.baseline)
  const used = baselineRoots(before)
  if (await checkedDirectory(target.mods, true)) {
    await verifyLayout(target.mods)
    for (const entry of await fs.readdir(target.mods)) used.add(entry.toLowerCase())
  }
  const project = source.kind === 'Workshop' ? source.project : undefined
  if (project && (!validWorkshopId(project.id) || !validWorkshopId(project.manifest))) throw new Error('工坊项目信息无效。')
  const selectedPath = project && path.join(sourcePath, project.id)
  await verifyLayout(selectedPath ? path.join(selectedPath, 'mods') : sourcePath)
  const installed = (await discoverLocalMods(target.mods, target.version)).map((mod) => mod.record)
  const incoming = (project && selectedPath ? await discoverProjectMods(selectedPath, project.id, target.version)
    : source.kind === 'Workshop' ? await discoverWorkshopMods(sourcePath, target.version)
      : await discoverLocalMods(sourcePath, target.version)).map((mod) => mod.record)
  const existing = groupModCandidates(installed)
  const available = groupModCandidates(incoming)
  const destinations = new Map<string, number>()
  for (const mod of incoming) {
    const key = destination(mod).toLowerCase()
    destinations.set(key, (destinations.get(key) ?? 0) + 1)
  }
  const candidates: Candidate[] = []
  for (const record of incoming) {
    const name = destination(record)
    assertSegment(name)
    const { modId, workshopId } = record
    const unavailable = record.require.find((id) => !existing.has(id) && !available.get(id)?.some((mod) => !mod.sourceUncertainty))
    const blocker = record.sourceIssue || record.sourceUncertainty ||
      (!modId ? '无法确定 Mod ID。'
        : existing.has(modId) ? '目标已有相同 Mod ID。'
          : (available.get(modId)?.length ?? 0) > 1 ? '来源有多份可生效的同名 Mod ID。'
            : used.has(name.toLowerCase()) ? '目标目录或基线已有此名称。'
              : destinations.get(name.toLowerCase()) !== 1 ? '来源目录重名。'
                : unavailable ? `未找到可用的必需依赖：${unavailable}。` : null)
    const tree = blocker ? undefined : await fingerprintTree(record.rootPath)
    const item: IncrementalItem = {
      id: sha(keyOf(record.rootPath)), name: record.name, modId, workshopId,
      destination: name, files: tree?.entries.length ?? 0, bytes: tree?.bytes ?? 0,
      blocker, requires: record.require, incompatible: record.incompatible
    }
    candidates.push({ item, record, tree })
  }
  candidates.sort((a, b) => a.item.id.localeCompare(b.item.id))
  installed.sort((a, b) => a.rootPath.localeCompare(b.rootPath))
  const token = sha(JSON.stringify([target.key, source, sha(before), installed,
    candidates.map(({ item, record, tree }) => [item, record, tree?.digest, tree?.identity])]))
  return { before, candidates, installed, token }
}

export const previewIncremental = async (input: IncrementalTarget, source: IncrementalSource | null): Promise<IncrementalPreview> => {
  const target = await resolveTarget(input)
  const previous = await loadLast(target)
  const last = previous && publicReceipt(previous)
  if (!source || last?.status === 'Prepared' || last?.status === 'RollingBack') return { token: '', items: [], last }
  const { token, candidates } = await scan(target, source)
  return { token, items: candidates.map((candidate) => candidate.item), last }
}

const assertOwned = async (folder: string, addition: Addition): Promise<void> => {
  const actual = await fingerprintTree(folder, true)
  if (actual.identity !== addition.identity || actual.digest !== addition.digest) {
    throw new Error(`新增 MOD 已被修改或替换，拒绝自动移动：${addition.name}`)
  }
}

// Only inspect configuration lists, never open player databases or map chunks.
// A required dependency can be active even if it isn't named explicitly.
export const checkReferences = async (target: Target, pending: Pick<Addition, 'name'>[]): Promise<void> => {
  if (!pending.length) return
  await verifyLayout(target.mods)
  const mods = (await discoverLocalMods(target.mods, target.version)).map(({ record }) => record)
  const byId = groupModCandidates(mods)
  const removed = new Set(pending.map(({ name }) => name.toLowerCase()))
  const cache = path.join(target.root, 'cache')
  const check = async (file: string) => {
    if (!await inspectPath(file)) return
    const raw = (await readRegularFile(file)).toString('utf8').replace(/^\uFEFF/, '')
    const active = new Set<string>()
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s*mods?\s*=\s*(.*?)\s*$/i)
      if (match) match[1].split(/[;,]/).map(normalizeModId).filter(Boolean).forEach((id) => active.add(id))
      else if (path.basename(file).toLowerCase() === 'loaded.txt') active.add(normalizeModId(line))
    }
    for (const id of active) {
      for (const record of byId.get(id) ?? []) {
        if (removed.has(path.basename(record.rootPath).toLowerCase())) {
          throw new Error(`${path.relative(cache, file)} 正在使用 ${id}，请先核对启用清单与依赖再撤销。`)
        }
        for (const required of record.require) active.add(required)
      }
    }
  }
  const saves = path.join(cache, 'Saves')
  if (await checkedDirectory(saves, true)) {
    for (const mode of await fs.readdir(saves, { withFileTypes: true })) {
      if (mode.isSymbolicLink()) throw new Error('存档模式目录存在链接，无法确认 MOD 引用。')
      if (!mode.isDirectory()) continue
      const directory = path.join(saves, mode.name)
      for (const save of await fs.readdir(directory, { withFileTypes: true })) {
        if (save.isSymbolicLink()) throw new Error('存档目录存在链接，无法确认 MOD 引用。')
        if (save.isDirectory()) await check(path.join(directory, save.name, 'mods.txt'))
      }
    }
  }
  const servers = path.join(cache, 'Server')
  if (await checkedDirectory(servers, true)) {
    for (const name of await fs.readdir(servers)) if (/\.ini$/i.test(name)) await check(path.join(servers, name))
  }
  for (const name of ['default.txt', 'loaded.txt', 'mods.txt']) await check(path.join(target.mods, name))
}

export const moveVerified = async (from: string, to: string, row: Addition): Promise<void> => {
  await assertOwned(from, row)
  await checkedDirectory(path.dirname(to))
  if (await inspectPath(to)) throw new Error(`目标已存在，拒绝覆盖：${row.name}`)
  await fs.rename(from, to)
  await assertOwned(to, row)
}

// A renamed directory retains its file ID. If interrupted, each directory must
// still be present at exactly one of the two locations and owned by this receipt.
const rollback = async (target: Target, tx: Transaction, beforeCommit?: () => Promise<void>): Promise<IncrementalReceipt> => {
  if (tx.status === 'RolledBack') throw new Error('此次增量迁移已经撤销。')
  const directory = path.dirname(tx.path)
  const stage = path.join(directory, 'payload')
  await checkedDirectory(stage)
  const before = await readRegularFile(path.join(directory, 'before.csv'))
  const current = sha(await readRegularFile(target.baseline))
  if (sha(before) !== tx.before || (current !== tx.after && (tx.status === 'Applied' || current !== tx.before))) {
    throw new Error('MOD 基线或原始清单已变化，拒绝撤销。')
  }
  const original = baselineRoots(before)
  const pending: Addition[] = []
  for (const row of tx.additions) {
    if (original.has(row.name.toLowerCase())) throw new Error('收据包含原有 MOD，拒绝撤销。')
    const installed = path.join(target.mods, row.name)
    const staged = path.join(stage, row.name)
    const active = Boolean(await inspectPath(installed))
    const archived = Boolean(await inspectPath(staged))
    if (active === archived || (!active && tx.status === 'Applied')) throw new Error(`目录状态变化，拒绝撤销：${row.name}`)
    await assertOwned(active ? installed : staged, row)
    if (active) pending.push(row)
  }
  if (tx.status === 'Applied') await checkReferences(target, pending)
  await beforeCommit?.()
  const rolling = await updateStatus(tx, 'RollingBack')
  for (const row of pending) {
    await moveVerified(path.join(target.mods, row.name), path.join(stage, row.name), row)
  }
  if (current !== tx.before) await replace(target.baseline, before, tx.after)
  if (sha(await readRegularFile(target.baseline)) !== tx.before) throw new Error('撤销后的 MOD 基线校验未通过。')
  return publicReceipt(await updateStatus(rolling, 'RolledBack'))
}

export const rollbackIncremental = async (input: IncrementalTarget, id: string, beforeCommit?: () => Promise<void>): Promise<IncrementalReceipt> =>
  exclusive(input, async (target) => {
    const last = await loadLast(target)
    if (!last || last.id !== id) throw new Error('只能撤销当前版本最近一次增量迁移。')
    return rollback(target, last, beforeCommit)
  })

export const applyIncremental = async (
  input: IncrementalTarget, source: IncrementalSource, ids: string[], token: string, beforeCommit?: () => Promise<void>
): Promise<IncrementalReceipt> => exclusive(input, async (target) => {
  const previous = await loadLast(target)
  if (previous?.status === 'Prepared' || previous?.status === 'RollingBack') throw new Error('有未完成的增量迁移，请先撤销。')
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw new Error('请勾选一个或多个不同的 MOD。')
  const fresh = await scan(target, source)
  if (token !== fresh.token) throw new Error('增量预览已过期，请重新扫描。')
  const selected = fresh.candidates.filter(({ item }) => ids.includes(item.id))
  if (selected.length !== ids.length) throw new Error('所选 MOD 不在预览中。')
  for (const { item } of selected) if (item.blocker) throw new Error(`${item.name}：${item.blocker}`)
  const records = selected.map(({ record }) => record)
  const validation = planModLoadout([...fresh.installed, ...records], [], records.map((record) => record.modId!), null, target.version)
  if (validation.blockers.length) throw new Error(validation.blockers.join('\n'))

  const id = randomUUID()
  const directory = path.join(target.journal, id)
  const stage = path.join(directory, 'payload')
  const before = fresh.before
  const space = await fs.statfs(target.root, { bigint: true })
  const required = selected.reduce((sum, { item }) => sum + BigInt(item.bytes) + BigInt(item.files) * (space.bsize + 1024n), BigInt(before.length) * 2n)
  if (space.bavail * space.bsize < required + 1048576n) throw new Error('增量迁移可用空间不足，请先释放磁盘空间。')
  await checkedDirectory(target.journal, true)
  await fs.mkdir(target.journal, { recursive: true })
  await fs.mkdir(directory)
  await fs.mkdir(stage)
  await replace(path.join(directory, 'before.csv'), before, null)
  const staged = []
  for (const { item, record, tree } of selected) {
    const name = item.destination
    const copy = await stageTree(record.rootPath, path.join(stage, name), tree!)
    staged.push({ name, tree: copy })
  }
  // Resolve the staged folders exactly as the game-facing local catalog will.
  // Never issue a receipt for a copy whose renamed location changes its ID.
  const copies = await discoverLocalMods(stage, target.version)
  if (copies.length !== selected.length || selected.some(({ item, record }) => {
    const copy = copies.find(({ record: mod }) => mod.rootPath === path.join(stage, item.destination))?.record
    return !copy || copy.sourceIssue || copy.sourceUncertainty || copy.modId !== record.modId ||
      copy.workshopId !== record.workshopId || copy.selectedVersion !== record.selectedVersion
  })) throw new Error('暂存后 MOD 来源或生效层不一致，请核对目录与清单。')
  const after = extendBaseline(before, staged)
  const transaction: Transaction = {
    id, target: target.key, status: 'Prepared', createdAt: new Date().toISOString(),
    path: path.join(directory, 'receipt.json'), names: staged.map(({ name }) => name),
    files: staged.reduce((n, value) => n + value.tree.entries.length, 0),
    bytes: staged.reduce((n, value) => n + value.tree.bytes, 0),
    before: sha(before), after: sha(after),
    additions: staged.map(({ name, tree }) => ({ name, digest: tree.digest, identity: tree.identity }))
  }
  if (await checkedDirectory(target.mods, true)) await verifyLayout(target.mods)
  else await fs.mkdir(target.mods)
  const installed = (await discoverLocalMods(target.mods, target.version)).map((mod) => mod.record)
  installed.sort((a, b) => a.rootPath.localeCompare(b.rootPath))
  if (JSON.stringify(installed) !== JSON.stringify(fresh.installed) || sha(await readRegularFile(target.baseline)) !== transaction.before) {
    throw new Error('复制期间目标内容发生变化，请重新扫描。')
  }
  await beforeCommit?.()
  await replace(transaction.path, serialize(transaction), null)
  await replace(path.join(target.journal, 'latest'), id, previous ? sha(previous.id) : null)
  try {
    for (const row of transaction.additions) {
      await moveVerified(path.join(stage, row.name), path.join(target.mods, row.name), row)
    }
    await replace(target.baseline, after, transaction.before)
    if (sha(await readRegularFile(target.baseline)) !== transaction.after) throw new Error('新增 MOD 基线写入验证失败。')
    return publicReceipt(await updateStatus(transaction, 'Applied'))
  } catch (error) {
    try {
      await rollback(target, transaction)
    } catch (recoveryError) {
      throw new Error(`迁移中断，请保留收据并先撤销。${transaction.path}\n${error}\n${recoveryError}`)
    }
    throw error
  }
})
