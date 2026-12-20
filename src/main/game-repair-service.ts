import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { GameRepairApi, GameRepairPlan } from '../shared/game-repair'
import { stamp } from './dedup-files'
import { inspectPath } from './incremental-files'
import { gameDonor, gameTarget, listMissing, type GameDonor, type GameRepairOptions, type GameTarget } from './game-repair-scan'
import { publishRepair, readRepair, resumeRepair } from './game-repair-transaction'

type Review = { plan: GameRepairPlan; target?: GameTarget; donor?: GameDonor; recovery?: string; digest?: string }
type Ticket = { token: string; expires: number; expected: string; sourceId: string; digest: string }
const explain = (e: unknown) => e instanceof Error ? e.message : String(e)

async function inspect(options: GameRepairOptions, expected: string, sourceId: string): Promise<Review> {
  const plan: GameRepairPlan = {
    target: expected, mode: 'blocked', reason: '', source: null, version: null, buildId: null, files: 0,
    bytes: 0, sample: [], skipped: 0, warnings: [], token: null
  }
  try {
    const snapshot = await options.snapshot()
    if (!snapshot.managerRoot || snapshot.activeSource === 'Steam' || (!snapshot.config && !expected)) {
      if (expected && expected !== 'Steam') throw new Error('当前版本已切换，请刷新目标。')
      plan.mode = 'full'
      plan.reason = '当前没有可补缺的冻结版。请使用完整迁移创建新副本。'
      return { plan }
    }
    if (snapshot.config?.FreezeRoot !== expected) throw new Error('当前版本已切换或无法识别。')
    if (snapshot.config.StorageMode === 'ThinReference' || snapshot.config.StorageMode === 'Deduplicated') {
      plan.mode = 'full'
      plan.reason = '当前游戏资源存在共享引用。请先恢复独立副本，或从健康来源创建新版本。'
      return { plan }
    }
    const versions = await options.versions()
    const target = await gameTarget(snapshot, versions, expected)
    plan.version = target.version
    plan.buildId = target.buildId
    plan.skipped = target.skipped
    if (await inspectPath(target.pending)) {
      const saved = await readRepair(target)
      plan.mode = 'recover'
      plan.reason = '发现中断事务。已核对暂存文件、文件归属和原始 SHA-256，可继续完成补缺。'
      plan.files = saved.tx.rows.length
      plan.bytes = saved.tx.rows.reduce((n, row) => n + row.bytes, 0)
      plan.sample = saved.tx.rows.slice(0, 50).map(r => r.file)
      return { plan, target, recovery: saved.digest, digest: stamp([target.digest, saved.digest]) }
    }
    const { missing, sizeDrift } = await listMissing(target)
    plan.files = missing.length
    plan.bytes = missing.reduce((n, row) => n + row.bytes, 0)
    plan.sample = missing.slice(0, 50).map(row => row.file)
    if (sizeDrift) plan.warnings.push('已有 ' + sizeDrift + ' 个文件大小发生变化，将原样保留。请另做完整性检查。')
    if (!missing.length) {
      plan.mode = 'complete'
      plan.reason = '游戏基线中可补缺的文件均已存在。快扫只检查路径、大小和核心指纹。'
      return { plan }
    }
    if (!Number.isSafeInteger(plan.bytes)) throw new Error('缺失文件总大小异常。')
    const space = await fs.statfs(target.game, { bigint: true })
    if (BigInt(plan.bytes) + 64n * 1024n * 1024n > space.bavail * space.bsize) throw new Error('磁盘空间不足，暂存后需留出 64 MiB。')
    let donor: GameDonor
    try {
      donor = await gameDonor(options, versions, sourceId, target, missing)
    } catch (error) {
      plan.mode = 'full'
      plan.reason = '无法使用所选来源补缺。' + explain(error) + ' 请更换相同构建的来源，或另建完整版本。'
      return { plan }
    }
    plan.mode = 'increment'
    plan.source = donor.game
    plan.reason = '来源版本、Build ID、游戏核心和待补文件的 SHA-256 均已核对。只写入缺失文件。'
    return { plan, target, donor, digest: stamp([target.digest, donor.digest, sizeDrift]) }
  } catch (error) {
    plan.mode = 'blocked'
    plan.reason = explain(error)
    return { plan }
  }
}

export function createGameRepair(options: GameRepairOptions): GameRepairApi {
  let ticket: Ticket | undefined
  return {
    async preview(expected, sourceId) {
      ticket = undefined
      if (typeof expected !== 'string' || typeof sourceId !== 'string') throw new Error('目标或来源无效。')
      const { plan, digest } = await inspect(options, expected, sourceId)
      if (digest) {
        const token = randomUUID()
        ticket = { token, expected, sourceId, digest, expires: Date.now() + 600_000 }
        plan.token = token
      }
      return plan
    },
    async apply(expected, token, confirmed) {
      const request = ticket
      ticket = undefined
      if (!request || request.token !== token || request.expected !== expected || confirmed !== true || Date.now() > request.expires) {
        throw new Error('请重新预览并明确确认本次补缺。')
      }
      await options.check()
      const { plan, digest, target, donor, recovery } = await inspect(options, expected, request.sourceId)
      if (request.digest !== digest || !target || (!donor && !recovery)) {
        throw new Error('版本、缺失文件或来源已变化，请重新预览。' + plan.reason)
      }
      const check = async () => {
        await options.check()
        const current = await gameTarget(await options.snapshot(), await options.versions(), expected)
        if (current.digest !== target.digest) throw new Error('目标版本或基线已变化。')
      }
      const report = recovery ? await resumeRepair(target, recovery, check) : await publishRepair(target, donor!, check)
      return { files: plan.files, bytes: plan.bytes, report, message: recovery ? '已完成中断的游戏补缺。' : '游戏补缺完成，已复核新增文件的 SHA-256。' }
    }
  }
}
