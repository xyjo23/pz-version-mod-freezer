import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { PersonalBackupApi, PersonalBackupCheck, PersonalBackupPlan, PersonalBackupRequest, PersonalBackupResult } from '../shared/personal-backup'
import { checkBackupPayload, checkLauncherContent } from './backup-health'
import { copyExclusive, removeOwned } from './backup-output'
import type { FreezeConfig, FreezeVersionSummary } from '../shared/types'
import { directory, fileInfo, identity, optional, same, stamp } from './dedup-files'
import { assertSegment, baselineRoots, checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { frozenLaunchArguments } from './launch-arguments'
import { checkMeta, privateGameFile, readBlocks, readIndex, writeBlocks, type BackupIndex, type BackupMeta } from './personal-backup-format'
import { meter, portablePath, sourceBytes, unpack, type Progress } from './personal-backup-files'
import { installSnapshotHeap } from './runtime-settings'
import { listSaves } from './save-center'
import { copiedWorld, worldModIds } from './world-library'
import type { createWorldSnapshots } from './world-snapshots'
import { zombieCatalog } from './zombiebuddy-catalog'

type Source = Awaited<ReturnType<ReturnType<typeof createWorldSnapshots>['exportSource']>>
type Options = {
  base: string
  snapshots: Pick<ReturnType<typeof createWorldSnapshots>, 'exportSource'>
  managerRoot(): Promise<string>
  versions(): Promise<FreezeVersionSummary[]>
  check(): Promise<void>
  pick(action: 'export' | 'import' | 'verify'): Promise<string | null>
}
type Ticket = {
  request: PersonalBackupRequest; id: string; file: string; manager: string; revision: string; expires: number; audited?: boolean
}
const drift = () => new Error('文件、版本库或备份来源已变化，请重新预览。')
const exists = () => new Error('目标已存在，不能覆盖。请使用新文件名或重新预览。')
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}
async function free(folder: string, bytes: number) {
  const volume = await fs.statfs(folder)
  const available = volume.bavail * volume.bsize
  if (available < bytes) throw new Error('可用空间不足。请按未压缩大小和目录开销预留空间。')
  return available
}

async function parentId(file: string) {
  const dir = path.dirname(file)
  if (dir !== path.parse(dir).root) await directory(dir)
  else if (!(await inspectPath(dir))?.isDirectory() || !same(await fs.realpath(dir), dir)) throw drift()
  return identity(await fs.lstat(dir, { bigint: true }))
}

async function checkLauncher(game: string) {
  const file = path.join(game, 'ProjectZomboid64.json')
  const info = await inspectPath(file)
  if (!info) return
  if (!info.isFile() || info.size > 1048576n) throw new Error('游戏启动配置异常。')
  checkLauncherContent(await readRegularFile(file))
}

function checkFile(file: string, allowPartial: boolean) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || /^\\\\/.test(file)) {
    throw new Error('请选择本地 .pzbackup 文件。')
  }
  assertSegment(path.basename(file))
  const partial = /^\.pzb-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.partial$/i.test(path.basename(file))
  if (!/\.pzbackup$/i.test(file) && !(allowPartial && partial)) throw new Error('请选择本地 .pzbackup 文件或启动器导出中断留下的 .pzb-编号.partial。')
  return partial
}

function exportData(source: Source) {
  const { layout, meta: { record, environment, heap } } = source
  const meta: BackupMeta = {
    mode: record.mode, name: record.name, version: record.version, buildId: record.buildId,
    revision: environment.Revision || null, heap, createdAt: record.createdAt, modIds: record.modIds,
    launch: environment.LaunchArguments ?? []
  }
  checkMeta(meta)
  // The component ledger contains machine-specific identities and activation decisions.
  const items = layout.items.filter(i => {
    const name = portablePath(i.relative)
    return !privateGameFile.test(name) && (!name.startsWith('components/agents/') || /^components\/agents\/[^/]+\.jar$/i.test(name))
  })
  const dirs = layout.dirs.map(portablePath).filter(n => !n.startsWith('components/agents/'))
  dirs.push('manifests')
  for (const name of ['ProjectZomboid64.exe', 'projectzomboid.jar']) {
    if (!items.some(i => i.relative === path.join('game', name) && i.bytes > 0)) throw new Error('缺少游戏核心文件。' + name)
  }
  const bytes = items.reduce((n, i) => n + i.bytes, 0) + source.baselines.reduce((n, b) => n + (b?.length ?? 0), 0)
  return { meta, items, dirs, bytes }
}

