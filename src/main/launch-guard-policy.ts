import type { WorldRef } from '../shared/world-library'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { checkedDirectory, inspectPath, readRegularFile } from './incremental-files'
import { watchScan } from './scan-activity'

import type { LaunchGuardApi, LaunchGuardFinding, LaunchGuardReport, ScanStatus } from '../shared/launch-guard'
import type { ActionResult, CompatibilityReport, IntegrityReport, ModLoadoutMutationResult } from '../shared/types'

const rank = { blocker: 0, warning: 1, unknown: 2 }

// The game itself can reset an enabled default list on an uninitialised
// 42.23 cache. Do not synthesise its marker or modify any baseline files.
export async function defaultListWarning(cache: string, version: string): Promise<LaunchGuardFinding | undefined> {
  if (!/^42\.23(?:\.0)?$/.test(version)) return
  const mods = path.join(cache, 'mods')
  try {
    if (!await checkedDirectory(mods, true)) return
    if ((await inspectPath(path.join(mods, 'reset-mods-42_00.txt')))?.isFile()) return
    const file = path.join(mods, 'default.txt')
    const info = await inspectPath(file)
    if (!info) return
    if (!info.isFile() || info.size > 1024n ** 2n) throw Error()
    const list = (await readRegularFile(file)).toString('utf8').replace(/^\uFEFF/, '')
    if (!/^[ \t]*mods?[ \t]*=[ \t]*[^\s,;{}]/im.test(list)) return
    return { severity: 'warning', category: 'launch', modIds: [],
      title: '首次启动可能重置默认 MOD 清单',
      summary: '此版缓存缺少 42.23 的初始化标记。游戏可能清空 default.txt，导致下次检查发现清单变化。',
      action: '请先在游戏目录外备份 cache/mods/default.txt。到主菜单核对启用项，发现变化时先退出并检查基线。' }
  } catch {
    return { severity: 'unknown', category: 'launch', modIds: [],
      title: '无法核对默认 MOD 清单的初始化状态', summary: '无法安全读取缓存标记或默认清单。',
      action: '请检查 cache/mods 下的文件权限和目录链接，首次启动前备份 default.txt。' }
  }
}

export const collectGuardFindings = (
  integrity: Pick<IntegrityReport, 'findings'>,
  compatibility: Pick<CompatibilityReport, 'issues' | 'analysisContext'>,
  additional: LaunchGuardFinding[] = [],
  args: readonly string[] = []
): LaunchGuardFinding[] => {
  const findings = [...additional]
  const context = compatibility.analysisContext
  if (context?.kind === 'save' && context.modIds.includes('Crossed') && args.some(arg => /^-nosound$/i.test(arg))) {
    findings.push({
      severity: 'warning', category: 'launch', modIds: ['Crossed'],
      title: 'Project Crossed 可能无法继续读档',
      summary: '该存档启用了 Crossed。42.23 实测使用 -nosound 时菜单音频回调报错，未能进入世界。',
      action: '建议先在副本移除 -nosound，改用游戏内静音。未自动更改启动参数。'
    })
  }
  for (const { severity, category, title, summary, action } of integrity.findings) {
    if (severity !== 'pass') findings.push({ severity, category, title, summary, action, modIds: [] })
  }
  for (const { severity, category, title, summary, action, modIds, appliesToScope } of compatibility.issues) {
    if (!appliesToScope || severity === 'pass') continue
    // Installed files alone cannot establish that two MODs will actually be used together.
    const unbound = !compatibility.analysisContext && severity === 'blocker' && category !== 'identity'
    findings.push({
      severity: unbound ? 'unknown' : severity, category, title,
      summary: unbound ? '未选定启用清单，仅发现安装项风险。' + summary : summary, action, modIds
    })
  }
  return findings.sort((a, b) => rank[a.severity] - rank[b.severity])
}

type Prepare = (assertCurrent: () => void) => Promise<void>
type Inspection<T> = {
  report: Omit<LaunchGuardReport, 'token' | 'canLaunch' | 'requiresAcknowledgement'>
  fingerprint: string
  target: T
  prepare?: Prepare
}

