import { randomUUID } from 'node:crypto'
import type { ModRepairApi, ModRepairRequest } from '../shared/mod-repair'
import { resolveTarget } from './incremental-service'
import { inspectMods, planChanges } from './mod-repair-scan'
import { suggestRepair } from './mod-repair-advice'
import type { RepairServices } from './mod-repair-sources'
import { commitRepair, lastRepair, reverseRepair } from './mod-repair-transaction'

export function createModRepair(services: RepairServices): ModRepairApi {
  let preview: { key: string; token: string; request: ModRepairRequest } | undefined
  async function active(expected: string, allowPending = false) {
    const input = await services.target(expected)
    const target = await resolveTarget(input, allowPending)
    return { input, target }
  }
  // A preview authorizes just the selected opaque issue/source ids. Resolve
  // managed paths and re-hash the requested content from scratch on apply.
  async function prepare(expected: string, request: ModRepairRequest) {
    const { input, target } = await active(expected)
    const state = await inspectMods(services, input, target, request.options)
    const result = planChanges(state, request)
    if (!result.preview.blockers.length) {
      try {
        await services.checkThin(input, result.changes.map(item => item.name))
      } catch (error) {
        result.preview.blockers.push(error instanceof Error ? error.message : String(error))
      }
    }
    return { input, target, state, result }
  }
  async function reverse(expected: string, id: string, recover: boolean) {
    preview = undefined
    await services.check()
    const { input, target } = await active(expected, recover)
    const receipt = await reverseRepair(services, input, target, id, recover)
    const warning = await services.after(input)
    return { receipt, message: recover ? '已恢复至中断操作前的 MOD 目录和基线。' : '已撤销最近一批修复，原始目录和基线已恢复。', warning }
  }
  return {
    async scan(expected, options) {
      const { input, target } = await active(expected, true)
      const last = await lastRepair(target)
      if (last?.status === 'pending') return {
        revision: '', contexts: [], issues: [], last, warnings: ['检测到未完成的修复，请先恢复。']
      }
      const state = await inspectMods(services, input, target, options)
      return { ...state.scan, last, advice: suggestRepair(state, options) }
    },
    async preview(expected, request) {
      preview = undefined
      const { target, result } = await prepare(expected, request)
      if (result.preview.blockers.length) return { ...result.preview, token: null }
      const token = randomUUID()
      preview = { key: target.key, token, request: structuredClone(request) }
      return { ...result.preview, token }
    },
    async apply(expected, token, confirmed) {
      if (confirmed !== true) throw new Error('请先确认修复预览。')
      const saved = preview
      preview = undefined
      if (!saved || saved.token !== token) throw new Error('修复预览已失效，请重新预览。')
      await services.check()
      const { input, target, state, result } = await prepare(expected, saved.request)
      if (target.key !== saved.key || result.preview.blockers.length) throw new Error('修复条件已变化，请重新预览。')
      const receipt = await commitRepair(services, input, target, result.changes, state.before, state.ledger)
      const warning = await services.after(input)
      return { receipt, message: '已修复并核验 ' + receipt.directories.length + ' 个 MOD，未改动启用清单或订阅。', warning }
    },
    undo: (expected, id) => reverse(expected, id, false),
    recover: (expected, id) => reverse(expected, id, true)
  }
}
