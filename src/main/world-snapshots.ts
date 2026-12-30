import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalTarget } from '../shared/incremental'
import type { HeapSettings } from '../shared/runtime-settings'
import type { JobProgress } from '../shared/task-center'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import type { WorldRef } from '../shared/world-library'
import type { SnapshotCheck, SnapshotInterruption, SnapshotList, SnapshotPlan, SnapshotRecord, SnapshotRequest, WorldSnapshotApi } from '../shared/world-snapshots'
import { identity, optional, parse, same, stamp } from './dedup-files'
import { checkSnapshotPayload } from './backup-health'
import { assertDedupSettled } from './dedup-service'
import { assertPackagesSettled, assertSegment, baselineRoots, checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { frozenLaunchArguments } from './launch-arguments'
import { installSnapshotHeap, snapshotHeap } from './runtime-settings'
import { listSaveCenter } from './save-center'
import { assertServerSettled } from './server-management'
import { assertResumeSlotClear } from './world-continue'
import { copiedWorld, resolveWorld, worldModIds } from './world-library'
import { completeArchive, copySnapshot, snapshotLayout, treeDigest } from './world-snapshot-files'

export type SnapshotOptions = {
  base: string
  managerRoot(): Promise<string>
  versions(): Promise<FreezeVersionSummary[]>
  check(): Promise<void>
}
type Environment = Pick<FreezeConfig, 'Version' | 'FullVersion' | 'BuildID' | 'Revision' | 'GameJarSHA256' |
  'IdentityStatus' | 'WorkshopProjectCount' | 'EffectiveModCount' | 'LaunchArguments'>
type Meta = {
  record: SnapshotRecord; environment: Environment; heap: HeapSettings | null
  digest: string; mods: string; schema: 1
}
type Ticket = { id: string; action: SnapshotRequest; revision: string; expires: number }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const rootFor = (manager: string, id: string) => path.join(manager, 'world-snapshots', id)
const payloadFor = (meta: Meta) => path.join(meta.record.folder, 'payload')
const independent = '恢复和试运行会创建独立完整版本。仅包含所选单人世界，不写入原世界、不切换订阅。'
const disabled = '插件文件保存在 components 目录，原生加载器和 Java 授权不随副本生效。请在新版本重新核对和启用。'
const digest = (data: Buffer | null) => data ? sha(data) : null

function differences(record: SnapshotRecord, heap: HeapSettings | null, previous?: Meta) {
  if (!previous) return ['本世界的首份环境记录']
  const old = previous.record
  const changes: string[] = []
  if (record.version !== old.version || record.buildId !== old.buildId) {
    changes.push('版本 ' + old.version + ' / ' + old.buildId + ' → ' + record.version + ' / ' + record.buildId)
  }
  const added = record.modIds.filter(id => !old.modIds.includes(id))
  const removed = old.modIds.filter(id => !record.modIds.includes(id))
  if (added.length) changes.push('新增 ' + added.length + ' 项 ' + added.slice(0, 10).join('、'))
  if (removed.length) changes.push('移除 ' + removed.length + ' 项 ' + removed.slice(0, 10).join('、'))
  if (stamp(record.modIds.filter(id => !added.includes(id))) !== stamp(old.modIds.filter(id => !removed.includes(id)))) changes.push('MOD 顺序已调整')
  if (stamp(heap) !== stamp(previous.heap)) changes.push('Java 内存设置已变化')
  if (old.files !== record.files || old.bytes !== record.bytes) changes.push('文件数 ' + old.files + ' → ' + record.files + '，容量变化 ' + (record.bytes - old.bytes) + ' 字节')
  return changes.length ? changes : ['版本、启用清单、内存设置及文件总量无变化']
}

function versionConfig(meta: Meta, target: string, label: string): FreezeConfig {
  const cache = path.join(target, 'cache')
  return {
    ...meta.environment,
    ManagerRoot: path.dirname(path.dirname(target)), FreezeRoot: target, StorageMode: 'FullCopy',
    DisplayName: label, Created: new Date().toISOString(), LatestSaveActiveModCount: meta.record.modIds.length,
    GamePath: path.join(target, 'game'), CachePath: cache, ManifestPath: path.join(target, 'manifests'),
    BackupPath: path.join(target, 'backups'), ReportPath: path.join(target, 'reports'),
    LaunchArguments: frozenLaunchArguments(meta.environment.LaunchArguments, cache)
  }
}

async function freeBytes(manager: string) {
  const volume = await fs.statfs(manager)
  return volume.bavail * volume.bsize
}

async function createIndexFile(file: string, data: string) {
  const handle = await fs.open(file, 'wx', 0o600)
  let owner: string | undefined
  try {
    try {
      owner = identity(await handle.stat({ bigint: true }))
      await handle.writeFile(data)
      await handle.sync()
    } finally { await handle.close() }
  } catch (error) {
    const current = await inspectPath(file)
    if (owner && current?.isFile() && identity(current) === owner) await fs.unlink(file)
    throw error
  }
}

type Progress = (update: JobProgress) => void
export function createWorldSnapshots({ base, managerRoot, versions, check }: SnapshotOptions): Omit<WorldSnapshotApi, 'apply' | 'verify' | 'repairIndex'> & {
  verify(id: string, pending: boolean, progress?: Progress): Promise<SnapshotCheck>
  repairIndex(token: string, confirmed: boolean, progress?: Progress): Promise<string>
  exportSource(ref: WorldRef): Promise<{ meta: Meta; layout: Awaited<ReturnType<typeof snapshotLayout>>; baselines: (Buffer | null)[]; warnings: string[]; revision: string; manager: string }>
  apply(token: string, progress?: (update: JobProgress) => void): ReturnType<WorldSnapshotApi['apply']>
  sources(input: IncrementalTarget): Promise<{ label: string; root: string }[]>
} {
  const index = path.join(base, 'world-snapshot-index')
  const tickets = new Map<string, Ticket>()
  const anchor = (id: string) => path.join(index, id + '.json')
  const proof = (id: string) => path.join(index, id + '.proof')
  const repairs = new Map<string, { id: string; revision: string; expires: number }>()

  async function read(id: string, pending = false) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('快照编号无效。')
    const pin = parse<{ manager: string; hash: string }>(await readRegularFile(pending ? proof(id) : anchor(id)))
    if (pending && (!same(pin.manager, await managerRoot()) || await inspectPath(anchor(id)))) {
      throw new Error('快照归属已变化或索引已存在，不能覆盖。')
    }
    const folder = rootFor(pin.manager, id)
    const bytes = await readRegularFile(path.join(folder, 'snapshot.json'))
    if (sha(bytes) !== pin.hash) throw new Error('快照记录摘要不符。')
    const meta = parse<Meta>(bytes)
    const { record } = meta
    if (meta.schema !== 1 || record.id !== id || folder !== record.folder || record.version !== meta.environment.Version ||
        record.buildId !== meta.environment.BuildID || /^Multiplayer/i.test(record.mode)) throw new Error('快照身份无效。')
    assertSegment(record.name)
    assertSegment(record.mode)
    return meta
  }

  async function verify(id: string, pending: boolean, progress?: Progress) {
    await check()
    const meta = await read(id, pending)
    const result = await checkSnapshotPayload(payloadFor(meta), meta.record, meta, meta.environment.GameJarSHA256, progress)
    if (stamp(meta) !== stamp(await read(id, pending))) throw new Error('校验期间快照信息已变化。')
    return { ...result, revision: stamp([meta, result.revision]), label: meta.record.label }
  }

  async function interruptions() {
    const manager = await managerRoot()
    await checkedDirectory(manager)
    const result: SnapshotInterruption[] = []
    for (const item of await fs.readdir(manager, { withFileTypes: true })) {
      if (!/^\.(personal|world)-staging-/.test(item.name)) continue
      result.push({ path: path.join(manager, item.name), reason: item.name.startsWith('.personal-')
        ? '导入暂存目录。请保留现场，重新校验原备份包后恢复到新版本。'
        : '快照或试运行尚未提交。请保留现场，核对原世界或上一次已完成的快照。' })
    }
    const saves = path.join(manager, 'save-backups')
    if (await checkedDirectory(saves, true)) for (const name of await fs.readdir(saves)) {
      if (name.startsWith('.pz-save-')) result.push({ path: path.join(saves, name),
        reason: '存档切换可能中断。请保留目录，优先核对存档中心的恢复前备份，避免整档替换。' })
    }
    const root = path.join(manager, 'world-snapshots')
    if (await checkedDirectory(root, true)) for (const item of await fs.readdir(root, { withFileTypes: true })) {
      const id = item.name
      if (!uuid.test(id)) continue
      const folder = rootFor(manager, id)
      try {
        if (!item.isDirectory()) throw new Error('快照目录类型异常或存在链接。')
        if (await checkedDirectory(index, true) && await inspectPath(anchor(id))) { await read(id); continue }
        if (!(await inspectPath(proof(id)))) throw new Error('缺少索引和独立校验凭据，请保留目录并核对其他备份。')
        await read(id, true)
        result.push({ path: folder, reason: '快照缺少索引，已找到提交凭据。可在完整检查通过后重新登记。', pendingId: id })
      } catch (error) { result.push({ path: folder, reason: '不能自动修复。' + message(error) }) }
    }
    return result
  }

  async function history() {
    const metas: Meta[] = []
    const warnings: string[] = []
    if (await checkedDirectory(index, true)) {
      for (const file of await fs.readdir(index)) {
        if (!file.endsWith('.json')) continue
        try { metas.push(await read(file.slice(0, -5))) }
        catch (error) { warnings.push('已跳过 ' + file + ' · ' + message(error)) }
      }
    }
    metas.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt))
    return { metas, warnings }
  }

  async function list(ref?: WorldRef): Promise<SnapshotList> {
    const { metas, warnings } = await history()
    if (!ref) return { records: metas.map(m => m.record), warnings }
    const { version: v, row, saveId } = await resolveWorld(base, await versions(), ref)
    const atPath = metas.map(m => m.record).filter(r => r.key === ref.key)
    const records = atPath.filter(r => r.sourceSaveId === saveId)
    if (atPath.length !== records.length) warnings.push('同一路径的其他世界或旧版快照仍可在“查看全部”中找到。')
    try {
      const center = await listSaveCenter({
        managerRoot: v.managerRoot!, cachePath: v.cachePath!, version: row.version, buildId: row.buildId, source: 'Frozen', managed: true
      })
      warnings.push(...center.warnings)
      const candidates = center.backups.filter(b => b.kind !== 'migration' && b.kind !== 'legacy' && b.name === row.name && b.mode === row.mode)
      const backup = candidates.find(b => b.canReplace && b.sourceSaveId === saveId)
      if (!backup && candidates.length) warnings.push('同名备份的来源目录无法与当前世界匹配。请到存档中心核对。')
      return { records, warnings, lastBackupAt: backup?.createdAt }
    } catch (error) {
      return { records, warnings: [...warnings, '存档备份时间不可用。' + message(error)] }
    }
  }

  async function inspect(action: SnapshotRequest, id: string, copied = false, portable = false) {
    await check()
    const manager = await managerRoot()
    await checkedDirectory(manager)
    const warnings = [independent]
    const targetPath = action.action === 'capture' ? rootFor(manager, id) : path.join(manager, 'frozen', 'world-' + id)
    await checkedDirectory(path.dirname(targetPath), true)
    if (await inspectPath(targetPath)) throw new Error('目标已被占用，请重新预览。')
    if (typeof action.label !== 'string' || action.label.trim().length > 90 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(action.label)) {
      throw new Error('名称过长或包含控制字符。')
    }
    let meta: Meta
    let layout: Awaited<ReturnType<typeof snapshotLayout>>
    let sourcePath: string
    let state: unknown
    let baselines: (Buffer | null)[] = []
    if (action.action === 'restore') {
      meta = await read(action.id)
      sourcePath = meta.record.folder
      layout = await snapshotLayout({ archive: payloadFor(meta) })
      state = stamp(meta)
      warnings.push('发布前将校验全部归档内容。原版本即使已移除也可独立恢复。')
    } else {
      if (action.action !== 'capture' && action.action !== 'trial') throw new Error('未知的快照操作。')
      const registered = await versions()
      const { row, version: v } = await resolveWorld(base, registered, action.ref)
      const root = v.freezeRoot
      const cache = v.cachePath!
      const game = v.gamePath!
      const raw = await readRegularFile(path.join(root, 'metadata', 'freeze.json'))
      const c = parse<FreezeConfig>(raw)
      if (c.Version !== row.version || (c.BuildID ?? '') !== row.buildId ||
          !same(c.CachePath, cache) || !same(c.FreezeRoot, root) || !same(c.GamePath, game) ||
          !same(manager, v.managerRoot!) || c.ShareInstallStatus === 'Quarantined') throw new Error('冻结版登记信息不一致。')
      await assertPackagesSettled(root)
      await assertDedupSettled(root)
      await assertServerSettled(c)
      let gameRoot = root
      if (v.storageMode === 'ThinReference') {
        const donor = registered.find(other => other.origin === 'Managed' && other.isHealthy && same(other.freezeRoot, c.BaseFreezeRoot!) &&
          same(other.managerRoot!, manager) && same(other.gamePath!, game) && same(path.join(other.freezeRoot, 'game'), game) &&
          other.version === v.version && other.buildId === v.buildId)
        if (!donor) throw new Error('薄版的同构建基础版不可用。')
        gameRoot = donor.freezeRoot
        await assertPackagesSettled(donor.freezeRoot)
        await assertDedupSettled(donor.freezeRoot)
        warnings.push('薄版的共享文件将复制为独立文件。旧式目录联接需先在薄版维护中处理。')
      } else if (!same(game, path.join(root, 'game'))) throw new Error('游戏路径超出所属版本。')
      await assertResumeSlotClear(game)
      const agents = stamp([path.resolve(root).toLowerCase(), c.Version, c.BuildID, c.GameJarSHA256, c.Created])
      const heap = await snapshotHeap(base, c)
      sourcePath = row.savePath
      layout = await snapshotLayout({ game, cache, agents: path.join(base, 'experimental-agents', agents), mode: row.mode, name: row.name,
        ...(portable ? { isolated: path.join(root, 'components') } : {}) })
      const modIds = worldModIds(row.contextPath ? await readRegularFile(row.contextPath) : null)
      const launch = (c.LaunchArguments ?? []).filter(a => /^-(?:debug|safemode|nosound|novoip|nosteamlogging|noasync)$/i.test(a))
      if (c.LaunchArguments?.some(a => !launch.includes(a) && !/^-cachedir=/i.test(a))) warnings.push('自定义启动参数仅保留安全的单机选项。')
      if (!row.canContinue) warnings.push('副本仍需通过启动检查。' + row.reason)
      baselines = await Promise.all(['game', 'mods'].map(async kind => {
        const manifests = path.join(kind === 'game' ? gameRoot : root, 'manifests')
        if (!await checkedDirectory(manifests, true)) return null
        return optional(path.join(manifests, kind + '.sha256.csv'))
      }))
      if (baselines[0] && layout.dirs.includes(path.join('components', 'native'))) {
        const required = baselineRoots(baselines[0])
        if (required.has('zombiebuddy.jar') || required.has('zbnative.dll')) throw new Error('原生加载器已列入游戏基线，请先核对游戏完整性。')
      }
      if (baselines.includes(null)) warnings.push('缺失的校验基线将按本地文件生成，请先确认来源可靠。已存在的基线保持原样。')
      const record: SnapshotRecord = {
        id, key: row.key, label: '', createdAt: new Date().toISOString(), folder: targetPath, sourcePath, name: row.name,
        sourceSaveId: row.saveId, mode: row.mode, version: row.version, buildId: row.buildId, versionName: row.versionName, modIds,
        bytes: layout.bytes + baselines.reduce((n, file) => n + (file?.length ?? 0), 0),
        files: layout.items.length + baselines.filter(Boolean).length, changes: []
      }
      if (!portable) record.changes = differences(record, heap, (await history()).metas.find(m =>
        m.record.key === row.key && m.record.sourceSaveId === row.saveId))
      meta = {
        schema: 1, record, heap, mods: '', digest: '',
        environment: {
          Version: row.version, FullVersion: c.FullVersion, BuildID: row.buildId, Revision: c.Revision ?? c.BaseRevision,
          IdentityStatus: c.IdentityStatus, GameJarSHA256: c.GameJarSHA256 || c.BaseGameJarSHA256,
          WorkshopProjectCount: c.WorkshopProjectCount, EffectiveModCount: c.EffectiveModCount, LaunchArguments: launch
        }
      }
      state = [row.revision, heap, sha(raw), baselines.map(digest), modIds]
    }
    if (layout.dirs.includes('components')) warnings.push(disabled)
    if (layout.dirs.some(dir => /^cache[\\/]mods[\\/]PV_/i.test(dir))) warnings.push('下载管理器安装的 MOD 将保留文件。新版本不继承原安装、更新或撤销记录。')
    if (meta.heap) warnings.push('沿用 Java 内存 ' + meta.heap.initialMb + '–' + meta.heap.maximumMb + ' MB，启动时重新检查可用内存。')
    const { mode, name, version, buildId, modIds, changes } = meta.record
    const suffix = { trial: '试运行', restore: '恢复', capture: '快照' }[action.action]
    const label = action.label.trim() || name + ' · ' + suffix + ' ' + id.slice(0, 6)
    const bytes = action.action === 'restore' ? layout.bytes : meta.record.bytes
    const available = await freeBytes(manager)
    if (!copied && available < bytes + layout.items.length * 4096 + 1048576) throw new Error('空间不足，无法创建独立完整副本。')
    const plan: SnapshotPlan = {
      token: '', action: action.action, sourcePath, targetPath, label, version, buildId, mode, name, modIds, changes,
      files: action.action === 'restore' ? layout.items.length : meta.record.files, bytes, available, warnings
    }
    return { plan, layout, meta, baselines, manager, revision: stamp([targetPath, state, layout.revision]) }
  }

  return {
    list,
    interruptions,
    async verify(id, pending, progress) {
      repairs.clear()
      const { revision, ...report } = await verify(id, pending === true, progress)
      if (pending !== true) return report
      const token = randomUUID()
      repairs.set(token, { id, revision, expires: Date.now() + 15 * 60_000 })
      return { ...report, token }
    },
    async repairIndex(token, confirmed, progress) {
      const ticket = repairs.get(token)
      repairs.delete(token)
      if (!ticket || ticket.expires < Date.now() || confirmed !== true) throw new Error('请先重新检查快照并确认补登记。')
      const { id } = ticket
      const fresh = await verify(id, true, progress)
      if (fresh.revision !== ticket.revision) throw new Error('快照在确认前发生变化，请重新检查。')
      await check()
      const meta = await read(id, true)
      if (stamp([meta, (await snapshotLayout({ archive: payloadFor(meta) })).revision]) !== ticket.revision) {
        throw new Error('补登记前快照发生变化，请重新检查。')
      }
      const data = await readRegularFile(proof(id))
      const pin = parse<{hash: string; manager: string}>(data)
      if (!same(pin.manager, await managerRoot()) || pin.hash !== sha(await readRegularFile(path.join(meta.record.folder, 'snapshot.json')))) {
        throw new Error('快照校验凭据已变化。')
      }
      await createIndexFile(anchor(id), data.toString('utf8'))
      return '已补登记快照。可在环境快照的“查看全部”中预览恢复副本，原世界未变。'
    },
    // Only main-process callers can access the source files. Portable exports
    // never require room for an intermediate snapshot in the source library.
    async exportSource(ref) {
      const source = await inspect({ action: 'capture', ref, label: '' }, 'portable-preview', true, true)
      return { ...source, warnings: source.plan.warnings.filter(note => note !== independent) }
    },
    async sources({ config, managerRoot: manager }) {
      const result: { label: string; root: string }[] = []
      if (!config.Version || !config.BuildID || config.BuildID === 'unknown') return result
      for (const meta of (await history()).metas) {
        const { version, buildId, label, createdAt } = meta.record
        if (version !== config.Version || buildId !== config.BuildID ||
            !same(path.dirname(meta.record.folder), path.join(manager, 'world-snapshots'))) continue
        const root = payloadFor(meta)
        try {
          if (sha(await readRegularFile(path.join(root, 'manifests', 'mods.sha256.csv'))) === meta.mods) {
            result.push({ label: label + ' · ' + createdAt.slice(0, 16).replace('T', ' ') + ' UTC · ' + meta.record.id.slice(0, 6), root })
          }
        } catch { /* Missing or invalid archives are never used to repair live files. */ }
      }
      return result
    },
    async preview(request) {
      const action = structuredClone(request)
      const id = randomUUID()
      const { plan, revision } = await inspect(action, id)
      const token = randomUUID()
      for (const [key, ticket] of tickets) if (ticket.expires < Date.now() || tickets.size >= 12) tickets.delete(key)
      tickets.set(token, { id, action, revision, expires: Date.now() + 15 * 60_000 })
      return { ...plan, token }
    },
    async apply(token, progress) {
      const ticket = tickets.get(token)
      tickets.delete(token)
      if (!ticket || ticket.expires < Date.now()) throw new Error('预览已过期，请重新核对世界。')
      const { id, action, revision } = ticket
      const data = await inspect(action, id)
      if (data.revision !== revision) throw new Error('世界或环境已变化，请重新预览。')
      const { plan: { targetPath, label }, layout, manager, meta, baselines } = data
      const capture = action.action === 'capture'
      const stage = path.join(manager, '.world-staging-' + id)
      await fs.mkdir(stage)
      const owner = identity(await fs.lstat(stage, { bigint: true }))
      let published = false
      try {
        const payload = capture ? path.join(stage, 'payload') : stage
        if (capture) await fs.mkdir(payload)
        const entries = await copySnapshot(layout, payload, progress)
        if (action.action === 'restore') {
          if (treeDigest(layout.dirs, entries) !== meta.digest) throw new Error('快照内容摘要与归档时不一致，已阻止恢复。')
        } else {
          Object.assign(meta, await completeArchive(layout.dirs, entries, payload, baselines))
          meta.record.label = label
        }
        const jar = meta.environment.GameJarSHA256
        if (jar && entries.find(e => e.relative.toLowerCase() === path.join('game', 'projectzomboid.jar'))?.hash !== jar.toUpperCase()) {
          throw new Error('游戏 JAR 与登记身份不符。请先核验游戏文件。')
        }
        const config = versionConfig(meta, targetPath, label)
        const record = Buffer.from(JSON.stringify(meta))
        if (capture) {
          await fs.writeFile(path.join(stage, 'snapshot.json'), record, { flag: 'wx', flush: true })
          await checkedDirectory(index, true)
          await fs.mkdir(index, { recursive: true })
          await checkedDirectory(index)
          if (await inspectPath(anchor(id))) throw new Error('快照编号已登记。')
        } else {
          for (const name of ['metadata', 'reports', 'backups']) await fs.mkdir(path.join(stage, name))
          await fs.writeFile(path.join(stage, 'metadata', 'freeze.json'), JSON.stringify(config, null, 2), { flag: 'wx' })
          await fs.writeFile(path.join(stage, 'metadata', 'world-copy.json'), JSON.stringify({
            action: action.action, mode: meta.record.mode, name: meta.record.name, source: meta.record.sourcePath,
            snapshotId: action.action === 'restore' ? action.id : undefined,
            digest: meta.digest, createdAt: config.Created
          }), { flag: 'wx' })
        }
        // A save, plugin, or source manifest could have changed while a
        // large game was copying. Do not publish a mixed-generation copy.
        if ((await inspect(action, id, true)).revision !== revision) throw new Error('复制期间来源已变化，请重新预览。')
        await fs.mkdir(path.dirname(targetPath), { recursive: true })
        await checkedDirectory(path.dirname(targetPath))
        await checkedDirectory(stage)
        if (identity(await fs.lstat(stage, { bigint: true })) !== owner) throw new Error('快照暂存目录已替换。')
        if (await inspectPath(targetPath)) throw new Error('目标已被占用。')
        // Keep a second, flushed pin outside the archive. A crash between the
        // archive rename and index creation must never require trusting an
        // unanchored snapshot.json or silently adopting an arbitrary folder.
        const pin = JSON.stringify({ manager, hash: sha(record) })
        if (capture) await createIndexFile(proof(id), pin)
        if (!capture && meta.heap) await installSnapshotHeap(base, config, meta.heap)
        await fs.rename(stage, targetPath)
        published = true
        if (capture) {
          try {
            await createIndexFile(anchor(id), pin)
          } catch {
            throw new Error('归档已保留，但未能写入快照索引。' + targetPath)
          }
          return { message: '已保存独立环境快照。', path: targetPath, snapshotId: id }
        }
        const world = await copiedWorld(base, {
          id: targetPath, name: label, managerRoot: manager, freezeRoot: targetPath, version: meta.record.version,
          gamePath: config.GamePath, cachePath: config.CachePath, buildId: meta.record.buildId, isActive: false,
          isHealthy: true, storageMode: 'FullCopy', origin: 'Managed'
        })
        return { message: '已创建独立世界副本，原世界保持不变。', path: targetPath, world }
      } finally {
        if (!published && same(path.dirname(stage), manager) && path.basename(stage) === '.world-staging-' + id &&
            await checkedDirectory(stage, true) && identity(await fs.lstat(stage, { bigint: true })) === owner) {
          await fs.rm(stage, { recursive: true, force: true })
        }
      }
    }
  }
}
