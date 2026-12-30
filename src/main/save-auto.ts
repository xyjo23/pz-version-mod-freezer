import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { directory, fileInfo, identity, same } from './dedup-files'
import { readRegularFile } from './incremental-files'
import type { Inventory } from './save-center'

const changed = () => new Error('自动备份目录或内容已变化，保留现场。')
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function exact(dir: string, expected: string[]) {
  await directory(dir)
  const children = await fs.readdir(dir)
  if (children.length !== expected.length || children.some(name => !expected.includes(name))) throw changed()
}

// Retention only receives a backup whose manifest and contents were validated.
// Check the envelope too: a loose file placed beside the world is never ours.
export async function expireAutomatic(base: string, row: {
  folder: string; mode: string; name: string; sourceSaveId?: string; autoOwner?: string; digest?: string
}, tree: Inventory, recheck: (folder: string) => Promise<void>) {
  const root = path.resolve(row.folder, '../../..')
  const name = path.basename(root)
  const suffix = path.join('Saves', row.mode, row.name)
  const check = async (dir: string) => {
    if (!same(path.dirname(dir), base) || !/^pzsave-[a-f0-9-]{36}-[a-f0-9]{64}$/.test(name) ||
        !row.autoOwner || tree.digest !== row.digest || !same(path.join(root, suffix), row.folder)) throw changed()
    await exact(dir, ['Saves', 'backup.json', 'files.json'])
    if (identity(await fs.lstat(dir, { bigint: true })) !== row.autoOwner) throw changed()
    await exact(path.join(dir, 'Saves'), [row.mode])
    await exact(path.join(dir, 'Saves', row.mode), [row.name])
    const raw = await readRegularFile(path.join(dir, 'backup.json'))
    if (raw.length > 65536 || !name.endsWith('-' + digest(raw))) throw changed()
    const meta = JSON.parse(raw.toString())
    if (meta.kind !== 'auto' || meta.sourceSaveId !== row.sourceSaveId || meta.dirIdentity !== row.autoOwner ||
        meta.digest !== tree.digest || meta.files !== tree.files.length || meta.bytes !== tree.bytes) throw changed()
  }
  await check(root)
  // Detach atomically before deleting known members. Never recursively delete
  // a directory by name. An interrupted purge remains visible in diagnostics.
  const detached = path.join(base, '.pz-save-expired-' + randomUUID())
  const world = path.join(detached, suffix)
  await fs.rename(root, detached)
  try {
    await check(detached)
    await recheck(world)
  } catch (error) {
    const occupied = await fs.lstat(root).catch(e => {
      if (e.code !== 'ENOENT') throw e
      return null
    })
    if (!occupied && identity(await fs.lstat(detached, { bigint: true })) === row.autoOwner) await fs.rename(detached, root)
    throw error
  }
  for (const item of tree.files) {
    const file = path.join(world, item.name)
    const info = await fileInfo(file)
    if (info.links !== 1 || info.bytes !== item.bytes || !same(await fs.realpath(file), file)) throw changed()
    await fs.unlink(file)
  }
  for (const dir of [...tree.directories].reverse()) await fs.rmdir(path.join(world, dir))
  await fs.rmdir(world)
  await fs.rmdir(path.dirname(world))
  await fs.rmdir(path.join(detached, 'Saves'))
  await fs.unlink(path.join(detached, 'files.json'))
  await fs.unlink(path.join(detached, 'backup.json'))
  await fs.rmdir(detached)
}
