import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BackupSpace, BackupSpaceItem } from '../shared/care'
import type { WorldSnapshotApi } from '../shared/world-snapshots'
import { directory, identity, same, stamp } from './dedup-files'
import { assertSegment, inspectPath, readRegularFile, sha } from './incremental-files'
import { inventory, listSaves } from './save-center'

type Options = {
  base: string; managerRoot(): Promise<string>; check(): Promise<void>
  snapshots: Pick<WorldSnapshotApi, 'list' | 'verify'>
  trash(folder: string): Promise<void>
}
type Item = BackupSpaceItem & {
  folder: string; group?: string; revision: string; save?: string; digest?: string; anchor?: string
}
const changed = () => new Error('备份内容、保留条件或版本库已变化，请重新扫描。')
const stampRoot = async (dir: string) => {
  await directory(dir)
  const info = await fs.lstat(dir, { bigint: true })
  return [identity(info), String(info.ctimeNs)]
}
async function entries(dir: string) {
  return await directory(dir, true) ? (await fs.readdir(dir)).sort() : []
}
async function exact(dir: string, names: string[]) {
  if (JSON.stringify(await entries(dir)) !== JSON.stringify(names.sort())) throw changed()
}

// Count logical file sizes, never follow a junction. A hard link may occupy
// shared space and is not eligible for automatic recycling.
type Count = (files?: number) => Promise<void>
async function measure(root: string, count?: Count) {
  const digest = createHash('sha256')
  const dirs = [root]
  let bytes = 0, files = 0, shared = false
  for (const dir of dirs) {
    const names = await entries(dir)
    for (let i = 0; i < names.length; i += 32) {
      await count?.(files)
      const stats = await Promise.all(names.slice(i, i + 32).map(async name => {
        assertSegment(name)
        const file = path.join(dir, name)
        const info = await inspectPath(file)
        if (!info || !(info.isDirectory() || info.isFile())) throw changed()
        return { file, info }
      }))
      for (const { file, info } of stats) {
        digest.update(JSON.stringify([file, identity(info), String(info.ctimeNs), String(info.mtimeNs),
          String(info.nlink), String(info.size)]))
        if (info.isDirectory()) dirs.push(file)
        else {
          files++
          bytes += Number(info.size)
          if (info.nlink !== 1n) shared = true
        }
      }
    }
  }
  return { bytes, files, shared, tree: digest.digest('hex') }
}

