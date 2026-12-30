import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs, type Stats } from 'node:fs'
import path from 'node:path'
import type { InterruptedSaveSwitch, RestoreMode, SaveBackup, SaveCenter, SaveChange, SaveContext, SaveEntry, SaveRestorePreview } from '../shared/save-center'
import { isPathWithin } from './safe-write'
import { identity, stamp, validIdentity } from './dedup-files'
import { writeSaveZip } from './save-zip'
import { inspectWorldZip, planZip, zipSource, type ExportChoice } from './save-import'
import { isDictionaryDump } from './save-dictionary'
import { expireAutomatic } from './save-auto'
import type { SaveZipImportPreview } from '../shared/save-import'
import type { Progress } from './personal-backup-files'

// IPC supplies the current trusted context. The renderer can select only an opaque ID.
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const key = (...values: unknown[]): string => hash(JSON.stringify(values))
const same = (a: string, b: string): boolean => path.relative(path.resolve(a), path.resolve(b)) === ''
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const active = new Set<string>()

const exclusively = async (ctx: SaveContext, work: () => Promise<SaveChange>): Promise<SaveChange> => {
  const id = path.resolve(ctx.managerRoot).toLowerCase()
  if (active.has(id)) throw new Error('存档任务正在进行，请等待完成后重试。')
  active.add(id)
  try { return await work() } finally { active.delete(id) }
}

const component = (name: string): string => {
  if (!name || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
    throw new Error(`不安全的文件名：${name}`)
  }
  return name
}

// Leave room for the suffix and subsequent collision numbers. Never split a
// surrogate pair, combining character sequence or emoji joined with ZWJ.
export function worldPrefix(value: string, limit = 180) {
  let name = ''
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)) {
    const next = name + segment
    if (next.length > limit || (process.platform !== 'win32' && Buffer.byteLength(next) > limit)) break
    name = next
  }
  return name || 'World'
}

async function newWorldPath(parent: string, name: string, suffix: '_restored' | '_imported') {
  const base = worldPrefix(name) + suffix
  let target = path.join(parent, base)
  for (let i = 2; await stat(target); i++) target = path.join(parent, base + '_' + i)
  return target
}

const stat = async (file: string): Promise<Stats | null> => {
  try {
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
      throw new Error(`不支持链接或特殊文件：${file}`)
    }
    return info
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

// Walk each existing component before creating a missing one. Neither realpath
// fallback for missing descendants nor mkdir({ recursive: true }) is safe here.
const directory = async (target: string, create = false): Promise<boolean> => {
  if (!path.isAbsolute(target)) throw new Error('目录必须是绝对路径。')
  const resolved = path.resolve(target)
  let cursor = path.parse(resolved).root
  for (const part of resolved.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, component(part))
    let info = await stat(cursor)
    if (!info && create) {
      await fs.mkdir(cursor)
      info = await stat(cursor)
    }
    if (!info) return false
    if (!info.isDirectory()) throw new Error(`需要目录：${cursor}`)
  }
  if (!same(await fs.realpath(resolved), resolved)) throw new Error(`目录实际位置异常：${target}`)
  return true
}

const requireDir = async (target: string): Promise<void> => {
  if (!await directory(target)) throw new Error(`目录不存在：${target}`)
}

async function directoryId(folder: string) {
  await requireDir(folder)
  const info = await fs.lstat(folder, { bigint: true })
  if (!info.isDirectory() || !info.ino) throw new Error('目录身份不明，请重新检查。')
  return identity(info)
}

const roots = async (ctx: SaveContext) => {
  await requireDir(ctx.managerRoot)
  await requireDir(ctx.cachePath)
  const backupRoot = path.join(ctx.managerRoot, 'save-backups')
  const savesRoot = path.join(ctx.cachePath, 'Saves')
  if (same(ctx.cachePath, ctx.managerRoot) || isPathWithin(ctx.cachePath, ctx.managerRoot) ||
      same(backupRoot, ctx.cachePath) || isPathWithin(backupRoot, ctx.cachePath)) throw new Error('存档与备份目录不能重叠。')
  const versionRoot = path.dirname(ctx.cachePath)
  const managed = ctx.source === 'Frozen' && ctx.managed && same(path.dirname(versionRoot), path.join(ctx.managerRoot, 'frozen')) &&
    same(ctx.cachePath, path.join(versionRoot, 'cache'))
  return { backupRoot, savesRoot, managed, versionRoot }
}

type Save = SaveEntry & { folder: string }
type Backup = SaveBackup & { folder: string; digest?: string; autoOwner?: string; skipRotation?: boolean }
type FileRecord = { name: string; bytes: number; sha256: string }
export type Inventory = { files: FileRecord[]; directories: string[]; bytes: number; digest: string }

