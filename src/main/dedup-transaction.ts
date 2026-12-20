import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { FreezeConfig } from '../shared/types'
import { detail } from './dedup-audit'
import { batches, checkConfig, directory, identity, location, objectPath, optional, parse,
  readBaseline, receipt, replace, requireIdentity, same, stamp, validateReferences, validIdentity,
  verify, type Location, type Reference } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'

export type Row = Reference & { from: string; to: string }
type ConfigChange = { before: string; after: string }
export type Change = {
  operation: 'deduplicate' | 'detach'
  baseline: string
  config: ConfigChange
  current: ConfigChange | null
  rows: Row[]
}
type Journal = Change & {
  id: string
  version: string
  schema: 1
  phase: 'applying' | 'published'
}
const stage = (loc: Location, tx: Journal) => path.join(loc.meta, 'dedup-' + tx.id)
const newFile = (loc: Location, tx: Journal, i: number) => path.join(stage(loc, tx), i + '.new')
const backup = (loc: Location, tx: Journal, i: number) => path.join(stage(loc, tx), i + '.old')
const encode = (tx: Journal) => Buffer.from(JSON.stringify({ tx, checksum: stamp(tx) }))
const refs = (tx: Change) => tx.rows.map(({ file, hash, bytes, mode, object }) => ({ file, hash, bytes, mode, object }))
const registration = (loc: Location, tx: Change) => receipt(loc, tx.baseline, refs(tx))
const patch = (config: FreezeConfig, operation: Change['operation']) =>
  Buffer.from(JSON.stringify({ ...config, StorageMode: operation === 'deduplicate' ? 'Deduplicated' : 'FullCopy' }, null, 2))

export async function configChanges(loc: Location, raw: Buffer, operation: Change['operation']) {
  const current = await optional(loc.current)
  function changes(data: Buffer) {
    return { before: sha(data), after: sha(patch(checkConfig(loc, data), operation)) }
  }
  return {
    config: changes(raw),
    current: current && same(parse<FreezeConfig>(current).FreezeRoot, loc.version) ? changes(current) : null
  }
}

export async function readJournal(loc: Location, data: Buffer) {
  const { tx, checksum } = parse<{ tx: Journal; checksum: string }>(data)
  const baseline = await readRegularFile(loc.baseline)
  if (checksum !== stamp(tx) || tx.schema !== 1 || !/^[a-f0-9-]{36}$/.test(tx.id) ||
      !same(tx.version, loc.version) || !['applying', 'published'].includes(tx.phase) ||
      !['deduplicate', 'detach'].includes(tx.operation) || tx.baseline !== sha(baseline)) {
    throw new Error('去重事务记录损坏或基线路径已变化，保留现场。')
  }
  validateReferences(tx.rows, readBaseline(baseline))
  for (const row of tx.rows) {
    if (!validIdentity(row.from) || !validIdentity(row.to) ||
        (tx.operation === 'detach' ? row.from !== row.object || row.to === row.from : row.to !== row.object)) {
      throw new Error('去重事务的文件身份异常。')
    }
  }
  return tx
}

// After restart the launcher may have activated a different managed version.
// Its pointer must agree with that version's own independent registration.
// Never use a game or cache path from the pointer to locate files.
async function otherActiveVersion(loc: Location, data: Buffer) {
  const active = parse<FreezeConfig>(data)
  const other = location(loc.root, active.FreezeRoot)
  if (same(other.version, loc.version)) return false
  await directory(other.meta)
  const registered = parse<FreezeConfig>(await readRegularFile(other.config))
  if (!['FullCopy', 'ThinReference', 'Deduplicated'].includes(registered.StorageMode ?? 'FullCopy')) return false
  return [registered, active].every(config => same(config.ManagerRoot, loc.root) &&
    same(config.FreezeRoot, other.version) && same(config.CachePath, path.join(other.version, 'cache')) &&
    same(config.ManifestPath ?? path.dirname(other.baseline), path.dirname(other.baseline)) &&
    same(config.GamePath, registered.StorageMode === 'ThinReference' ? registered.BaseGamePath ?? '' : other.game) &&
    (config.StorageMode ?? 'FullCopy') === (registered.StorageMode ?? 'FullCopy') &&
    config.ShareInstallStatus !== 'Quarantined')
}

async function validateConfig(loc: Location, tx: Journal, write: boolean, recovering = false) {
  if (sha(await readRegularFile(loc.baseline)) !== tx.baseline) throw new Error('游戏文件基线已变化。')
  for (const file of [loc.config, loc.current]) {
    const data = await optional(file)
    const expected = file === loc.current ? tx.current : tx.config
    if (file === loc.current && (!data || !same(parse<FreezeConfig>(data).FreezeRoot, loc.version))) {
      if (expected && !(recovering && data && await otherActiveVersion(loc, data))) {
        throw new Error('当前启用版本已变化，请核对后恢复。')
      }
      continue
    }
    if (!data || !expected) throw new Error('去重配置已变化，请核对后恢复。')
    const next = patch(checkConfig(loc, data), tx.operation)
    if (sha(data) === expected.after && tx.phase === 'published') continue
    if (sha(data) !== expected.before || sha(next) !== expected.after) throw new Error('版本配置发生变化，已保留现场。')
    if (write) await replace(file, next, expected.before)
  }
}

