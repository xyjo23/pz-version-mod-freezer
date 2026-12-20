import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { DedupAudit, DedupIssue } from '../shared/dedup'
import type { FreezeConfig } from '../shared/types'
import { batches, checkConfig, directory, fileInfo, identity, location, objectPath, optional,
  parse, readReceipt, same, stamp, verify, type Blob, type Reference } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'

export const detail = (error: unknown) => error instanceof Error ? error.message : String(error)
const bytes = (files: { bytes: number }[]) => files.reduce((total, file) => total + file.bytes, 0)
type Version = { name: string; rows: Reference[] }
type PoolItem = Blob & { links: number }

export async function scan(root: string) {
  const pool = path.join(root, '.dedup', 'objects')
  const frozen = path.join(root, 'frozen')
  const issues: DedupIssue[] = []
  const versions: Version[] = []
  const owners = new Map<string, string[]>()
  const thin = new Map<string, string[]>()
  const objects = new Map<string, PoolItem>()
  const evidence: unknown[] = [root]
  for (const folder of [root, frozen, pool]) {
    if (await directory(folder, folder !== root)) evidence.push([folder, identity(await fs.lstat(folder, { bigint: true }))])
  }

  // Read all per-version receipts afresh. A missing receipt on a registered
  // version or a pending transaction makes collection unsafe for the whole pool.
  for (const name of await directory(frozen, true) ? (await fs.readdir(frozen)).sort() : []) {
    try {
      const loc = location(root, path.join(frozen, name))
      if (!(await inspectPath(loc.version))?.isDirectory() || !await directory(loc.meta, true)) continue
      if (await inspectPath(loc.pending)) throw new Error('有待恢复的去重事务。')
      const raw = await optional(loc.config)
      const receipt = await optional(loc.refs)
      const config = raw ? parse<FreezeConfig>(raw) : null
      if (config?.StorageMode === 'ThinReference' && config.BaseFreezeRoot) {
        const base = path.basename(config.BaseFreezeRoot)
        if (same(config.BaseFreezeRoot, path.join(frozen, base))) {
          const key = base.toLowerCase()
          thin.set(key, [...thin.get(key) ?? [], name])
        }
      }
      if (config?.StorageMode !== 'Deduplicated' && !receipt) continue
      if (!raw || !receipt || config?.StorageMode !== 'Deduplicated') throw new Error('去重登记与版本配置不一致。')
      checkConfig(loc, raw)
      const rows = readReceipt(loc, receipt, await readRegularFile(loc.baseline))
      versions.push({ name, rows })
      evidence.push([name, sha(raw), sha(receipt)])
      for (const row of rows) {
        if (!owners.has(row.hash)) owners.set(row.hash, [])
        owners.get(row.hash)!.push(name)
      }
    } catch (error) { issues.push({ hash: null, message: detail(error), affected: [name] }) }
  }

  const problem = (hash: string, message: string) => {
    issues.push({ hash, message, affected: [...new Set(owners.get(hash))] })
  }
  for (const { name, rows } of versions) {
    const game = path.join(frozen, name, 'game')
    await batches(rows, async row => {
      try {
        const file = path.join(game, row.file)
        await directory(path.dirname(file))
        const info = await fileInfo(file)
        if (info.id !== row.object || info.bytes !== row.bytes || (info.mode & 0o222)) {
          throw new Error('引用已被替换、大小异常或不再只读。')
        }
      } catch (error) { problem(row.hash, name + ' / ' + row.file + '　' + detail(error)) }
    })
  }

  const files = await directory(pool, true) ? (await fs.readdir(pool)).sort() : []
  const verified = await batches(files, async name => {
    try {
      const [hash, object] = name.split('.')
      const file = objectPath(pool, { hash, object })
      if (path.basename(file) !== name) throw new Error('对象名异常。')
      const info = await verify(file, { hash, bytes: (await fileInfo(file)).bytes }, object)
      if (info.mode & 0o222) problem(hash, '共享对象失去只读保护。')
      if (info.links !== (owners.get(hash)?.length ?? 0) + 1) problem(hash, '实际硬链接数量与已登记引用不符。')
      return { hash, object, info }
    } catch (error) {
      problem(name.split('.')[0], name + '　' + detail(error))
      return null
    }
  })

  let savedBytes = 0
  const free: PoolItem[] = []
  for (const item of verified) {
    if (!item) continue
    const { object, hash, info } = item
    if (objects.has(hash)) problem(hash, '同一摘要存在多个对象。')
    const blob = { object, hash, links: info.links, bytes: info.bytes }
    objects.set(hash, blob)
    savedBytes += Math.max(0, (owners.get(hash)?.length ?? 0) - 1) * info.bytes
    evidence.push([hash, info])
    if (!owners.has(hash) && info.links === 1) free.push(blob)
  }
  const missing = new Set<string>()
  for (const { rows } of versions) for (const row of rows) {
    if (objects.get(row.hash)?.object !== row.object) missing.add(row.hash)
  }
  for (const hash of missing) problem(hash, '共享对象缺失、损坏或文件身份不符。')
  for (const issue of issues) {
    const dependencies = issue.affected.flatMap(name => thin.get(name.toLowerCase()) ?? [])
    issue.affected = [...new Set([...issue.affected, ...dependencies])].sort()
  }
  if (issues.length) free.length = 0
  const report: DedupAudit = {
    root, token: '', objects: files.length, objectBytes: bytes([...objects.values()]),
    references: versions.reduce((total, { rows }) => total + rows.length, 0),
    versions: versions.map(({ name, rows }) => ({ name, files: rows.length, bytes: bytes(rows) })),
    savedBytes, issues, reclaimable: free.length, reclaimableBytes: bytes(free)
  }
  return { report, digest: stamp(evidence), objects, free, pool }
}

export async function collectUnused(state: Awaited<ReturnType<typeof scan>>) {
  if (state.report.issues.length) throw new Error('共享库存在异常，禁止清理。')
  for (const row of state.free) {
    await directory(state.pool)
    const file = objectPath(state.pool, row)
    const info = await verify(file, row, row.object)
    if (info.links !== 1 || info.mode & 0o222) throw new Error('对象状态变化，已停止清理。')
    await fs.unlink(file)
  }
  return { files: state.free.length, bytes: bytes(state.free), message: '已回收无引用的共享对象。' }
}