function components(rows: { name: string; hash: string }[]) {
  const result: string[] = []
  const dll = rows.find(r => r.name.toLowerCase() === 'components/native/zbnative.dll')
  const jar = rows.find(r => r.name.toLowerCase() === 'components/native/zombiebuddy.jar')
  if (dll || jar) {
    const release = zombieCatalog.find(r => r.dll === dll?.hash && r.jar === jar?.hash)
    result.push(release ? 'ZombieBuddy ' + release.version + '（隔离保存）' : '原生组件（版本未确认，隔离保存）')
  }
  const agents = rows.filter(r => r.name.startsWith('components/agents/'))
  if (agents.length) result.push(agents.length + ' 个 Java 扩展（隔离保存）')
  return result
}
function summary(meta: BackupMeta) {
  return { mode: meta.mode, name: meta.name, version: meta.version, buildId: meta.buildId,
    modIds: meta.modIds, createdAt: meta.createdAt, heap: meta.heap ? meta.heap.initialMb + '–' + meta.heap.maximumMb + ' MiB' : null }
}

async function inspectPackage(file: string) {
  const info = await fileInfo(file)
  // A crash between link-based publication and cleanup can leave both names
  // alive. Two links alone never prove ownership of the other path.
  if (info.links === 2) throw new Error('备份文件有两个硬链接，不能直接读取。导出中断可能同时留下 .pzbackup 和 .partial。请保留原件，将自己确认可信的一份复制为新文件（不要创建硬链接），用 .pzbackup 扩展名重新做完整检查。')
  if (info.links !== 1) throw new Error('不能从硬链接读取备份包。')
  const handle = await fs.open(file, 'r')
  try {
    const read = await readIndex(handle)
    if (identity(await handle.stat({ bigint: true })) !== info.id || stamp(info) !== stamp(await fileInfo(file))) throw drift()
    return { ...read, info }
  } finally { await handle.close() }
}
async function verifyPackage(file: string, digest: string, progress?: Progress) {
  const read = await inspectPackage(file)
  if (read.digest !== digest) throw drift()
  const h = await fs.open(file, 'r')
  try {
    const check = meter(progress, '复核备份包数据', read.index.blocks.reduce((n, b) => n + Math.abs(b), 0))
    for await (const block of readBlocks(h, read.index, true)) check(block.length)
  } finally { await h.close() }
  if (stamp(read.info) !== stamp(await fileInfo(file))) throw drift()
  return read.size
}

async function publishFile(temp: string, file: string, written: Awaited<ReturnType<typeof fileInfo>>, digest: string, progress?: Progress) {
  if (await inspectPath(file)) throw exists()
  try {
    // Publish without replacing even a file created after the last stat.
    await fs.link(temp, file)
  } catch (error) {
    if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    // Removable drives such as exFAT can lack hard links.
    await free(path.dirname(file), written.bytes)
    return await copyExclusive(temp, written, file, async () => {
      await verifyPackage(file, digest, progress)
      return fileInfo(file)
    })
  }
  try {
    if (stamp(await fileInfo(file)) !== stamp({ ...written, links: 2 })) throw drift()
  } catch (error) {
    await removeOwned(file, written.id)
    throw error
  }
}