export function createBackupSpace({ base, managerRoot, snapshots, check, trash }: Options) {
  const index = path.join(base, 'world-snapshot-index')
  let ticket: { token: string; expires: number; revisions: Map<string, string> } | undefined

  async function read(count?: Count) {
    const root = await managerRoot()
    await directory(root)
    const items: Item[] = [], warnings: string[] = []
    const bound = new Set<string>()
    let invalidBinding = false
    const pins = path.join(base, 'world-bindings')
    for (const name of await entries(pins)) {
      await count?.()
      if (!name.endsWith('.json')) continue
      try {
        const pin = JSON.parse((await readRegularFile(path.join(pins, name))).toString())
        if (pin.backup) bound.add(path.resolve(pin.backup).toLowerCase())
        else if (pin.digest) throw changed()
      } catch { invalidBinding = true }
    }
    await count?.()
    const history = await snapshots.list()
    const records = new Map(history.records.map(r => [r.id, r]))
    warnings.push(...history.warnings)
    for (const section of ['save-backups', 'world-snapshots']) {
      const parent = path.join(root, section)
      for (const name of await entries(parent)) {
        await count?.()
        const folder = path.join(parent, name)
        try {
          assertSegment(name)
          const start = await stampRoot(folder)
          const { bytes, files, shared, tree } = await measure(folder, count)
          await count?.(files)
          const item: Item = {
            folder, id: stamp([folder, start, tree]), bytes, files, category: 'other',
            title: name, directoryName: name, date: '', protected: '旧版、迁移或未登记的目录', revision: stamp(start)
          }
          items.push(item)
          if (shared) { item.protected = '含共享文件'; continue }
          if (section === 'save-backups' && /^pzsave-[a-f0-9-]{36}-[a-f0-9]{64}$/.test(name)) {
            await exact(folder, ['Saves', 'files.json', 'backup.json'])
            const data = await readRegularFile(path.join(folder, 'backup.json'))
            const meta = JSON.parse(data.toString())
            if (!name.endsWith('-' + sha(data).toLowerCase()) || meta.schemaVersion !== 2 ||
              !['auto','manual','safety'].includes(meta.kind) || !/^[a-f0-9]{64}$/.test(meta.sourceSaveId) ||
              !Number.isFinite(Date.parse(meta.createdAt))) throw changed()
            const saves = path.join(folder, 'Saves')
            const [save] = await listSaves(saves, [])
            if (!save) throw changed()
            await exact(saves, [save.mode])
            await exact(path.join(saves, save.mode), [save.name])
            if (sha(JSON.stringify([save.mode, save.name])).toLowerCase() !== meta.saveId ||
              sha(await readRegularFile(path.join(folder, 'files.json'))).toLowerCase() !== meta.digest) throw changed()
            item.title = [save.name, save.mode, meta.sourceLabel, meta.kind === 'auto' ? '退出备份' :
              meta.kind === 'safety' ? '恢复前备份' : '手动备份'].join(' · ')
            item.save = save.folder
            item.category = 'world'
            item.digest = meta.digest
            item.date = meta.createdAt
            item.group = stamp([meta.kind, meta.sourceSaveId, meta.version, meta.buildId])
            item.protected = meta.kind === 'safety' ? '用于撤销整档替换' : invalidBinding ? '绑定记录待核对' :
              bound.has(folder.toLowerCase()) ? '已绑定世界' : ''
          } else if (section === 'world-snapshots') {
            const record = records.get(name)
            if (!record || !same(record.folder, folder) || !record.sourceSaveId || !/^[0-9a-f-]{36}$/.test(name)) continue
            await exact(folder, ['payload', 'snapshot.json'])
            item.anchor = path.join(index, name + '.json')
            item.digest = sha(await readRegularFile(item.anchor))
            item.title = [record.name, record.label, record.versionName].join(' · ')
            item.category = 'snapshot'
            item.date = record.createdAt
            item.group = stamp(['snapshot', record.key, record.sourceSaveId, record.buildId])
            item.protected = ''
          }
          if (stamp(await stampRoot(folder)) !== stamp(start)) throw changed()
        } catch {
          await count?.()
          const found = items.find(row => row.folder === folder)
          if (found) { found.protected = '记录异常'; found.group = undefined }
          warnings.push('无法完整核对，已保护 ' + name)
        }
      }
    }
    items.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    const latest = new Set<string>()
    for (const row of items) {
      if (!row.group || latest.has(row.group)) continue
      latest.add(row.group)
      row.protected ||= '本组最新一份'
    }
    return { root, items, warnings }
  }

  async function scan(control?: { checkpoint(): Promise<void | boolean>; progress(p: import('../shared/task-center').JobProgress): void }): Promise<BackupSpace> {
    ticket = undefined
    let prior = 0, files = 0, last = -Infinity
    const start = Date.now()
    const count = async (current = 0) => {
      if (!control) return
      await control.checkpoint()
      if (current > prior) files += current - prior
      prior = current
      if (Date.now() - last < 300) return
      last = Date.now()
      control.progress({ phase: '只读统计 · 已扫描 ' + files + ' 个文件 · ' + Math.floor((last - start) / 1000) + ' 秒',
        completedBytes: 0, totalBytes: null, bytesPerSecond: null, etaSeconds: null, canControl: true })
    }
    await count()
    const { root, items, warnings } = await read(control ? count : undefined)
    const { bavail, bsize } = await fs.statfs(root)
    await control?.checkpoint()
    const token = randomUUID()
    ticket = { token, expires: Date.now() + 15 * 60_000, revisions: new Map(items.map(r => [r.id, stamp(r)])) }
    return { token, free: bavail * bsize, root, warnings,
      items: items.map(({ id, title, directoryName, date, bytes, files, category, protected: reason }) =>
        ({ id, title, directoryName, date, bytes, files, category, protected: reason })) }
  }

  async function validate(row: Item) {
    if (row.anchor) {
      await snapshots.verify(path.basename(row.folder), false)
    } else if (!row.save || (await inventory(row.save)).digest !== row.digest) throw changed()
  }

  async function recycle(token: string, id: string, confirmed: boolean) {
    const prior = ticket
    ticket = undefined
    if (confirmed !== true || !prior || prior.token !== token || Date.now() > prior.expires) throw changed()
    await check()
    const { items } = await read()
    const item = items.find(r => r.id === id)
    if (!item?.group || item.protected || prior.revisions.get(id) !== stamp(item)) throw changed()
    const keeper = items.find(r => r.group === item.group)
    if (!keeper || keeper === item || prior.revisions.get(keeper.id) !== stamp(keeper)) throw changed()
    await validate(keeper)
    await validate(item)
    await check()
    const current = await read()
    for (const row of [item, keeper]) {
      const found = current.items.find(r => r.id === row.id)
      if (!found || stamp(found) !== stamp(row)) throw changed()
    }
    // Retain the independent proof. A snapshot restored from the Windows
    // recycle bin can be reindexed with the existing full verification flow.
    if (item.anchor) {
      const proof = path.join(index, path.basename(item.folder) + '.proof')
      const pin = await readRegularFile(item.anchor)
      if (sha(pin) !== item.digest) throw changed()
      if (!await inspectPath(proof)) await fs.writeFile(proof, pin, { flag: 'wx', flush: true })
      if (!(await readRegularFile(proof)).equals(pin)) throw changed()
    }
    if (stamp(await stampRoot(item.folder)) !== item.revision) throw changed()
    await trash(item.folder)
    if (await inspectPath(item.folder)) throw changed()
    if (item.anchor) {
      try {
        if (sha(await readRegularFile(item.anchor)) !== item.digest) throw changed()
        await fs.unlink(item.anchor)
      } catch { return '已移入回收站，旧快照索引仍需核对。' }
    }
    return '已移入系统回收站。实际可用空间以系统读数为准。'
  }
  return { scan, recycle }
}
