import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { DedupApi, DedupPlan } from '../shared/dedup'
import { collectUnused, detail, scan } from './dedup-audit'
import { batches, checkConfig, directory, identity, location, optional, readBaseline, readReceipt, same,
  stamp, verify, type Location, type Resource } from './dedup-files'
import { configChanges, convert, readJournal, resume, type Change, type Row } from './dedup-transaction'
import { assertPackagesSettled, inspectPath, readRegularFile, sha } from './incremental-files'

type Source = { managerRoot: () => Promise<string>; check: () => Promise<void> }
type Prepared = { plan: DedupPlan; digest: string; change?: Change; journal?: Awaited<ReturnType<typeof readJournal>> }

export async function assertDedupSettled(freezeRoot: string) {
  const meta = path.join(freezeRoot, 'metadata')
  if (await directory(meta, true) && await inspectPath(path.join(meta, 'dedup-pending.json'))) {
    throw new Error('有未完成的去重事务。请先在去重仓库中恢复版本。')
  }
}

async function prepare(loc: Location): Promise<Prepared> {
  const directories: string[] = []
  for (const folder of [loc.root, loc.version, loc.game, path.join(loc.version, 'cache'), loc.meta, path.dirname(loc.baseline)]) {
    await directory(folder)
    directories.push(identity(await fs.lstat(folder, { bigint: true })))
  }
  await assertPackagesSettled(loc.version)
  const raw = await readRegularFile(loc.config)
  const config = checkConfig(loc, raw)
  const operation = config.StorageMode === 'Deduplicated' ? 'detach' : 'deduplicate'
  const space = await fs.statfs(loc.version)
  const plan: DedupPlan = {
    token: '', target: loc.version, action: operation, files: 0, bytes: 0, savedBytes: 0, requiredBytes: 0,
    availableBytes: space.bsize * space.bavail, blockers: [], warnings: []
  }
  const pending = await optional(loc.pending)
  if (pending) {
    const journal = await readJournal(loc, pending)
    plan.action = 'recover'
    plan.files = journal.rows.length
    plan.bytes = journal.rows.reduce((total, row) => total + row.bytes, 0)
    plan.warnings.push(journal.phase === 'published'
      ? '文件已切换。将完成版本登记并清理临时文件。' : '文件切换中断。将回退本次操作并保留原版本。')
    return { plan, journal, digest: stamp([loc.version, directories, sha(raw), sha(pending)]) }
  }

  try {
    const baseline = await readRegularFile(loc.baseline)
    const resourceMap = readBaseline(baseline)
    const old = await optional(loc.refs)
    if ((operation === 'detach') !== Boolean(old)) throw new Error('去重登记与配置不符，请先检查仓库。')
    const pool = await scan(loc.root)
    if (pool.report.issues.length) throw new Error('共享仓库存在异常，暂停转换。' + pool.report.issues[0].message)
    const existing = old ? readReceipt(loc, old, baseline) : []
    const resources: Resource[] = old ? existing : [...resourceMap.values()]
    const stats = await batches(resources, async (entry, i) => {
      const file = path.join(loc.game, entry.file)
      await directory(path.dirname(file))
      const info = await verify(file, entry, existing[i]?.object)
      if (!old && info.links !== 1) throw new Error('不接管已有硬链接。' + entry.file)
      return info
    })
    // NTFS permits up to 1024 names for a file. Leave headroom and retain
    // excess duplicates as independent files without failing a large library.
    const rows: Row[] = []
    for (const [i, entry] of resources.entries()) {
      const info = stats[i]
      if (old) {
        rows.push({ ...existing[i], from: info.id, to: '' })
      } else {
        const blob = pool.objects.get(entry.hash)
        if (blob && blob.links >= 1000) continue
        const object = blob?.object ?? info.id
        if (blob) plan.savedBytes += info.bytes
        rows.push({ ...entry, object, mode: info.mode, from: info.id, to: object })
        pool.objects.set(entry.hash, { hash: entry.hash, object, links: (blob?.links ?? 1) + 1, bytes: info.bytes })
      }
      plan.bytes += info.bytes
    }
    plan.files = rows.length
    if (rows.length < resources.length) plan.warnings.push('已跳过接近硬链接数量上限的文件。')
    if (operation === 'deduplicate') plan.warnings.push('仅共享通过校验的只读游戏资源。强制改写会影响所有引用版本，请先独立化。')
    else plan.warnings.push('将复制共享资源并恢复原权限。无引用的对象需另行检查、回收。')
    if (!rows.length) plan.blockers.push('没有可转换的静态游戏文件。')
    const change: Change = { operation, rows, baseline: sha(baseline), ...await configChanges(loc, raw, operation) }
    plan.requiredBytes = 8 * 1024 * 1024 + 4 * Buffer.byteLength(JSON.stringify(change)) + (old ? plan.bytes : 0)
    if (plan.availableBytes < plan.requiredBytes) plan.blockers.push('可用空间不足，已包含事务登记与暂存副本所需的空间。')
    return { plan, change, digest: stamp([loc.version, directories, pool.digest, stats, change]) }
  } catch (error) {
    plan.blockers.push(detail(error))
    return { plan, digest: '' }
  }
}

