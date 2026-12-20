import { randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { batches, directory, fileInfo, identity, parse, stamp, validIdentity, verify, type Resource } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'
import type { GameDonor, GameTarget } from './game-repair-scan'

type Row = Resource & { id: string }
type Journal = { schema: 1; job: string; target: string; source: string; rows: Row[] }
type Check = () => Promise<void>

function paths(target: GameTarget, tx: Journal, index: number) {
  const dest = path.join(target.game, tx.rows[index].file)
  const stage = path.join(target.reports, tx.job, index + '.part')
  return { dest, stage }
}

async function ensureDirectory(dir: string, created?: Map<string, string>): Promise<void> {
  if (await directory(dir, true)) return
  await ensureDirectory(path.dirname(dir), created)
  await fs.mkdir(dir)
  await directory(dir)
  created?.set(dir, identity(await fs.lstat(dir, { bigint: true })))
}

// The temporary file lives on the destination volume. Publish it with an
// exclusive link, never a rename over an occupied path or a partial file.
async function state(target: GameTarget, tx: Journal, index: number) {
  const row = tx.rows[index]
  const { dest, stage } = paths(target, tx, index)
  await directory(path.dirname(stage))
  const staged = !!await inspectPath(stage)
  const placed = await directory(path.dirname(dest), true) && !!await inspectPath(dest)
  if (!staged && !placed) throw new Error('恢复所需的文件已丢失。' + row.file)
  const info = await verify(placed ? dest : stage, row, row.id)
  if (info.links !== (staged && placed ? 2 : 1) || (staged && placed && (await fileInfo(stage)).id !== row.id)) {
    throw new Error('补缺文件已被替换或存在额外硬链接。' + row.file)
  }
  return { dest, stage, staged, placed }
}

export async function readRepair(target: GameTarget) {
  const raw = await readRegularFile(target.pending)
  const { tx, checksum } = parse<{ tx: Journal; checksum: string }>(raw)
  if (tx.schema !== 1 || checksum !== stamp(tx) || tx.target !== target.digest ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tx.job) ||
      !Array.isArray(tx.rows) || !tx.rows.length || tx.rows.length > target.rows.size) {
    throw new Error('补缺记录或目标基线已变化，无法自动恢复。')
  }
  const seen = new Set<string>()
  for (const row of tx.rows) {
    const expected = target.rows.get(row.file.toLowerCase())
    if (!expected || row.file !== expected.file || row.hash !== expected.hash || row.bytes !== expected.bytes ||
        !validIdentity(row.id) || seen.has(row.file)) throw new Error('补缺记录与原始清单不匹配。')
    seen.add(row.file)
  }
  const files = await batches(tx.rows, (_, i) => state(target, tx, i))
  return { tx, raw, digest: stamp([sha(raw), files]) }
}