async function assertReceipt(loc: Location, tx: Journal, write: boolean) {
  const data = await optional(loc.refs)
  const expected = registration(loc, tx)
  if (data && !expected.equals(data)) throw new Error('去重登记发生变化，保留现场。')
  if (tx.phase === 'applying' && Boolean(data) !== (tx.operation === 'detach')) throw new Error('去重登记状态异常。')
  if (!write) return
  if (tx.operation === 'deduplicate') {
    if (!data) await replace(loc.refs, expected, null)
  } else if (data) await fs.unlink(loc.refs)
}

async function prepareStage(loc: Location, tx: Journal, check: () => Promise<void>) {
  await fs.mkdir(stage(loc, tx))
  try {
    if (tx.operation === 'detach') {
      // Persist the identities of empty reservations before copying potentially
      // large files, so a terminated process never strands untracked payloads.
      await batches(tx.rows, async (row, i) => {
        await directory(stage(loc, tx))
        const handle = await fs.open(newFile(loc, tx, i), 'wx')
        try { row.to = identity(await handle.stat({ bigint: true })) }
        finally { await handle.close() }
      })
    }
    await validateConfig(loc, tx, false)
    await assertReceipt(loc, tx, false)
    await check()
    await replace(loc.pending, encode(tx), null)
  } catch (error) {
    if (tx.operation === 'detach') for (const [i, row] of tx.rows.entries()) {
      if (!row.to) continue
      const file = newFile(loc, tx, i)
      await directory(path.dirname(file))
      if ((await requireIdentity(file, row.to)).links === 1) await fs.unlink(file)
    }
    await fs.rmdir(stage(loc, tx))
    throw error
  }
}

async function stageCopy(loc: Location, tx: Journal, row: Row, i: number) {
  const file = path.join(loc.game, row.file)
  const copy = newFile(loc, tx, i)
  await directory(stage(loc, tx))
  await directory(path.dirname(file))
  await requireIdentity(file, row.from)
  await requireIdentity(copy, row.to)
  const destination = await fs.open(copy, 'r+')
  try {
    const info = await destination.stat({ bigint: true })
    if (identity(info) !== row.to || info.nlink !== 1n || info.size !== 0n) throw new Error('暂存文件已变化。')
    const source = await fs.open(file, 'r')
    try {
      if (identity(await source.stat({ bigint: true })) !== row.from) throw new Error('共享文件已变化。')
      await destination.writeFile(source.createReadStream({ autoClose: false }))
    } finally { await source.close() }
    await destination.chmod(row.mode)
    await destination.sync()
  } finally { await destination.close() }
  await verify(copy, row, row.to)
}

// Electron 33's Windows libuv clears READONLY on the underlying file before
// unlinking a name. Restore the surviving file immediately, including on a
// failed unlink, and repeat this check when resuming interrupted cleanup.
async function restoreMode(file: string, expected: string, mode: number) {
  await directory(path.dirname(file))
  if ((await requireIdentity(file, expected)).mode === mode) return
  await fs.chmod(file, mode)
  if ((await requireIdentity(file, expected)).mode !== mode) throw new Error('无法恢复文件权限。' + file)
}

async function protectBlob(loc: Location, row: Row) {
  await restoreMode(objectPath(loc.pool, row), row.object, 0o444)
}

async function install(loc: Location, tx: Journal, row: Row, i: number) {
  const file = path.join(loc.game, row.file)
  const blob = objectPath(loc.pool, row)
  for (const dir of [path.dirname(file), loc.pool, stage(loc, tx)]) await directory(dir)
  const info = await requireIdentity(file, row.from)
  if (tx.operation === 'deduplicate') {
    if (info.links !== 1 || info.mode !== row.mode) throw new Error('原文件链接或权限已变化。' + file)
    if (row.from === row.object) {
      await fs.link(file, blob)
      await requireIdentity(blob, row.object)
      await fs.chmod(blob, 0o444)
      return
    }
  }
  if ((await requireIdentity(blob, row.object)).mode & 0o222) throw new Error('共享文件失去只读保护。')
  const old = backup(loc, tx, i)
  if (await inspectPath(old)) throw new Error('备份路径已被占用。')
  await fs.rename(file, old)
  await requireIdentity(old, row.from)
  if (tx.operation === 'deduplicate') await fs.link(blob, file)
  else {
    const copy = newFile(loc, tx, i)
    await requireIdentity(copy, row.to)
    // Exclusive install, even when a third party recreates the path mid-swap.
    await fs.link(copy, file)
    try { await fs.unlink(copy) }
    finally { await restoreMode(file, row.to, row.mode) }
  }
  await requireIdentity(file, row.to)
}