async function execute(loc: Location, prepared: Prepared, check: () => Promise<void>) {
  const { plan, change, journal } = prepared
  if (plan.blockers.length) throw new Error(plan.blockers.join('\n'))
  await check()
  if (journal) {
    if (stamp(await readJournal(loc, await readRegularFile(loc.pending))) !== stamp(journal)) {
      throw new Error('事务记录已变化，请重新预览。')
    }
    await resume(loc, journal)
  } else if (change) await convert(loc, change, check)
  else throw new Error('没有有效的去重操作。')
  const message = journal ? '已恢复去重事务。' : plan.action === 'detach' ? '已恢复为独立的完整副本。' : '已接入只读共享仓库。'
  return { message, files: plan.files, bytes: plan.bytes }
}

/** Called only after a complete migration has been committed, before activation. */
export async function deduplicateNewCopy(managerRoot: string, freezeRoot: string, check: () => Promise<void>) {
  const loc = location(managerRoot, freezeRoot)
  const prepared = await prepare(loc)
  if (prepared.plan.action !== 'deduplicate') throw new Error('新副本不处于可去重的完整复制状态。')
  return execute(loc, prepared, check)
}

export function createDedupManager(source: Source): DedupApi {
  let preview: { token: string; digest: string } | null = null
  let collection: { token: string; digest: string } | null = null
  const check = async (root: string) => {
    await source.check()
    if (!same(await source.managerRoot(), root)) throw new Error('当前版本库已变化，请重新预览。')
  }
  async function apply(target: string, token: string, recover: boolean) {
    const prior = preview
    preview = null
    if (!prior || token !== prior.token) throw new Error('请重新预览去重操作。')
    const loc = location(await source.managerRoot(), target)
    await check(loc.root)
    const prepared = await prepare(loc)
    if (prepared.digest !== prior.digest || Boolean(prepared.journal) !== recover) {
      throw new Error('文件、配置或仓库在预览后发生变化，请重新检查。')
    }
    return execute(loc, prepared, () => check(loc.root))
  }
  return {
    async inspect(target) {
      preview = null
      const { plan, digest } = await prepare(location(await source.managerRoot(), target))
      if (!plan.blockers.length) preview = { token: plan.token = randomUUID(), digest }
      return plan
    },
    apply: (target, token) => apply(target, token, false),
    recover: (target, token) => apply(target, token, true),
    async audit() {
      collection = null
      const { digest, report } = await scan(await source.managerRoot())
      if (!report.issues.length && report.reclaimable) collection = { token: report.token = randomUUID(), digest }
      return report
    },
    async collect(token) {
      const prior = collection
      collection = null
      if (!prior || token !== prior.token) throw new Error('请重新检查共享仓库。')
      const root = await source.managerRoot()
      await check(root)
      const state = await scan(root)
      if (state.digest !== prior.digest) throw new Error('共享对象或引用在检查后发生变化，已停止清理。')
      await check(root)
      return collectUnused(state)
    }
  }
}