export const listSaves = async (root: string, warnings: string[]): Promise<Save[]> => {
  const result: Save[] = []
  if (!await directory(root)) return result
  for (const mode of await fs.readdir(root, { withFileTypes: true })) {
    if (mode.isSymbolicLink()) warnings.push(`已跳过链接：${mode.name}`)
    if (!mode.isDirectory()) continue
    const modePath = path.join(root, component(mode.name))
    await requireDir(modePath)
    for (const child of await fs.readdir(modePath, { withFileTypes: true })) {
      if (child.isSymbolicLink()) warnings.push(`已跳过链接：${child.name}`)
      if (!child.isDirectory()) continue
      const folder = path.join(modePath, component(child.name))
      const info = await stat(folder)
      if (!info?.isDirectory()) throw new Error(`存档目录在读取时变化：${folder}`)
      result.push({ folder, name: child.name, mode: mode.name, id: key(folder, info.dev, info.ino), modifiedAt: info.mtime.toISOString() })
    }
  }
  return result.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

// The total is unknown until traversal finishes. Show real counts and elapsed
// time, with no fabricated byte rate or ETA during file-oriented phases.
function fileCounter(progress: Progress | undefined, phase: string, total?: number) {
  const start = Date.now()
  let last = -Infinity
  return (files: number, final = false) => {
    if (!progress) return
    const now = Date.now()
    if (!final && now - last < 350) return
    last = now
    progress({
      phase: phase + ' · ' + files + (total === undefined ? '' : ' / ' + total) + ' 个文件 · ' + Math.floor((now - start) / 1000) + ' 秒',
      completedBytes: 0, totalBytes: null, bytesPerSecond: null, etaSeconds: null, canControl: false
    })
  }
}

const collect = async (root: string, progress?: Progress, phase = '扫描存档') => {
  const files: string[] = []
  const directories: string[] = []
  const count = fileCounter(progress, phase)
  count(0)
  const walk = async (relative: string): Promise<void> => {
    const folder = path.join(root, relative)
    if (!(await stat(folder))?.isDirectory() || !same(folder, await fs.realpath(folder))) throw new Error(`目录异常：${folder}`)
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const name = path.join(relative, component(entry.name))
      if (entry.isDirectory()) {
        directories.push(name)
        await walk(name)
      } else if (entry.isFile()) count(files.push(name))
      else throw new Error(`存档中存在链接或特殊文件：${name}`)
    }
  }
  await requireDir(root)
  await walk('')
  count(files.length, true)
  if (!files.length) throw new Error('空存档不能备份或恢复。')
  return { files: files.sort(), directories: directories.sort() }
}

const parallel = async <T, R>(values: T[], work: (value: T) => Promise<R>): Promise<R[]> => {
  // Bound open handles even for worlds containing hundreds of thousands of chunks.
  const results = new Array<R>(values.length)
  let next = 0
  let failure: unknown
  await Promise.all(Array.from({ length: Math.min(12, values.length) }, async () => {
    while (next < values.length && !failure) {
      const index = next++
      try { results[index] = await work(values[index]) } catch (error) { failure = error }
    }
  }))
  if (failure) throw failure
  return results
}

export const inventory = async (root: string, progress?: Progress, phase = '扫描存档'): Promise<Inventory> => {
  const listing = await collect(root, progress, phase)
  const count = fileCounter(progress, phase + ' · 计算摘要', listing.files.length)
  let complete = 0
  count(0)
  const files = await parallel(listing.files, async (name) => {
    const file = path.join(root, name)
    const before = await stat(file)
    if (!before?.isFile()) throw new Error(`文件已变化：${name}`)
    const digest = createHash('sha256')
    const handle = await fs.open(file, 'r')
    try {
      const opened = await handle.stat()
      if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`文件已替换：${name}`)
      if (before.size <= 1024 * 1024) digest.update(await handle.readFile())
      else for await (const data of handle.createReadStream({ autoClose: false })) digest.update(data)
      const after = await handle.stat()
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.nlink !== 1) throw new Error(`文件正在写入：${name}`)
      count(++complete)
      return { name, bytes: before.size, sha256: digest.digest('hex') }
    } finally { await handle.close() }
  })
  count(complete, true)
  const directories = listing.directories
  return { files, directories, bytes: files.reduce((n, f) => n + f.bytes, 0), digest: hash(JSON.stringify({ directories, files })) }
}

const copyChecked = async (source: string, target: string, expected: Inventory, progress?: Progress): Promise<void> => {
  await requireDir(source)
  await requireDir(path.dirname(target))
  const { bsize, bavail } = await fs.statfs(path.dirname(target))
  const block = Math.max(bsize, 1)
  const required = expected.files.reduce((n, file) => n + Math.ceil(file.bytes / block) * block, 0)
  if (required + 16 * 1024 * 1024 > bavail * block) throw new Error('存档快照所需可用空间不足，请释放磁盘空间后重试。')
  const count = fileCounter(progress, '复制存档', expected.files.length)
  let complete = 0
  count(0)
  await fs.mkdir(target)
  for (const name of expected.directories) await fs.mkdir(path.join(target, name))
  await parallel(expected.files, async ({ name }) => {
    const file = path.join(source, name)
    if (!(await stat(file))?.isFile()) throw new Error(`文件已变化：${name}`)
    await fs.copyFile(file, path.join(target, name), constants.COPYFILE_EXCL)
    count(++complete)
  })
  count(complete, true)
  await ensureFresh(source, expected, progress)
  if ((await inventory(target, progress, '核验备份副本')).digest !== expected.digest) throw new Error('复制后校验未通过，未提交。')
}