async function finish(target: GameTarget, tx: Journal, raw: Buffer, check: Check, resume: boolean) {
  const published: number[] = []
  const created = new Map<string, string>()
  const removeMarker = async () => {
    if (!(await readRegularFile(target.pending)).equals(raw)) throw new Error('补缺记录已变化。')
    await fs.unlink(target.pending)
  }
  try {
    for (let i = 0; i < tx.rows.length; i++) {
      const { stage, dest } = paths(target, tx, i)
      if (resume && (await state(target, tx, i)).placed) continue
      await ensureDirectory(path.dirname(dest), created)
      await directory(path.dirname(stage))
      const info = await fileInfo(stage)
      if (info.id !== tx.rows[i].id || info.links !== 1) throw new Error('暂存文件已变化。')
      try { await fs.link(stage, dest) }
      catch (error) {
        if (['EPERM', 'EXDEV', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw new Error('当前卷无法创建临时硬链接。请选择支持硬链接的版本库，或另做完整迁移。', { cause: error })
        }
        throw error
      }
      published.push(i)
    }
    await check()
    await batches(tx.rows, async (_, i) => {
      if (!(await state(target, tx, i)).placed) throw new Error('复核时目标文件已丢失。')
    })
  } catch (cause) {
    if (resume) throw new Error('恢复未完成，保留原记录。' + target.pending, { cause })
    try {
      // Never roll back a user's replacement, even one with identical bytes.
      for (const i of published.reverse()) {
        const item = await state(target, tx, i)
        if (!item.staged || !item.placed) throw new Error('回退条件已变化。')
        await fs.unlink(item.dest)
      }
      for (const [dir, id] of [...created].reverse()) {
        try {
          await directory(dir)
          if (identity(await fs.lstat(dir, { bigint: true })) === id) await fs.rmdir(dir)
        } catch { /* Preserve changed, replaced or newly populated directories. */ }
      }
      await removeMarker()
    } catch {
      throw new Error('未能完整回退，请在游戏文件补缺中复核中断记录。' + target.pending, { cause })
    }
    throw cause
  }
  // When the last link is detached each game file is independent again.
  // A crash during this step is resumable even without the original donor.
  try {
    await batches(tx.rows, async (row, i) => {
      const { stage, dest } = paths(target, tx, i)
      await directory(path.dirname(dest))
      await directory(path.dirname(stage))
      if (await inspectPath(stage)) {
        const [a, b] = await Promise.all([fileInfo(stage), fileInfo(dest)])
        if (a.id !== row.id || b.id !== row.id || a.links !== 2) throw new Error('文件归属已变化。')
        await fs.unlink(stage)
      }
      const info = await fileInfo(dest)
      if (info.id !== row.id || info.links !== 1) throw new Error('文件归属已变化。')
    })
    await removeMarker()
  } catch (cause) {
    throw new Error('补缺文件已写入，清理中断，请复核操作记录。' + target.pending, { cause })
  }
  return path.join(target.reports, tx.job, 'plan.json')
}

export async function resumeRepair(target: GameTarget, digest: string, check: Check) {
  const saved = await readRepair(target)
  if (saved.digest !== digest) throw new Error('中断记录与预览不一致。')
  await check()
  return finish(target, saved.tx, saved.raw, check, true)
}

export async function publishRepair(target: GameTarget, donor: GameDonor, check: Check) {
  await ensureDirectory(target.reports)
  const tx: Journal = { schema: 1, job: randomUUID(), target: target.digest, source: donor.game, rows: [] }
  const job = path.join(target.reports, tx.job)
  await fs.mkdir(job)
  const temporary = new Map<string, string>()
  try {
    tx.rows = await batches(donor.files, async ({ from, ...row }, i) => {
      const file = path.join(donor.game, row.file)
      const stage = path.join(job, i + '.part')
      await directory(path.dirname(file))
      await directory(job)
      if (stamp(await fileInfo(file)) !== stamp(from)) throw new Error('补缺来源已变化。' + row.file)
      await fs.copyFile(file, stage, constants.COPYFILE_EXCL)
      const info = await fileInfo(stage)
      if (info.links !== 1) throw new Error('暂存副本不是独立文件。')
      temporary.set(stage, info.id)
      await verify(stage, row, info.id)
      return { ...row, id: info.id }
    })
    await check()
    const raw = Buffer.from(JSON.stringify({ tx, checksum: stamp(tx) }))
    await directory(job)
    await fs.writeFile(path.join(job, 'plan.json'), raw, { flag: 'wx' })
    await fs.writeFile(target.pending, raw, { flag: 'wx' })
    return await finish(target, tx, raw, check, false)
  } catch (error) {
    if (!await inspectPath(target.pending)) {
      for (const [file, id] of temporary) {
        try {
          await directory(job)
          const info = await fileInfo(file)
          if (info.id === id && info.links === 1) await fs.unlink(file)
        } catch { /* Never delete a changed or redirected staging path. */ }
      }
    }
    throw error
  }
}