export function createPersonalBackup(options: Options): Pick<PersonalBackupApi, 'preview'> & {
  action(token: string): 'export' | 'import' | undefined
  verify(progress?: Progress): Promise<PersonalBackupCheck | null>
  apply(token: string, confirmed: boolean, progress?: Progress): Promise<PersonalBackupResult>
} {
  const tickets = new Map<string, Ticket>()
  const { snapshots, check, base } = options

  async function inspect(request: PersonalBackupRequest, file: string, id: string, written = false, audited = false) {
    await check()
    checkFile(file, request.action === 'import' && audited)
    const manager = await options.managerRoot()
    await directory(manager)
    const roots = [base]
    const managers = new Set([manager])
    for (const version of await options.versions()) {
      if (version.managerRoot) managers.add(version.managerRoot)
      for (const root of [version.freezeRoot, version.gamePath, version.cachePath]) if (root && path.isAbsolute(root)) roots.push(root)
    }
    for (const home of managers) for (const sub of ['frozen', 'world-snapshots', '.dedup']) roots.push(path.join(home, sub))
    if (roots.some(r => inside(r, manager))) throw new Error('版本库不能嵌套在版本、快照或启动器数据目录内。')
    if (roots.some(r => inside(r, file))) throw new Error('请将个人备份包放在版本、快照和启动器数据目录以外。')
    const pin = [manager, identity(await fs.lstat(manager, { bigint: true })), file, await parentId(file)]
    const warnings = ['仅供个人迁移。文件未加密，游戏、MOD 和设置中可能包含可执行代码及私人数据，请勿公开分享。']
    if (request.action === 'export') {
      if (await inspectPath(file)) throw exists()
      const source = await snapshots.exportSource(request.ref)
      if (!same(manager, source.manager)) throw drift()
      const { meta, items, bytes, dirs } = exportData(source)
      await checkLauncher(path.dirname(items.find(i => i.relative === path.join('game', 'projectzomboid.jar'))!.source))
      const binaries = await Promise.all(items.filter(i => portablePath(i.relative).startsWith('components/')).map(async item => ({
        name: portablePath(item.relative), hash: item.bytes <= 64 * 1024 * 1024 &&
          item.relative.startsWith('components' + path.sep + 'native') ? sha(await readRegularFile(item.source)) : ''
      })))
      const plan: PersonalBackupPlan = {
        ...summary(meta), action: 'export', token: '', sourcePath: source.meta.record.sourcePath, targetPath: file,
        available: await free(path.dirname(file), written ? 0 : bytes + items.length * 512 + 1048576),
        bytes, packageBytes: null, files: items.length + 2, components: components(binaries), warnings: [...warnings, ...source.warnings]
      }
      return { action: 'export' as const, manager, plan, revision: stamp([...pin, source.revision]), meta, items, dirs, source }
    }
    const target = path.join(manager, 'frozen', 'personal-' + id)
    if (!/^[\x20-\x7E]+$/.test(target)) throw new Error('游戏缓存路径必须使用纯英文目录，请先选择 ASCII 版本管理目录。')
    await directory(path.dirname(target), true)
    if (await inspectPath(target)) throw exists()
    const { digest, info, index, size } = await inspectPackage(file)
    warnings.push(audited ? '已核对全部文件摘要。导入时将再次校验，仍需确认备份来自可信来源。' :
      '目录摘要已核对。确认后将校验全部数据。摘要无法验证来源，请只导入自己保存的可信文件。')
    const plan: PersonalBackupPlan = {
      ...summary(index.meta), action: 'import', token: '', sourcePath: file, targetPath: target,
      available: await free(manager, index.bytes + (index.dirs.length + index.files.length) * 4096 + 1048576),
      bytes: index.bytes, packageBytes: size, files: index.files.length,
      components: components(index.files.filter(([n]) => n.startsWith('components/')).map(([name, , hash]) => ({ name, hash }))), warnings
    }
    return { action: 'import' as const, manager, plan, revision: stamp([...pin, digest, info]), info, index, digest }
  }

  async function apply(ticket: Ticket, progress?: Progress): Promise<PersonalBackupResult> {
    const { id, request, file, manager, revision } = ticket
    const data = await inspect(request, file, id, false, ticket.audited)
    if (revision !== data.revision) throw drift()
    const target = data.plan.targetPath
    if (data.action === 'export') {
      const temp = path.join(path.dirname(file), '.pzb-' + id + '.partial')
      const h = await fs.open(temp, 'wx+')
      const owner = identity(await h.stat({ bigint: true }))
      try {
        const index: BackupIndex = { meta: data.meta, dirs: data.dirs, files: [], bytes: 0, blocks: [], payloadHash: '' }
        let digest: string
        try {
          digest = await writeBlocks(h, sourceBytes(index, data.items, data.source.baselines, progress), index)
          const jar = data.source.meta.environment.GameJarSHA256
          if (jar && index.files.find(([n]) => n === 'game/projectzomboid.jar')?.[2] !== jar.toUpperCase()) {
            throw new Error('游戏核心 JAR 与版本登记不一致，已阻止导出。')
          }
        } finally { await h.close() }
        const written = await fileInfo(temp)
        if (written.id !== owner) throw drift()
        const packageBytes = await verifyPackage(temp, digest, progress)
        if ((await inspect(request, file, id, true)).revision !== revision) throw drift()
        await check()
        if (stamp(written) !== stamp(await fileInfo(temp))) throw drift()
        await publishFile(temp, file, written, digest, progress)
        return { path: file, packageBytes, message: '已导出并复核个人备份包。' }
      } finally {
        await removeOwned(temp, owner)
      }
    }
    const stage = path.join(manager, '.personal-staging-' + id)
    await fs.mkdir(stage)
    const owner = identity(await fs.lstat(stage, { bigint: true }))
    let published = false
    let rollbackHeap: (() => Promise<void>) | undefined
    try {
      const h = await fs.open(file, 'r')
      try {
        if (identity(await h.stat({ bigint: true })) !== data.info.id) throw drift()
        await unpack(h, data.index, stage, progress)
        if ((await readIndex(h)).digest !== data.digest) throw drift()
      } finally { await h.close() }
      await directory(stage)
      if (identity(await fs.lstat(stage, { bigint: true })) !== owner) throw drift()
      const { meta } = data.index
      await checkLauncher(path.join(stage, 'game'))
      const cache = path.join(stage, 'cache')
      const saves = await listSaves(path.join(cache, 'Saves'), [])
      const manifest = await optional(path.join(cache, 'Saves', meta.mode, meta.name, 'mods.txt'))
      if (saves.length !== 1 || saves[0].mode !== meta.mode || saves[0].name !== meta.name ||
          stamp(worldModIds(manifest)) !== stamp(meta.modIds)) throw new Error('存档身份或 MOD 清单与备份记录不符。')
      for (const kind of ['game', 'mods']) baselineRoots(await readRegularFile(path.join(stage, 'manifests', kind + '.sha256.csv')))
      const jar = data.index.files.find(([n]) => n === 'game/projectzomboid.jar')![2]
      const settings: FreezeConfig = {
        ManagerRoot: manager, FreezeRoot: target, StorageMode: 'FullCopy',
        GamePath: path.join(target, 'game'), CachePath: path.join(target, 'cache'),
        ReportPath: path.join(target, 'reports'), BackupPath: path.join(target, 'backups'), ManifestPath: path.join(target, 'manifests'),
        Version: meta.version, BuildID: meta.buildId, Revision: meta.revision ?? undefined, GameJarSHA256: jar,
        DisplayName: meta.name.slice(0, 60) + ' · 个人恢复 ' + id.slice(0, 6), Created: new Date().toISOString(),
        LatestSaveActiveModCount: meta.modIds.length, LaunchArguments: frozenLaunchArguments(meta.launch, path.join(target, 'cache'))
      }
      for (const name of ['metadata', 'reports', 'backups']) await fs.mkdir(path.join(stage, name))
      await fs.writeFile(path.join(stage, 'metadata', 'freeze.json'), JSON.stringify(settings, null, 2), { flag: 'wx' })
      await fs.writeFile(path.join(stage, 'metadata', 'world-copy.json'), JSON.stringify({
        action: 'restore', mode: meta.mode, name: meta.name, packageDigest: data.digest,
        components: data.plan.components, createdAt: settings.Created
      }), { flag: 'wx' })
      await check()
      if (!same(manager, await options.managerRoot()) || stamp(await fileInfo(file)) !== stamp(data.info) ||
          identity(await fs.lstat(stage, { bigint: true })) !== owner) throw drift()
      await directory(stage)
      await directory(path.dirname(target), true)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await directory(path.dirname(target))
      if (await inspectPath(target)) throw exists()
      if (meta.heap) rollbackHeap = await installSnapshotHeap(base, settings, meta.heap)
      await fs.rename(stage, target)
      published = true
      const world = await copiedWorld(base, { id: target, freezeRoot: target, name: settings.DisplayName!,
        managerRoot: manager, gamePath: settings.GamePath, cachePath: settings.CachePath, version: meta.version,
        buildId: meta.buildId, storageMode: 'FullCopy', isHealthy: true, origin: 'Managed', isActive: false })
      return { message: '已校验并恢复到新版本，原世界未变。', packageBytes: data.info.bytes, path: target, world }
    } catch (error) {
      if (published && identity(await fs.lstat(target, { bigint: true })) === owner && !(await inspectPath(stage))) {
        await fs.rename(target, stage)
        published = false
      }
      if (!published) await rollbackHeap?.()
      throw error
    } finally {
      if (!published && await checkedDirectory(stage, true) && identity(await fs.lstat(stage, { bigint: true })) === owner) {
        await fs.rm(stage, { recursive: true, force: true })
      }
    }
  }
  return {
    async verify(progress) {
      await check()
      tickets.clear()
      const file = await options.pick('verify')
      if (file === null) return null
      const partial = checkFile(file, true)
      const parent = await parentId(file)
      const { info, index, digest } = await inspectPackage(file)
      const h = await fs.open(file, 'r')
      let warnings: string[]
      try {
        if (identity(await h.stat({ bigint: true })) !== info.id) throw drift()
        warnings = await checkBackupPayload(h, index, progress)
        if ((await readIndex(h)).digest !== digest) throw drift()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code?.startsWith('Z_')) throw new Error('备份包压缩数据已损坏，请换用其他副本。')
        throw error
      } finally { await h.close() }
      if (stamp(info) !== stamp(await fileInfo(file)) || parent !== await parentId(file)) throw drift()
      if (partial) warnings.unshift('中断导出的文件内容完整。可将其直接恢复到独立版本。原临时文件将保留，请另行导出正式备份。')
      const result = { path: file, name: index.meta.name, version: index.meta.version, files: index.files.length, bytes: index.bytes, warnings }
      const request = { action: 'import' as const }
      const id = randomUUID()
      let data: Awaited<ReturnType<typeof inspect>>
      try { data = await inspect(request, file, id, false, true) }
      catch (error) {
        return { ...result, blocked: error instanceof Error ? error.message : String(error) }
      }
      if (data.action !== 'import' || data.digest !== digest || stamp(data.info) !== stamp(info)) throw drift()
      const token = randomUUID()
      tickets.set(token, { request, id, file, manager: data.manager, revision: data.revision, audited: true, expires: Date.now() + 30 * 60_000 })
      return { ...result, plan: { ...data.plan, token, warnings: [...warnings, ...data.plan.warnings] } }
    },
    async preview(input) {
      if (!input || !['import', 'export'].includes(input.action)) throw new Error('未知的备份操作。')
      const request = structuredClone(input)
      const file = await options.pick(request.action)
      if (file === null) return null
      const id = randomUUID()
      const { plan, manager, revision } = await inspect(request, file, id)
      const token = randomUUID()
      tickets.clear()
      tickets.set(token, { request, id, manager, file, revision, expires: Date.now() + 30 * 60_000 })
      return { ...plan, token }
    },
    action: token => tickets.get(token)?.request.action,
    async apply(token, confirmed, progress) {
      const ticket = tickets.get(token)
      tickets.delete(token)
      if (!ticket || ticket.expires < Date.now()) throw new Error('备份预览已失效，请重新选择文件。')
      if (confirmed !== true) throw new Error('请确认备份内容和可信来源。')
      return apply(ticket, progress)
    }
  }
}