const ensureFresh = async (root: string, expected: Inventory, progress?: Progress): Promise<void> => {
  if ((await inventory(root, progress, '复查原始内容')).digest !== expected.digest) throw new Error('存档或备份内容已变化，请重新预览。')
}

type Metadata = {
  schemaVersion: number
  createdAt: string
  sourceCache: string
  sourceLabel: string
  managed?: boolean
  saveId?: string
  sourceSaveId?: string
  kind?: 'manual' | 'safety' | 'auto'
  sourceIdentity?: string
  dirIdentity?: string
  undoTarget?: string
  switchStage?: string
  version?: string
  buildId?: string
  digest?: string
  files?: number
  bytes?: number
}

const getBackups = async (ctx: SaveContext, saves: Save[], warnings: string[], interrupted?: InterruptedSaveSwitch[]): Promise<Backup[]> => {
  const { backupRoot, managed, versionRoot } = await roots(ctx)
  const result: Backup[] = []
  const children = await directory(backupRoot) ? await fs.readdir(backupRoot, { withFileTypes: true }) : []
  // Correlate an uncommitted incoming directory with its exact safety receipt.
  // Entries are discovered locally, never derived from a path in backup.json.
  const staged = new Map<string, string>()
  if (interrupted && managed) for (const entry of children) {
    if (!entry.isDirectory() || !/^\.pz-save-[a-f0-9-]{36}$/.test(entry.name)) continue
    try { staged.set(await directoryId(path.join(backupRoot, entry.name)), entry.name) }
    catch { warnings.push('暂存目录无法核对，已保留现场：' + entry.name) }
  }
  for (const entry of children) {
    if (entry.isSymbolicLink()) warnings.push(`已跳过备份链接：${entry.name}`)
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.')) {
      if (entry.name.startsWith('.pz-save-')) warnings.push(`发现未提交的存档操作，已保留现场：${entry.name}`)
      continue
    }
    try {
      const root = path.join(backupRoot, component(entry.name))
      await requireDir(root)
      const meta = path.join(root, 'backup.json')
      const info = await stat(meta)
      if (!info?.isFile() || info.size > 65536) throw new Error('元数据缺失或过大')
      const raw = await fs.readFile(meta, 'utf8')
      const data: Metadata = JSON.parse(raw.replace(/^\uFEFF/, ''))
      if (!data || typeof data.sourceCache !== 'string' || typeof data.sourceLabel !== 'string' ||
          typeof data.createdAt !== 'string' || !Number.isFinite(Date.parse(data.createdAt))) throw new Error('元数据不完整')
      const manual = entry.name.startsWith('pzsave-')
      if (manual) {
        if (data.schemaVersion !== 2 || !entry.name.endsWith('-' + hash(raw)) || !data.digest || !/^[a-f0-9]{64}$/.test(data.digest) ||
            !['manual', 'safety', 'auto'].includes(data.kind ?? '') || typeof data.version !== 'string' || typeof data.buildId !== 'string' ||
            !Number.isSafeInteger(data.files) || !Number.isSafeInteger(data.bytes)) throw new Error('快照元数据校验失败')
      } else if (data.schemaVersion !== 1) throw new Error('未知备份格式')
      // Discover actual Save directories; never use a path from backup.json to locate files.
      const entries = await listSaves(path.join(root, 'Saves'), warnings)
      if (manual && (entries.length !== 1 || key(entries[0].mode, entries[0].name) !== data.saveId)) {
        throw new Error('存档名称或目录结构发生变化')
      }
      for (const { folder, name, mode } of entries) {
        const exact = manual && data.version === ctx.version && data.buildId === ctx.buildId
        const original = exact && data.managed === true && path.isAbsolute(data.sourceCache) && same(ctx.cachePath, data.sourceCache)
        const present = saves.find((s) => s.mode === mode && s.name === name)
        const sourceSaveId = manual && typeof data.sourceSaveId === 'string' && /^[a-f0-9]{64}$/.test(data.sourceSaveId)
          ? data.sourceSaveId : undefined
        // A path may have been reused for a different world. A safety receipt
        // instead names the exact incoming directory installed by its switch.
        const current = present && original ? await directoryId(present.folder) : undefined
        const matches = !!current && !!sourceSaveId && (data.kind === 'safety'
          ? data.undoTarget === current
          : sourceSaveId === present?.id && data.sourceIdentity === current)
        const canReplace = managed && original && matches && !!ctx.buildId && ctx.buildId !== 'unknown' && !!ctx.version && ctx.version !== 'unknown'
        const autoOwner = data.kind === 'auto' && matches && data.sourceIdentity === current &&
          validIdentity(data.dirIdentity) && data.dirIdentity === await directoryId(root) ? data.dirIdentity : undefined
        const skipRotation = data.kind === 'auto' && original && !!present && !autoOwner &&
          (!sourceSaveId || sourceSaveId === present.id)
        const note = [data.sourceLabel]
        if (!manual) note.push('迁移快照没有原始哈希，只可恢复为副本，请核对版本与 MOD。')
        else if (!exact) note.push('与当前版本或 Build 不同，禁止覆盖，请核对兼容性。')
        else if (original && present && !matches) note.push('同名存档的目录身份已变化或缺少身份记录，仅可恢复为新副本。')
        else if (!canReplace) note.push('仅可恢复为新副本。')
        else if (data.kind === 'safety') note.push('可撤销上一次整档替换，请先核对替换后的存档进度。')
        if (skipRotation) note.push('自动备份目录或来源身份无法确认，已保留，不参与轮换。')
        if (!managed) note.push('请切换到本库受管冻结版后恢复。')
        // A copied automatic backup can still be previewed. Its directory
        // must not inherit a successful exit receipt just by reusing the path.
        const id = data.kind === 'auto' && !autoOwner ? key(folder, raw, 'unconfirmed') : key(folder, raw)
        if (interrupted && original && managed && data.kind === 'safety' && !matches && validIdentity(data.undoTarget) &&
            staged.has(data.undoTarget) && (!data.switchStage || staged.get(data.undoTarget) === data.switchStage) &&
            data.dirIdentity === await directoryId(root) && data.sourceIdentity === await directoryId(folder)) {
          interrupted.push({ backupId: id, mode, name, createdAt: data.createdAt })
          note.push('整档替换中断，预览时将核验恢复前的内容，只能恢复为新副本。')
        }
        result.push({
          id, sourceSaveId, name, mode, folder, autoOwner, skipRotation, kind: manual ? data.kind! : 'migration',
          createdAt: data.createdAt, bytes: manual ? data.bytes! : null, files: manual ? data.files! : null,
          digest: manual ? data.digest : undefined, canReplace, canCopy: managed, note: note.join(' · ')
        })
      }
    } catch (error) { warnings.push(`已忽略备份 ${entry.name}：${message(error)}`) }
  }
  if (ctx.source === 'Frozen') {
    const legacy = path.join(versionRoot, 'backups')
    if (await directory(legacy)) for (const name of await fs.readdir(legacy)) {
      if (!/\.zip$/i.test(name)) continue
      const folder = path.join(legacy, component(name))
      const info = await stat(folder)
      if (info?.isFile()) result.push({
        id: key(folder), name, mode: 'ZIP', kind: 'legacy', folder, files: null, bytes: info.size,
        createdAt: info.mtime.toISOString(), canCopy: false, canReplace: false, note: '旧版 ZIP 仅展示，请在独立目录中人工核验。'
      })
    }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function interruptedSaveSwitches(ctx: SaveContext): Promise<InterruptedSaveSwitch[]> {
  const { savesRoot, backupRoot, managed } = await roots(ctx)
  const interrupted: InterruptedSaveSwitch[] = []
  if (managed && await directory(backupRoot) && (await fs.readdir(backupRoot)).some(name => name.startsWith('.pz-save-'))) {
    await getBackups(ctx, await listSaves(savesRoot, []), [], interrupted)
  }
  return interrupted
}

export const listSaveCenter = async (ctx: SaveContext): Promise<SaveCenter> => {
  const { backupRoot, savesRoot } = await roots(ctx)
  const warnings: string[] = []
  const saves = await listSaves(savesRoot, warnings)
  const interrupted: InterruptedSaveSwitch[] = []
  const backups = await getBackups(ctx, saves, warnings, interrupted)
  return {
    saves: await Promise.all(saves.map(async ({ folder, ...row }) => {
      try {
        const name = (await fs.readdir(folder, { withFileTypes: true })).find(entry => entry.isFile() && entry.name.toLowerCase() === 'mods.txt')
        return name ? { ...row, contextPath: path.join(folder, name.name) } : row
      } catch (error) {
        warnings.push(`未能读取 ${row.mode}/${row.name} 的 MOD 清单目录：${message(error)}`)
        return row
      }
    })),
    backups: backups.map(({ folder, digest, autoOwner, skipRotation, ...row }) => row),
    backupRoot, warnings, interrupted
  }
}

const stageReceipt = async (ctx: SaveContext, save: Save, tree: Inventory, kind: 'manual' | 'safety' | 'auto',
  transaction?: { undoTarget: string; switchStage: string }) => {
  const { backupRoot, managed, versionRoot } = await roots(ctx)
  await directory(backupRoot, true)
  const uuid = randomUUID()
  const stage = path.join(backupRoot, '.pz-save-' + uuid)
  await fs.mkdir(stage)
  const metadata: Metadata = {
    schemaVersion: 2, kind, createdAt: new Date().toISOString(),
    sourceIdentity: await directoryId(save.folder), dirIdentity: await directoryId(stage), ...transaction,
    sourceCache: ctx.cachePath, managed,
    sourceLabel: `${ctx.source === 'Steam' ? 'Steam' : '冻结版 ' + path.basename(versionRoot)} · ${ctx.version} · Build ${ctx.buildId}`,
    version: ctx.version, buildId: ctx.buildId, saveId: key(save.mode, save.name), sourceSaveId: save.id,
    files: tree.files.length, bytes: tree.bytes, digest: tree.digest
  }
  const raw = JSON.stringify(metadata, null, 2)
  const finalRoot = path.join(backupRoot, `pzsave-${uuid}-${hash(raw)}`)
  await fs.writeFile(path.join(stage, 'files.json'), JSON.stringify({ directories: tree.directories, files: tree.files }), { flag: 'wx', flush: true })
  await fs.writeFile(path.join(stage, 'backup.json'), raw, { flag: 'wx', flush: true })
  await directory(path.join(stage, 'Saves', save.mode), true)
  return {
    stage, finalRoot, metadata,
    working: path.join(stage, 'Saves', save.mode, save.name),
    final: path.join(finalRoot, 'Saves', save.mode, save.name)
  }
}

const ensureAbsent = async (file: string): Promise<void> => {
  if (await stat(file)) throw new Error(`目标已存在，拒绝覆盖：${file}`)
}

const move = async (from: string, to: string): Promise<void> => {
  await requireDir(from)
  await requireDir(path.dirname(to))
  await ensureAbsent(to)
  await fs.rename(from, to)
}

export async function selectedSave(ctx: SaveContext, saveId: string) {
  const { savesRoot } = await roots(ctx)
  const save = (await listSaves(savesRoot, [])).find((item) => item.id === saveId)
  if (!save) throw new Error('当前版本中找不到选定存档，请刷新。')
  return save
}

export const exportSaveZip = (ctx: SaveContext, saveId: string, file: string, blocked: string[],
  check: () => Promise<void>, progress?: Progress, confirm?: ExportChoice): Promise<SaveChange> => exclusively(ctx, async () => {
  await check()
  const save = await selectedSave(ctx, saveId)
  const { backupRoot, versionRoot } = await roots(ctx)
  const protectedRoots = [ctx.cachePath, backupRoot, ...blocked,
    ...['frozen', 'world-snapshots', '.dedup'].map(name => path.join(ctx.managerRoot, name))]
  if (ctx.source === 'Frozen') protectedRoots.push(versionRoot)
  if (!path.isAbsolute(file) || path.resolve(file) !== file || /^\\\\/.test(file) || !/\.zip$/i.test(file)) {
    throw new Error('请选择本地磁盘上的新 ZIP 文件。')
  }
  component(path.basename(file))
  if (path.dirname(file).split(path.sep).some(part => part.toLowerCase() === 'steamapps') || protectedRoots.some(root => {
    const rel = path.relative(root, file)
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
  })) throw new Error('请将 ZIP 保存到游戏、存档、备份和启动器数据目录以外。')
  let parentId: string | undefined
  const destination = async () => {
    await requireDir(path.dirname(file))
    const current = identity(await fs.lstat(path.dirname(file), { bigint: true }))
    if (parentId && current !== parentId) throw new Error('ZIP 目标目录已替换，请重新选择。')
    parentId = current
    await ensureAbsent(file)
  }
  await destination()
  const tree = await inventory(save.folder, progress)
  const { compatible, detail } = await planZip(save, tree)
  const choice = detail && confirm ? await confirm(detail, compatible) : 'full'
  if (!choice) return { message: '已取消导出，未写入 ZIP。', canceled: true, path: '' }
  if (choice === 'portable' && !compatible) throw new Error(detail)
  if (detail && confirm) await check()
  const files = choice === 'portable' ? tree.files.filter(row => !isDictionaryDump(row.name)) : tree.files
  const archive = { ...tree, files, bytes: files.reduce((sum, item) => sum + item.bytes, 0) }
  const exceedsLimit = await writeSaveZip(save, archive, file, destination, async () => {
    await selectedSave(ctx, saveId)
    await ensureFresh(save.folder, tree, progress)
    await check()
  }, progress, choice === 'portable')
  const note = exceedsLimit ? '此包大小或压缩率超过导入上限，仅可作完整留存。' + detail : choice === 'portable' ? '按确认排除了字典辅助文件。' : detail ? '完整留存。' + detail : ''
  return { message: '已导出 ' + save.mode + ' / ' + save.name + '，已回读并核对 ' + files.length + ' 个文件的 SHA-256。' + note, path: file }
})

export const createSaveBackup = async (ctx: SaveContext, saveId: string, beforeCommit?: () => Promise<void>, progress?: Progress): Promise<SaveChange> => exclusively(ctx, async () => {
  const save = await selectedSave(ctx, saveId)
  const tree = await inventory(save.folder, progress)
  const receipt = await stageReceipt(ctx, save, tree, 'manual')
  await copyChecked(save.folder, receipt.working, tree, progress)
  await beforeCommit?.()
  await move(receipt.stage, receipt.finalRoot)
  return { message: `已备份 ${save.mode} / ${save.name}，${tree.files.length} 个文件已通过 SHA-256 校验。`, path: receipt.finalRoot }
})

const verifyBackup = async (backup: Backup): Promise<Inventory> => {
  if (backup.digest) {
    const manifest = path.resolve(backup.folder, '../../..', 'files.json')
    if (!(await stat(manifest))?.isFile()) throw new Error('快照缺少文件清单。')
    const digest = createHash('sha256')
    const file = await fs.open(manifest, 'r')
    try {
      for await (const data of file.createReadStream({ autoClose: false })) digest.update(data)
    } finally { await file.close() }
    if (digest.digest('hex') !== backup.digest) throw new Error('快照清单校验失败。')
  }
  const tree = await inventory(backup.folder)
  if (backup.digest && (backup.digest !== tree.digest || tree.bytes !== backup.bytes || tree.files.length !== backup.files)) {
    throw new Error('备份文件已改变，SHA-256 校验失败。')
  }
  return tree
}

export const supportsExitBackup = (mode: string) => ['Sandbox', 'Apocalypse', 'Survivor', 'Builder'].includes(mode)

class AutoVerificationError extends Error {
  constructor(cause?: unknown) { super('新自动备份未通过复核。请到存档中心核对并手动备份。', { cause }) }
}

export const createAutoBackup = (ctx: SaveContext, saveId: string, keep: number, check: () => Promise<void>): Promise<SaveChange> =>
  exclusively(ctx, async () => {
    if (!Number.isInteger(keep) || keep < 1 || keep > 30) throw new Error('自动备份保留份数应为 1 至 30 的整数。')
    await check()
    const { backupRoot, managed } = await roots(ctx)
    if (!managed) throw new Error('自动备份仅适用于本库的受管冻结版。')
    const save = await selectedSave(ctx, saveId)
    if (!supportsExitBackup(save.mode)) throw new Error('自动备份只适用于四种受支持的单人模式。')
    const owner = await directoryId(save.folder)
    const tree = await inventory(save.folder)
    const receipt = await stageReceipt(ctx, save, tree, 'auto')
    await copyChecked(save.folder, receipt.working, tree)
    await check()
    if (await directoryId(save.folder) !== owner || receipt.metadata.sourceIdentity !== owner ||
        await directoryId(receipt.stage) !== receipt.metadata.dirIdentity) throw new Error('世界目录已变化，取消自动备份。')
    await ensureFresh(save.folder, tree)
    await move(receipt.stage, receipt.finalRoot)

    // Only rotate after publishing and independently verifying the new copy.
    // A stale save ID, a new build or damage to a receipt disqualifies it.
    const records = await getBackups(ctx, [save], [])
    const skipped = records.filter(row => row.skipRotation).length
    const own = records.filter(row => row.kind === 'auto' && row.autoOwner &&
      row.sourceSaveId === saveId && row.name === save.name && row.mode === save.mode)
    const current = own.find(row => same(row.folder, receipt.final) && row.autoOwner === receipt.metadata.dirIdentity)
    if (!current) throw new AutoVerificationError()
    const verifyCurrent = async () => {
      try {
        if (await directoryId(receipt.finalRoot) !== current.autoOwner || (await verifyBackup(current)).digest !== tree.digest) {
          throw new Error('自动备份目录或内容已变化。')
        }
        const meta = path.join(receipt.finalRoot, 'backup.json')
        const info = await stat(meta)
        if (!info?.isFile() || info.size > 65536 || key(current.folder, await fs.readFile(meta, 'utf8')) !== current.id ||
            await directoryId(receipt.finalRoot) !== current.autoOwner) throw new Error('自动备份收据已变化。')
      } catch (cause) { throw new AutoVerificationError(cause) }
    }
    await verifyCurrent()
    let removed = 0
    let rotationIssue = ''
    try {
      for (const row of own.filter(row => row !== current).slice(keep - 1)) {
        const verified = await verifyBackup(row)
        await expireAutomatic(backupRoot, row, verified, async folder => {
          await verifyBackup({ ...row, folder })
          // While the old copy is detached we can still put it back. Recheck
          // the new one here, including changes that preserve file lengths.
          await verifyCurrent()
          if (await directoryId(save.folder) !== owner) throw new Error('自动备份保留条件已变化。')
        })
        removed++
      }
    } catch (error) {
      if (error instanceof AutoVerificationError) throw error
      // Failures in the old copy are warnings only if the new copy survives.
      await verifyCurrent()
      rotationIssue = '已暂停轮换，请核对备份。' + message(error)
    }
    return {
      path: receipt.finalRoot, verifiedId: current.id, retentionWarning: !!rotationIssue || skipped > 0, retentionSkipped: skipped, retentionPaused: !!rotationIssue,
      message: `已自动备份 ${save.mode} / ${save.name}，移除 ${removed} 份过期自动备份。` +
        (skipped ? '另有 ' + skipped + ' 份身份不明，已保留并跳过轮换。' : '') + rotationIssue
    }
  })

const zipImports = new Map<string, { file: string; world: Awaited<ReturnType<typeof inspectWorldZip>>; fingerprint: string }>()

async function importTarget(ctx: SaveContext, world: Awaited<ReturnType<typeof inspectWorldZip>>) {
  const { savesRoot, managed } = await roots(ctx)
  if (!managed) throw new Error('仅可将 ZIP 导入本库的受管冻结版。')
  const modeRoot = path.join(savesRoot, world.mode)
  const modeId = await directory(modeRoot) ? await directoryId(modeRoot) : null
  const targetPath = await newWorldPath(modeRoot, world.name, '_imported')
  return { targetPath, fingerprint: key(ctx, world, await directoryId(ctx.cachePath), modeId, targetPath) }
}

export async function previewSaveZipImport(ctx: SaveContext, file: string, progress?: Progress): Promise<SaveZipImportPreview> {
  if (!(await roots(ctx)).managed) throw new Error('仅可将 ZIP 导入本库的受管冻结版。')
  const world = await inspectWorldZip(file, ctx.managerRoot, progress)
  const { targetPath, fingerprint } = await importTarget(ctx, world)
  const token = randomUUID()
  if (zipImports.size >= 16) zipImports.delete(zipImports.keys().next().value!)
  zipImports.set(token, { file, world, fingerprint })
  const skipped = world.skipped.map(item => item.name)
  const warnings = ['仅导入为独立存档副本。不会安装 MOD 或切换版本。请确认 ZIP 来源可信，进入世界前核对游戏版本及 MOD。']
  if (skipped.length) warnings.push('将跳过 B42 字典辅助文件：' + skipped.join('、') + '。保留 WorldDictionary.bin。游戏可重建可读字典，旧日志仅留在原 ZIP 中。')
  return {
    token, file, targetPath, mode: world.mode, name: world.name, bytes: world.bytes, files: world.files,
    warnings, skipped
  }
}

export const applySaveZipImport = (ctx: SaveContext, token: string, check: () => Promise<void>, progress?: Progress): Promise<SaveChange> =>
  exclusively(ctx, async () => {
    const accepted = zipImports.get(token)
    zipImports.delete(token)
    if (!accepted) throw new Error('请先重新预览单世界 ZIP。')
    await check()
    const { backupRoot, managed } = await roots(ctx)
    const source = stamp(accepted.world.source)
    if (!managed || stamp(await zipSource(accepted.file)) !== source ||
        (await importTarget(ctx, accepted.world)).fingerprint !== accepted.fingerprint) {
      throw new Error('ZIP 或目标已变化，请重新预览。')
    }
    await directory(backupRoot, true)
    const stage = path.join(backupRoot, '.pz-save-import-' + randomUUID())
    await fs.mkdir(stage)
    const owner = await directoryId(stage)
    const world = await inspectWorldZip(accepted.file, ctx.managerRoot, progress, stage)
    const { targetPath, fingerprint } = await importTarget(ctx, world)
    if (fingerprint !== accepted.fingerprint) throw new Error('ZIP 内容或目标发生变化，请重新预览。')
    await check()
    if ((await inventory(stage)).digest !== world.digest || owner !== await directoryId(stage) ||
        stamp(await zipSource(accepted.file)) !== source ||
        (await importTarget(ctx, world)).fingerprint !== fingerprint) throw new Error('ZIP 或目标已变化，请重新预览。')
    await directory(path.dirname(targetPath), true)
    await move(stage, targetPath)
    const note = world.skipped.length ? '按确认跳过 ' + world.skipped.length + ' 个字典辅助文件。' : ''
    return { message: '已核对 ' + world.files + ' 个文件并导入为新副本 ' + path.basename(targetPath) + '，未覆盖原存档。' + note, path: targetPath }
  })

const planRestore = async (ctx: SaveContext, backupId: string, mode: RestoreMode) => {
  if (!['copy', 'replace'].includes(mode)) throw new Error('无效的恢复方式。')
  const { managed, savesRoot, backupRoot } = await roots(ctx)
  if (!managed) throw new Error('仅可恢复到本库受管冻结版，禁止写入 Steam 或外部版本。')
  const saves = await listSaves(savesRoot, [])
  const backup = (await getBackups(ctx, saves, [])).find((item) => item.id === backupId)
  if (!backup?.canCopy || (mode === 'replace' && !backup.canReplace)) throw new Error('备份不可用、身份不符或不支持此恢复方式，请刷新。')
  const existing = mode === 'replace' ? saves.find((save) => save.name === backup.name && save.mode === backup.mode) : undefined
  if (mode === 'replace' && !existing) throw new Error('未找到原存档，请改用副本恢复。')
  const tree = await verifyBackup(backup)
  const prior = existing ? await inventory(existing.folder) : undefined
  const oldHashes = new Map(prior?.files.map((record) => [record.name, record.sha256]))
  let added = 0, changed = 0, unchanged = 0
  for (const record of tree.files) {
    if (!oldHashes.has(record.name)) added++
    else if (oldHashes.get(record.name) === record.sha256) unchanged++
    else changed++
    oldHashes.delete(record.name)
  }
  const warnings = [backup.note]
  const modeRoot = path.join(savesRoot, backup.mode)
  await directory(modeRoot)
  let targetPath: string
  if (existing) {
    targetPath = existing.folder
    warnings.push('将整档替换，原存档会先保留为独立的恢复前备份。')
  } else {
    targetPath = await newWorldPath(modeRoot, backup.name, '_restored')
  }
  const priorId = existing && await directoryId(existing.folder)
  const fingerprint = key(ctx, backupId, mode, tree.digest, prior?.digest, existing?.id, priorId, targetPath)
  const preview = { backupId, mode, targetPath, added, changed, unchanged, removed: oldHashes.size, files: tree.files.length, bytes: tree.bytes, warnings }
  return { backup, backupRoot, existing, tree, prior, priorId, preview, fingerprint }
}

// Keep only one-shot fingerprints. The UI never chooses a source path, destination or manifest.
const previews = new Map<string, string>()

export const previewSaveRestore = async (ctx: SaveContext, backupId: string, mode: RestoreMode): Promise<SaveRestorePreview> => {
  const { preview, fingerprint } = await planRestore(ctx, backupId, mode)
  const token = randomUUID()
  if (previews.size >= 32) previews.delete(previews.keys().next().value!)
  previews.set(token, fingerprint)
  return { ...preview, token }
}

export const applySaveRestore = async (ctx: SaveContext, backupId: string, mode: RestoreMode, token: string, beforeCommit?: () => Promise<void>): Promise<SaveChange> =>
  exclusively(ctx, async () => {
    const expected = previews.get(token)
    previews.delete(token)
    if (!expected) throw new Error('请先重新预览恢复操作。')
    const { backup, backupRoot, existing, tree, prior, priorId, preview, fingerprint } = await planRestore(ctx, backupId, mode)
    if (expected !== fingerprint) throw new Error('预览后存档或恢复目标发生变化，请重新预览。')
    const { targetPath } = preview
    const stage = path.join(backupRoot, '.pz-save-' + randomUUID())
    await copyChecked(backup.folder, stage, tree)
    if (!existing || !prior) {
      await beforeCommit?.()
      await directory(path.dirname(targetPath), true)
      await move(stage, targetPath)
      return { message: '已校验并恢复为新副本，原存档未改动。', path: targetPath }
    }

    // Pre-commit a receipt for the entire old directory. Renaming within the
    // managed library keeps every original file, even on a crash between switches.
    const incomingId = await directoryId(stage)
    const safety = await stageReceipt(ctx, existing, prior, 'safety', { undoTarget: incomingId, switchStage: path.basename(stage) })
    await beforeCommit?.()
    if (await directoryId(existing.folder) !== priorId || await directoryId(stage) !== incomingId) {
      throw new Error('待替换的存档目录已变化，请重新预览。')
    }
    await move(safety.stage, safety.finalRoot)
    await move(existing.folder, safety.final)
    try {
      // Validate the directory that was actually moved. A late write between
      // preflight and the rename must also roll back instead of being lost.
      await ensureFresh(safety.final, prior)
      await ensureFresh(stage, tree)
      if (await directoryId(safety.final) !== priorId || await directoryId(stage) !== incomingId) {
        throw new Error('切换时存档目录身份已变化。')
      }
      await move(stage, targetPath)
    } catch (error) {
      try {
        await move(safety.final, existing.folder)
        await move(safety.finalRoot, safety.stage)
      } catch (rollbackError) {
        throw new Error(`恢复失败，请检查原位置和备份 ${safety.finalRoot}：${message(error)} / ${message(rollbackError)}`)
      }
      throw new Error(`恢复失败，原存档已回滚：${message(error)}`)
    }
    return { message: '已恢复整个存档，并保留恢复前备份。', path: targetPath, safetyBackupPath: safety.finalRoot }
  })
