import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { InterruptedItem, InterruptedMaintenanceApi } from '../shared/interrupted-maintenance'
import { directory, location, parse, same, stamp } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'
import { maintenanceProof, operationId } from './interrupted-maintenance-proof'
import { planInstall, planThin, type Recovery } from './interrupted-maintenance-files'
import { problem, type Options } from './thin-maintenance-index'

type Candidate = Pick<InterruptedItem, 'kind' | 'path' | 'root'>
type Ticket = { candidate: Candidate; manager: string; proof: string; expires: number }
const join = path.join

async function locate(manager: string) {
  const found: Candidate[] = []
  async function inspect(kind: Candidate['kind'], root: string, file: string) {
    try {
      if (!await directory(path.dirname(file), true) || !await inspectPath(file)) return
    } catch { /* Report inaccessible or redirected paths as manual review. */ }
    found.push({ kind, root, path: file })
  }
  const frozen = join(manager, 'frozen')
  if (await directory(frozen, true)) {
    for (const entry of await fs.readdir(frozen, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const root = join(frozen, entry.name)
      await inspect('mod', root, join(root, 'reports', 'mod-packages', 'pending.json'))
      await inspect('zombie', root, join(root, 'reports', 'zombiebuddy', 'pending.json'))
      await inspect('thin', root, join(root, 'metadata', 'thin-maintenance-pending.json'))
    }
  }
  const thin = join(manager, '.thin-maintenance')
  if (await directory(thin, true)) {
    for (const id of await fs.readdir(thin)) {
      if (operationId.test(id)) await inspect('thin', manager, join(thin, id, 'pending.json'))
    }
  }
  return found
}

async function prepare(options: Options, manager: string, candidate: Candidate) {
  const { root, kind, path: marker } = candidate
  await directory(path.dirname(marker))
  const stat = await inspectPath(marker)
  if (!stat?.isFile() || stat.size > 32n * 1024n * 1024n) throw new Error('操作记录不存在或大小异常。')
  const raw = await readRegularFile(marker)
  let header: { id: string; operation: string }
  try { header = parse(raw) }
  catch { throw new Error('中断记录不完整，请保留操作目录，核对原文件和备份。') }
  if (!header || (kind === 'thin' && typeof header.operation !== 'string')) throw new Error('操作记录缺少编号。')
  const id = kind === 'thin' ? path.basename(header.operation) : kind === 'mod' ? header.operation : header.id
  if (typeof id !== 'string' || !operationId.test(id)) throw new Error('中断记录不完整，请保留操作目录，核对原文件和备份。')
  const retire = await maintenanceProof(options.base, kind, kind === 'thin' ? manager : root, id, raw, false)
  const op = kind === 'thin' ? join(manager, '.thin-maintenance', id) : join(path.dirname(marker), id)
  await directory(op)
  if (!(await readRegularFile(join(op, kind === 'mod' ? 'receipt.json' : 'plan.json'))).equals(raw)) {
    throw new Error('操作记录与备份记录不同，已停止。')
  }
  const plan: Recovery = { root, committed: false, facts: [sha(raw)], markers: [marker], steps: [], affected: [root], description: '' }
  if (kind === 'thin') await planThin(plan, manager, options.base, op, raw)
  else await planInstall(plan, manager, options.base, op, raw, kind === 'mod')
  location(manager, plan.root)
  const versions = await options.versions()
  if (versions.some(v => plan.affected.some(dir => same(v.freezeRoot, dir)) &&
      (v.origin === 'External' || v.managerRoot && !same(v.managerRoot, manager)))) {
    throw new Error('外部版本不能写入。')
  }
  const proof = stamp([plan.root, plan.committed, plan.facts, plan.markers, plan.steps.length])
  return { plan, proof, retire, raw }
}

export function createInterruptedMaintenance(options: Options): InterruptedMaintenanceApi {
  const tickets = new Map<string, Ticket>()
  return {
    async scan() {
      tickets.clear()
      const manager = await options.managerRoot()
      const result: InterruptedItem[] = []
      const seen = new Set<string>()
      for (const candidate of await locate(manager)) {
        if (seen.has(candidate.path)) continue
        try {
          const { plan, proof } = await prepare(options, manager, candidate)
          plan.markers.forEach(file => seen.add(file))
          const token = randomUUID()
          tickets.set(token, { candidate, manager, proof, expires: Date.now() + 600_000 })
          const detail = plan.committed ? '文件和登记均已提交。确认后仅清除未完成标记。'
            : plan.steps.length ? '操作未提交。将撤销已写入的变更，保留操作记录和备份。'
              : '文件和登记与操作前一致。确认后仅清除未完成标记。'
          result.push({ ...candidate, root: plan.root, token, action: plan.steps.length ? 'rollback' : 'finish',
            detail: plan.description + detail })
        } catch (error) {
          result.push({ ...candidate, action: 'manual', detail: problem(error), token: '' })
        }
      }
      return result
    },
    async apply(token, confirmed) {
      const ticket = tickets.get(token)
      tickets.clear()
      if (!ticket || confirmed !== true || ticket.expires <= Date.now()) {
        throw new Error('请重新扫描并确认本次处理。')
      }
      const { candidate, manager } = ticket
      const check = async () => {
        if (await options.managerRoot() !== manager) throw new Error('版本库已切换，请重新扫描。')
        await options.check()
      }
      await check()
      const prepared = await prepare(options, manager, candidate)
      if (prepared.proof !== ticket.proof) throw new Error('扫描后现场已变化，请重新扫描。')
      await check()
      for (const step of prepared.plan.steps) await step()
      const { plan, raw, retire } = await prepare(options, manager, candidate)
      if (plan.steps.length || plan.committed !== prepared.plan.committed || !raw.equals(prepared.raw)
          || stamp(plan.markers) !== stamp(prepared.plan.markers)) throw new Error('复核未通过，已保留现场。')
      await check()
      for (const file of plan.markers) {
        if (!(await readRegularFile(file)).equals(raw)) throw new Error('操作标记已改变，已停止。')
        await fs.unlink(file)
      }
      await retire()
      return prepared.plan.steps.length ? '已回退并核对原文件，操作备份仍保留。' : '已核对并清除中断标记，操作备份仍保留。'
    }
  }
}