async function verifyInstalled(loc: Location, tx: Journal) {
  await batches(tx.rows, async row => {
    const file = path.join(loc.game, row.file)
    await directory(path.dirname(file))
    const info = await verify(file, row, row.to)
    if (tx.operation === 'deduplicate') {
      if (info.mode & 0o222) throw new Error('共享文件未设为只读。')
      await requireIdentity(objectPath(loc.pool, row), row.object)
    } else if (info.links !== 1 || info.mode !== row.mode) throw new Error('独立文件仍有硬链接或权限已变化。')
  })
}

// Until publication every replaced file has its original name or an .old
// entry. Roll back in reverse so a seed is the last link restored for its hash.
async function rollback(loc: Location, tx: Journal) {
  for (let i = tx.rows.length - 1; i >= 0; i--) {
    const row = tx.rows[i]
    const file = path.join(loc.game, row.file)
    const old = backup(loc, tx, i)
    await directory(path.dirname(file))
    if (await inspectPath(old)) {
      await verify(old, row, row.from)
      try {
        if (await inspectPath(file)) {
          await verify(file, row, row.to)
          await fs.unlink(file)
        }
      } finally {
        if (tx.operation === 'deduplicate') await protectBlob(loc, row)
      }
      await fs.rename(old, file)
    }
    await requireIdentity(file, row.from)
    if (tx.operation === 'deduplicate' && row.from === row.object) {
      const blob = objectPath(loc.pool, row)
      if (await inspectPath(blob)) {
        await requireIdentity(blob, row.object)
        await fs.unlink(blob)
      }
      if ((await requireIdentity(file, row.from)).links !== 1) throw new Error('共享文件存在外部引用，保留现场。')
      await fs.chmod(file, row.mode)
    }
    const copy = newFile(loc, tx, i)
    if (tx.operation === 'detach' && await inspectPath(copy)) {
      // This copy may have been interrupted before the last byte was written.
      if ((await requireIdentity(copy, row.to)).links !== 1) throw new Error('暂存副本存在外部引用。')
      await fs.unlink(copy)
    }
  }
}

async function finish(loc: Location, tx: Journal, recovering = false) {
  await validateConfig(loc, tx, false, recovering)
  await assertReceipt(loc, tx, true)
  await validateConfig(loc, tx, true, recovering)
  // Verify the whole batch before unlinking any name. Multiple previous names
  // can refer to the same object and removing one changes every link count.
  const backups = await batches(tx.rows, async (row, i) => {
    const old = backup(loc, tx, i)
    if (await inspectPath(old)) return { old, row, info: await verify(old, row, row.from) }
  })
  await batches(backups, async (item, i) => {
    try {
      if (!item) return
      const { old, info } = item
      await directory(path.dirname(old))
      const latest = await requireIdentity(old, info.id)
      if (info.bytes !== latest.bytes || info.mtime !== latest.mtime) throw new Error('临时备份已变化，保留现场。')
      await fs.unlink(old)
    } finally {
      if (tx.operation === 'detach') await protectBlob(loc, tx.rows[i])
    }
  })
}

async function close(loc: Location, tx: Journal) {
  if (await directory(stage(loc, tx), true)) await fs.rmdir(stage(loc, tx))
  if (!encode(tx).equals(await readRegularFile(loc.pending))) throw new Error('去重事务已变化，保留现场。')
  await fs.unlink(loc.pending)
}

export async function resume(loc: Location, tx: Journal, recovering = true) {
  await directory(loc.pool)
  await directory(stage(loc, tx), true)
  if (tx.phase === 'published') {
    await verifyInstalled(loc, tx)
    await finish(loc, tx, recovering)
  } else {
    await validateConfig(loc, tx, false, recovering)
    await assertReceipt(loc, tx, false)
    await rollback(loc, tx)
  }
  await close(loc, tx)
}

export async function convert(loc: Location, change: Change, check: () => Promise<void>) {
  const tx: Journal = { ...change, id: randomUUID(), version: loc.version, schema: 1, phase: 'applying' }
  for (const dir of [path.dirname(loc.pool), loc.pool]) {
    if (!await directory(dir, true)) await fs.mkdir(dir)
    await directory(dir)
  }
  await prepareStage(loc, tx, check)
  try {
    if (tx.operation === 'detach') {
      await batches(tx.rows, (row, i) => stageCopy(loc, tx, row, i))
      await check()
    }
    for (const [i, row] of tx.rows.entries()) await install(loc, tx, row, i)
    await verifyInstalled(loc, tx)
    await validateConfig(loc, tx, false)
    await assertReceipt(loc, tx, false)
    const published: Journal = { ...tx, phase: 'published' }
    await replace(loc.pending, encode(published), sha(encode(tx)))
    tx.phase = 'published'
    await finish(loc, tx)
    await close(loc, tx)
  } catch (error) {
    if (tx.phase === 'applying') {
      try {
        await resume(loc, tx, false)
      } catch (recovery) {
        throw new Error('去重转换中断，需要恢复。' + detail(error) + '　' + detail(recovery))
      }
      throw new Error('去重转换已回退。' + detail(error))
    }
    throw new Error('去重转换已经发布，仍需恢复以完成登记和清理。' + detail(error))
  }
}