type Ticket = { generation: number; token: string; fingerprint: string; contextPath?: string; resume?: WorldRef; allowed: boolean; acknowledge: boolean; repairToken: string | null; prepare?: Prepare }

// One review per window. Consume it before any asynchronous work, even if the
// user tries to launch twice or switches views during the second scan.
export const createGuard = <T>(
  inspect: (contextPath?: string, resume?: WorldRef) => Promise<Inspection<T>>,
  launch: (current: Inspection<T>, recheck: () => Promise<Inspection<T>>) => Promise<ActionResult>,
  repair: (current: Inspection<T>, repairToken: string) => Promise<ModLoadoutMutationResult>,
  status?: (value: ScanStatus | null) => void
): LaunchGuardApi => {
  let running: { id: string; controller: AbortController } | undefined
  // Late IPC cannot cancel a subsequent pass, Steam preparation, a repair or dispatch.
  const run = async (path?: string, world?: WorldRef) => {
    const current = { id: randomUUID(), controller: new AbortController() }
    running = current
    try {
      return await watchScan(() => inspect(path, world), {
        id: current.id, signal: current.controller.signal,
        notify: value => { if (running === current) status?.(value) }
      })
    } finally {
      if (running === current) {
        running = undefined
        try { status?.(null) } catch { /* UI closed */ }
      }
    }
  }
  let active: Ticket | undefined
  let generation = 0
  const consume = (token: string) => {
    if (!active || token !== active.token) throw new Error('启动预览已失效，请重新检查。')
    const review = active
    active = undefined
    return review
  }
  const verify = async (review: Ticket) => {
    const current = await run(review.contextPath, review.resume)
    if (generation !== review.generation || current.fingerprint !== review.fingerprint) {
      throw new Error('游戏版本、存档清单或 MOD 内容在预览后发生变化，请重新检查。')
    }
    return current
  }
  return {
    cancelScan: async id => {
      if (!running || running.id !== id || running.controller.signal.aborted) return false
      running.controller.abort()
      return true
    },
    inspect: async (contextPath, resume) => {
      active = undefined
      const request = ++generation
      if (contextPath !== undefined && (typeof contextPath !== 'string' || !contextPath)) throw new Error('请选择有效的检查范围。')
      if (resume !== undefined && (!contextPath || !resume || typeof resume.key !== 'string' || typeof resume.revision !== 'string')) {
        throw new Error('继续游戏需要指定世界及版本。')
      }
      const selection = resume && { key: resume.key, revision: resume.revision }
      const { report, fingerprint, prepare } = await run(contextPath, selection)
      if (request !== generation) throw new Error('检查范围已切换。')
      const token = randomUUID()
      const allowed = !report.findings.some(f => f.severity === 'blocker')
      const acknowledge = report.findings.some(f => f.severity !== 'blocker')
      active = { generation, token, fingerprint, contextPath, resume: selection, allowed, acknowledge, repairToken: report.repair?.previewToken ?? null,
        prepare: allowed && report.source === 'Frozen' ? prepare : undefined }
      return { ...report, token, canLaunch: allowed, requiresAcknowledgement: acknowledge }
    },
    launch: async (token, acknowledged) => {
      const review = consume(token)
      if (!review.allowed) throw new Error('仍有阻断项，请先处理并复检。')
      if (review.acknowledge && acknowledged !== true) throw new Error('请先核对警告和待验证项。')
      // A cold Steam start can update files. Do the fresh inspection once
      // after login, never use the reviewed target to dispatch the game.
      if (review.prepare) {
        const assertCurrent = () => {
          if (generation !== review.generation) throw new Error('检查范围已切换，已取消本次启动。')
        }
        await review.prepare(assertCurrent)
        assertCurrent()
      }
      const recheck = async () => {
        const current = await verify(review)
        if (current.report.findings.some(f => f.severity === 'blocker')) throw new Error('复检发现阻断项，已取消启动。')
        return current
      }
      return launch(await recheck(), recheck)
    },
    repair: async token => {
      const review = consume(token)
      if (!review.repairToken) throw new Error('本次检查没有可执行的清单修复。')
      const current = await verify(review)
      if (current.report.repair?.previewToken !== review.repairToken) throw new Error('修复范围发生变化，请重新预览。')
      return repair(current, review.repairToken)
    }
  }
}
