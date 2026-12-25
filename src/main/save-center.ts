import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs, type Stats } from 'node:fs'
import path from 'node:path'
import type { RestoreMode, SaveBackup, SaveCenter, SaveChange, SaveContext, SaveEntry, SaveRestorePreview } from '../shared/save-center'
import { isPathWithin } from './safe-write'
import { identity } from './dedup-files'
import { writeSaveZip } from './save-zip'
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
type Backup = SaveBackup & { folder: string; digest?: string }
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

const collect = async (root: string) => {
  const files: string[] = []
  const directories: string[] = []
  const walk = async (relative: string): Promise<void> => {
    const folder = path.join(root, relative)
    if (!(await stat(folder))?.isDirectory() || !same(folder, await fs.realpath(folder))) throw new Error(`目录异常：${folder}`)
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const name = path.join(relative, component(entry.name))
      if (entry.isDirectory()) {
        directories.push(name)
        await walk(name)
      } else if (entry.isFile()) files.push(name)
      else throw new Error(`存档中存在链接或特殊文件：${name}`)
    }
  }
  await requireDir(root)
  await walk('')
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

const inventory = async (root: string): Promise<Inventory> => {
  const listing = await collect(root)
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
      return { name, bytes: before.size, sha256: digest.digest('hex') }
    } finally { await handle.close() }
  })
  const directories = listing.directories
  return { files, directories, bytes: files.reduce((n, f) => n + f.bytes, 0), digest: hash(JSON.stringify({ directories, files })) }
}

const copyChecked = async (source: string, target: string, expected: Inventory): Promise<void> => {
  await requireDir(source)
  await requireDir(path.dirname(target))
  const { bsize, bavail } = await fs.statfs(path.dirname(target))
  const block = Math.max(bsize, 1)
  const required = expected.files.reduce((n, file) => n + Math.ceil(file.bytes / block) * block, 0)
  if (required + 16 * 1024 * 1024 > bavail * block) throw new Error('存档快照所需可用空间不足，请释放磁盘空间后重试。')
  await fs.mkdir(target)
  for (const name of expected.directories) await fs.mkdir(path.join(target, name))
  await parallel(expected.files, async ({ name }) => {
    const file = path.join(source, name)
    if (!(await stat(file))?.isFile()) throw new Error(`文件已变化：${name}`)
    await fs.copyFile(file, path.join(target, name), constants.COPYFILE_EXCL)
  })
  await ensureFresh(source, expected)
  if ((await inventory(target)).digest !== expected.digest) throw new Error('复制后校验未通过，未提交。')
}

const ensureFresh = async (root: string, expected: Inventory): Promise<void> => {
  if ((await inventory(root)).digest !== expected.digest) throw new Error('存档或备份内容已变化，请重新预览。')
}

type Metadata = {
  schemaVersion: number
  createdAt: string
  sourceCache: string
  sourceLabel: string
  managed?: boolean
  saveId?: string
  sourceSaveId?: string
  kind?: 'manual' | 'safety'
  version?: string
  buildId?: string
  digest?: string
  files?: number
  bytes?: number
}

const getBackups = async (ctx: SaveContext, saves: Save[], warnings: string[]): Promise<Backup[]> => {
  const { backupRoot, managed, versionRoot } = await roots(ctx)
  const result: Backup[] = []
  if (await directory(backupRoot)) for (const entry of await fs.readdir(backupRoot, { withFileTypes: true })) {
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
            !['manual', 'safety'].includes(data.kind ?? '') || typeof data.version !== 'string' || typeof data.buildId !== 'string' ||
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
        const canReplace = managed && original && !!present && !!ctx.buildId && ctx.buildId !== 'unknown' && !!ctx.version && ctx.version !== 'unknown'
        const note = [data.sourceLabel]
        if (!manual) note.push('迁移快照没有原始哈希，只可恢复为副本，请核对版本与 MOD。')
        else if (!exact) note.push('与当前版本或 Build 不同，禁止覆盖，请核对兼容性。')
        else if (!canReplace) note.push('仅可恢复为新副本。')
        else if (sourceSaveId !== present?.id) note.push('同名存档的目录身份已变化或缺少旧版记录。请先恢复为副本，确认来源。')
        if (!managed) note.push('请切换到本库受管冻结版后恢复。')
        result.push({
          id: key(folder, raw), sourceSaveId, name, mode, folder, kind: manual ? data.kind! : 'migration',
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

export const listSaveCenter = async (ctx: SaveContext): Promise<SaveCenter> => {
  const { backupRoot, savesRoot } = await roots(ctx)
  const warnings: string[] = []
  const saves = await listSaves(savesRoot, warnings)
  const backups = await getBackups(ctx, saves, warnings)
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
    backups: backups.map(({ folder, digest, ...row }) => row),
    backupRoot, warnings
  }
}

const stageReceipt = async (ctx: SaveContext, save: Save, tree: Inventory, kind: 'manual' | 'safety') => {
  const { backupRoot, managed, versionRoot } = await roots(ctx)
  await directory(backupRoot, true)
  const uuid = randomUUID()
  const stage = path.join(backupRoot, '.pz-save-' + uuid)
  await fs.mkdir(stage)
  const metadata: Metadata = {
    schemaVersion: 2, kind, createdAt: new Date().toISOString(),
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
    stage, finalRoot,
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
  check: () => Promise<void>, progress?: Progress): Promise<SaveChange> => exclusively(ctx, async () => {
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
  const tree = await inventory(save.folder)
  await writeSaveZip(save, tree, file, destination, async () => {
    await selectedSave(ctx, saveId)
    await ensureFresh(save.folder, tree)
    await check()
  }, progress)
  return { message: `已导出 ${save.mode} / ${save.name}，已回读并核对 ${tree.files.length} 个文件的 SHA-256。`, path: file }
})

export const createSaveBackup = async (ctx: SaveContext, saveId: string, beforeCommit?: () => Promise<void>): Promise<SaveChange> => exclusively(ctx, async () => {
  const save = await selectedSave(ctx, saveId)
  const tree = await inventory(save.folder)
  const receipt = await stageReceipt(ctx, save, tree, 'manual')
  await copyChecked(save.folder, receipt.working, tree)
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
    const base = backup.name.slice(0, 180) + '_restored'
    targetPath = path.join(modeRoot, base)
    for (let suffix = 2; await stat(targetPath); suffix++) targetPath = path.join(modeRoot, base + '_' + suffix)
  }
  const fingerprint = key(ctx, backupId, mode, tree.digest, prior?.digest, existing?.id, targetPath)
  const preview = { backupId, mode, targetPath, added, changed, unchanged, removed: oldHashes.size, files: tree.files.length, bytes: tree.bytes, warnings }
  return { backup, backupRoot, existing, tree, prior, preview, fingerprint }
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
    const { backup, backupRoot, existing, tree, prior, preview, fingerprint } = await planRestore(ctx, backupId, mode)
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
    const safety = await stageReceipt(ctx, existing, prior, 'safety')
    await beforeCommit?.()
    await move(safety.stage, safety.finalRoot)
    await move(existing.folder, safety.final)
    try {
      // Validate the directory that was actually moved. A late write between
      // preflight and the rename must also roll back instead of being lost.
      await ensureFresh(safety.final, prior)
      await ensureFresh(stage, tree)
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
