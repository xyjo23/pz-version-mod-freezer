import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'

import { app } from 'electron'

import type { GuardStage, LaunchGuardFinding, LaunchGuardReport } from '../shared/launch-guard'
import type { CompatibilityContext, CompatibilityReport, LauncherSnapshot, ModLoadoutPlan, SteamInstallation } from '../shared/types'
import { analyzeLaunchCompatibility } from './compatibility-service'
import { agentLaunch } from './experimental-agents'
import { assertServerSettled } from './server-management'
import { assertDedupSettled } from './dedup-service'
import { assertPackagesSettled } from './incremental-files'
import { analyzeIntegrity } from './integrity-service'
import { ScanDigests } from './scan-digests'
import { assertScanActive, scanProgress } from './scan-activity'
import { runtimeLaunchArguments } from './runtime-settings'
import { frozenModLaunch } from './launch-arguments'
import { probeVram } from './vram-probe'
import { collectGuardFindings, createGuard, defaultListWarning } from './launch-guard-policy'
import { assertGameIdle, isGameRunning } from './launch-guard-process'
import { listProcessIds } from './launch-monitor'
import { buildModLoadoutPreview, commitVerifiedModLoadout } from './mod-profile-service'
import { assertPathWithin } from './safe-write'
import { ensureSteamClientRunning, startSteam } from './steam-client'
import { detectSteamClientPath, detectSteamInstallation } from './steam-service'
import { dispatchCheckedLaunch, getSnapshot, listVersionsReadOnly, type CheckedLaunch } from './vault-service'
import type { WorldRef } from '../shared/world-library'
import { armWorldContinue, assertResumeSlotClear, type WorldIntent } from './world-continue'
import { resolveContinuation } from './world-library'

const production = {
  steam: detectSteamInstallation,
  client: detectSteamClientPath,
  prepareSteam: async (root: string, beforeStart: () => Promise<void>) => {
    await ensureSteamClientRunning(root, {
      start: async executable => {
        await beforeStart()
        await startSteam(executable)
      }
    })
  },
  processes: listProcessIds,
  start: dispatchCheckedLaunch,
  integrity: analyzeIntegrity,
  compatibility: analyzeLaunchCompatibility
}
// Older injected runtimes must never fall through to the real Steam client.
type Runtime = Omit<typeof production, 'client' | 'prepareSteam'> & Partial<Pick<typeof production, 'client' | 'prepareSteam'>>
type LaunchSteam = Pick<SteamInstallation, 'steamPath'> & Partial<SteamInstallation>
const launchSteam = async (runtime: Runtime, source: LauncherSnapshot['activeSource']): Promise<LaunchSteam> =>
  source === 'Frozen' && runtime.client ? { steamPath: await runtime.client() } : runtime.steam()
type Review = Omit<LaunchGuardReport, 'token' | 'canLaunch' | 'requiresAcknowledgement'>
type Target = {
  launch: CheckedLaunch; identity: string; contextDigest: string | null; jarSha256: string | null
  resume?: { ref: WorldRef; intent: WorldIntent }
}

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fileDigest = async (file: string) => {
  const meta = await fs.lstat(file)
  if (!meta.isFile() || meta.isSymbolicLink()) throw new Error('文件缺失或包含路径重定向。')
  const digest = createHash('sha256')
  for await (const data of createReadStream(file)) digest.update(data)
  return digest.digest('hex')
}

const contextDigest = async (cache: string, context: CompatibilityContext | null) => {
  if (!context) return null
  await assertPathWithin(cache, context.path, '所选清单不属于当前版本')
  return fileDigest(context.path)
}

const sourceIdentity = async (snapshot: LauncherSnapshot, steam: LaunchSteam, executable: string) => {
  const frozen = snapshot.activeSource === 'Frozen'
  return fingerprint({
    source: snapshot.activeSource, root: snapshot.managerRoot,
    frozen: frozen ? snapshot.config : undefined, healthy: snapshot.isHealthy,
    client: steam.steamPath,
    original: frozen ? undefined : [steam.executablePath, steam.cachePath, steam.gameJarSha256, steam.buildId, steam.workshopPath],
    executable: await fileDigest(executable)
  })
}

const explanation = (severity: LaunchGuardFinding['severity'], category: string, title: string, summary: string, action: string): LaunchGuardFinding =>
  ({ severity, category, title, summary, action, modIds: [] })

const prepareRepair = async (report: CompatibilityReport, findings: LaunchGuardFinding[]): Promise<ModLoadoutPlan | null> => {
  const context = report.analysisContext
  if (!context || !context.modIds.length) return null
  try {
    const plan = await buildModLoadoutPreview(report, context.path, context.modIds)
    if (plan.status === 'blocked') {
      // The planner has stricter write requirements than static analysis. A
      // refusal to edit isn't by itself evidence that the game cannot start.
      if (plan.blockers.length) findings.push(explanation('unknown', 'load-order', '无法安全自动调整清单', plan.blockers.join(' '), '请在 MOD 中心检查来源和依赖。'))
      return null
    }
    if (plan.status !== 'different' || !plan.canApply || !plan.previewToken || plan.removedModIds.length) return null
    if ((await fs.lstat(context.path)).nlink !== 1) throw new Error('目标清单存在其他文件链接。')
    findings.push(explanation('warning', 'load-order', '有可预览的清单调整', '可补入已安装的依赖并按声明排序。不会自动停用、下载或订阅 MOD。', '先核对目标和调整内容，再单独确认应用。'))
    return plan
  } catch (error) {
    findings.push(explanation('unknown', 'load-order', '无法生成清单修复预览', error instanceof Error ? error.message : String(error), '请在 MOD 中心核对目标清单。'))
    return null
  }
}

async function resumeIntent(ref: WorldRef, snapshot: LauncherSnapshot, context: CompatibilityContext | null) {
  const config = snapshot.config
  if (!config || snapshot.activeSource !== 'Frozen' || context?.kind !== 'save') throw new Error('当前检查范围不能继续单人世界。')
  const intent = await resolveContinuation(app.getPath('userData'), await listVersionsReadOnly(), ref, config.FreezeRoot, context.path)
  if (path.relative(config.GamePath, intent.game) || path.relative(config.CachePath, intent.cache)) throw new Error('世界与当前版本的游戏目录不符。')
  return intent
}

type Progress = (stage: GuardStage) => void
const inspect = async (runtime: Runtime, contextPath?: string, resume?: WorldRef, progress?: Progress) => {
  const began = performance.now()
  const phase = (stage: 'identity' | 'integrity' | 'compatibility' | 'review') => {
    assertScanActive()
    scanProgress(stage)
    progress?.(stage)
  }
  phase('identity')
  const snapshot = await getSnapshot()
  const source = snapshot.activeSource
  const config = source === 'Frozen' ? snapshot.config : null
  const base: Review = {
    source, sourceLabel: config?.DisplayName || (source === 'Frozen' ? '当前冻结版' : 'Steam 原版'),
    scopeLabel: '未完成检查', checkedAt: new Date().toISOString(),
    version: config?.Version ?? '未知', buildId: config?.BuildID ?? '未知',
    context: null, contexts: [], checkedFiles: 0, installedMods: 0, findings: [], repair: null,
    integrityPath: null, compatibilityPath: null
  }
  const block = (title: string, summary: string, action: string) => ({
    report: { ...base, findings: [explanation('blocker', 'launch', title, summary, action)] },
    target: null, fingerprint: ''
  })
  if (await isGameRunning(runtime.processes)) return block('游戏已在运行', '检测到已有游戏进程或尚未结束的会话。', '退出游戏并等到保存完成，再重新检查。')
  if (source === 'Frozen' && (!snapshot.isHealthy || !config)) return block('冻结版不可用', snapshot.issue ?? '缺少有效的冻结版配置。', '请检查路径、隔离状态和基础版引用。')
  if (config) {
    try { await assertResumeSlotClear(config.GamePath) }
    catch (error) { return block('游戏菜单脚本需要核对', String(error), '请检查游戏目录，确认旧的读档指令已清除。') }
    try {
      await assertDedupSettled(config.FreezeRoot)
      if (config.StorageMode === 'ThinReference' && config.BaseFreezeRoot) await assertDedupSettled(config.BaseFreezeRoot)
    } catch (error) { return block('去重状态无法确认', String(error), '请在维护工具的去重仓库检查并恢复对应版本。') }
    try { await assertServerSettled(config) }
    catch (error) { return block('服务器配置状态无法确认', String(error), '请在服务器管理中核对并恢复上次变更。') }
    try {
      await assertPackagesSettled(config.FreezeRoot)
      if (config.StorageMode === 'ThinReference' && config.BaseFreezeRoot) await assertPackagesSettled(config.BaseFreezeRoot)
    }
    catch (error) { return block('MOD 安装状态无法确认', String(error), '先核对上次安装的文件和基线，再重新检查。') }
  }
  const steam = await launchSteam(runtime, source)
  if (!steam.steamPath) return block('缺少 Steam 客户端', '冻结版也需要使用 Steam 身份启动。', '请确认客户端安装位置。')
  if (source === 'Steam' && !steam.detected) return block('Steam 原版不可用', steam.issue ?? '未检测到完整安装。', '请检查 Steam 游戏库。')
  const executable = config ? path.join(config.GamePath, 'ProjectZomboid64.exe') : steam.executablePath
  const cachePath = config?.CachePath ?? steam.cachePath
  if (!executable || !cachePath) return block('缺少游戏路径', '游戏程序或缓存路径无法确认。', '请重新登记该版本。')
  let identity: string
  try {
    identity = await sourceIdentity(snapshot, steam, executable)
  } catch {
    return block('无法读取游戏程序', executable, '请核对目标路径及文件权限。')
  }

  const integrityStart = performance.now()
  phase('integrity')
  // Fresh for every pass, including the check after a delayed Steam start.
  const scan = new ScanDigests()
  const integrity = await runtime.integrity({ submitSteamValidation: false }, scan)
  const catalogStart = performance.now()
  phase('compatibility')
  const { report, contexts } = await runtime.compatibility(contextPath, scan)
  const reviewStart = performance.now()
  phase('review')
  if (integrity.source !== source || report.source !== source) throw new Error('分析期间当前版本已切换，请重新检查。')
  const context = report.analysisContext
  const digest = await contextDigest(cachePath, context)
  const { version, buildId, revision, jarSha256 } = report.identity
  const issues: LaunchGuardFinding[] = []
  if (config) {
    const registeredHash = config.GameJarSHA256 || config.BaseGameJarSHA256
    const registeredRevision = config.Revision || config.BaseRevision
    const wrongVersion = report.identity.source === 'binary' && /^\d+\.\d+\.\d+$/.test(config.Version ?? '') && version !== config.Version
    if (wrongVersion || (registeredHash && jarSha256 && registeredHash.toLowerCase() !== jarSha256.toLowerCase()) ||
        (registeredRevision && revision && registeredRevision !== 'unknown' && registeredRevision !== revision)) {
      issues.push(explanation('blocker', 'identity', '冻结版游戏身份已经改变', '游戏版本、核心摘要或 revision 与冻结时登记的身份不一致。', '请恢复可信副本，再执行完整性校验。'))
    }
  }
  if (!jarSha256) issues.push(explanation('blocker', 'identity', '游戏核心缺失或无法读取', '无法读取 projectzomboid.jar。', '请先恢复可读的游戏核心。'))
  const repair = !issues.length && integrity.verdict !== 'blocker' ? await prepareRepair(report, issues) : null
  if (repair && digest?.toUpperCase() !== repair.sourceFileSha256) throw new Error('扫描期间清单发生变化，请重新检查。')
  let agents: CheckedLaunch['agents'] = null
  if (config) {
    try {
      agents = await agentLaunch(app.getPath('userData'), config)
      if (agents) issues.push(explanation('warning', 'agents', '实验性 Java Agent 已启用',
        agents.names.join('、'), '将随本次游戏进程执行。请核对文件来源，或先到设置中的实验插件停用。'))
    } catch (error) {
      return block('无法验证 Java Agent', String(error), '请停用或移除异常插件后再启动。')
    }
  }
  let args: string[] = []
  let localModsOnly = false
  if (config) {
    try {
      const runtimeArgs = await runtimeLaunchArguments(app.getPath('userData'), config)
      const prepared = frozenModLaunch(runtimeArgs, config.CachePath)
      args = prepared.args
      localModsOnly = prepared.localModsOnly
      if (resume && !localModsOnly) return block('单人世界与联机参数冲突', '无法限定此世界的 MOD 来源。', '请检查冻结版的联机启动参数。')
    } catch (error) { return block('无法应用启动设置', String(error), '请核对启动参数和 Java 内存设置。') }
  }
  if (config) {
    const warning = await defaultListWarning(cachePath, version)
    if (warning) issues.push(warning)
  }
  const findings = collectGuardFindings(integrity, report, issues, args)
  const review: Review = {
    vram: await probeVram().catch(() => null),
    ...base, sourceLabel: report.sourceLabel, scopeLabel: report.scopeLabel, version, buildId,
    checkedAt: new Date().toISOString(), checkedFiles: integrity.summary.checkedFiles, installedMods: report.summary.installedMods,
    context, contexts, localModsOnly, findings, repair, integrityPath: integrity.reportPath, compatibilityPath: report.reportPath
  }
  const launch: CheckedLaunch = {
    agents, source, executable, steamPath: steam.steamPath, expectedVersion: version, expectedBuildId: buildId,
    cachePath, args,
    reportRoot: config ? path.join(config.ReportPath, 'launch') : path.join(snapshot.managerRoot ?? app.getPath('userData'), 'reports', 'launch'),
    session: {
      directory: path.join(app.getPath('userData'), 'game-sessions'), context: context?.kind ?? 'installed', monitorVram: true,
      contextPath: context?.path, modIds: context?.modIds ?? [],
      installedIds: report.mods.flatMap(mod => mod.modId ? [mod.modId] : [])
    }
  }
  const target: Target = { launch, identity, contextDigest: digest, jarSha256 }
  if (resume) {
    const intent = await resumeIntent(resume, snapshot, context)
    target.resume = { ref: resume, intent }
    review.resume = path.relative(path.join(intent.cache, 'Saves'), path.dirname(intent.context)).split(path.sep).join(' / ')
  }
  // Exclude timestamps, diagnostic log tails and report locations. The logical
  // catalog digest covers per-file hashes, source, selected layers and metadata.
  const key = fingerprint({
    target, context, findings, integrity: integrity.summary, catalog: report.modCatalog.digest,
    game: report.identity, plan: repair?.previewToken ?? null
  })
  assertScanActive()
  review.timing = {
    total: Math.round(performance.now() - began), integrity: Math.round(catalogStart - integrityStart),
    compatibility: Math.round(reviewStart - catalogStart)
  }
  return { report: review, target, fingerprint: key }
}

const verifyReady = async (runtime: Runtime, target: Target, context: CompatibilityContext | null) => {
  const snapshot = await getSnapshot()
  if (snapshot.activeSource !== target.launch.source) throw new Error('启动来源已变化，请重新检查。')
  const steam = await launchSteam(runtime, snapshot.activeSource)
  if (target.identity !== await sourceIdentity(snapshot, steam, target.launch.executable) ||
      target.jarSha256?.toLowerCase() !== await fileDigest(path.join(path.dirname(target.launch.executable), 'projectzomboid.jar')) ||
      target.contextDigest !== await contextDigest(target.launch.cachePath, context)) {
    throw new Error('操作前启动目标或清单发生变化，请重新检查。')
  }
  if (snapshot.activeSource === 'Frozen' && snapshot.config) {
    const { FreezeRoot, StorageMode, BaseFreezeRoot } = snapshot.config
    await assertResumeSlotClear(snapshot.config.GamePath)
    await assertDedupSettled(FreezeRoot)
    if (StorageMode === 'ThinReference' && BaseFreezeRoot) await assertDedupSettled(BaseFreezeRoot)
    await assertServerSettled(snapshot.config)
    await assertPackagesSettled(FreezeRoot)
    if (StorageMode === 'ThinReference' && BaseFreezeRoot) await assertPackagesSettled(BaseFreezeRoot)
    const agents = await agentLaunch(app.getPath('userData'), snapshot.config)
    if (agents?.digest !== target.launch.agents?.digest) throw new Error('Java Agent 已变化，请重新检查。')
    const runtimeArgs = await runtimeLaunchArguments(app.getPath('userData'), snapshot.config)
    const { args } = frozenModLaunch(runtimeArgs, snapshot.config.CachePath)
    if (fingerprint(args) !== fingerprint(target.launch.args)) throw new Error('Java 内存或启动参数已变化，请重新检查。')
  }
  await assertGameIdle(runtime.processes)
}

export const createLaunchGuard = (runtime: Runtime = production, progress?: Progress, status?: (value: import('../shared/launch-guard').ScanStatus | null) => void) => createGuard<Target | null>(
  async (path, resume) => {
    const result = await inspect(runtime, path, resume, progress)
    const { target } = result
    const { prepareSteam } = runtime
    if (target?.launch.source !== 'Frozen' || !prepareSteam) return result
    const context = result.report.context
    return { ...result, prepare: async (assertCurrent: () => void) => {
      progress?.('waitingSteam')
      await prepareSteam(target.launch.steamPath, async () => {
        // Only a cold client needs a process launched from the reviewed path.
        await verifyReady(runtime, target, context)
        assertCurrent()
      })
    } }
  },
  async ({ target, report }, recheck) => {
    if (!target) throw new Error('当前版本未通过启动检查。')
    let hook: Awaited<ReturnType<typeof armWorldContinue>> | undefined
    try {
      progress?.('starting')
      const result = await runtime.start(target.launch, async waitedForSteam => {
        if (waitedForSteam) {
          // Steam can drop out while the full check runs. A second wait
          // invalidates that check and still requires a fresh pass.
          await recheck()
          progress?.('starting')
        }
        await verifyReady(runtime, target, report.context)
        if (target.resume) {
          const intent = await resumeIntent(target.resume.ref, await getSnapshot(), report.context)
          if (fingerprint(intent) !== fingerprint(target.resume.intent)) throw new Error('启动目标已变化，请重新检查。')
          hook = await armWorldContinue(intent)
          target.launch.onProcessEnd = hook.cleanup
        }
      })
      if (!result.ok) await hook?.cleanup()
      return result
    } catch (error) {
      await hook?.cleanup()
      throw error
    }
  },
  async ({ target, report }, token) => {
    if (!target || !report.repair) throw new Error('当前没有可应用的清单调整。')
    return commitVerifiedModLoadout(report.repair, token, () => verifyReady(runtime, target, report.context))
  }, status
)

export const launchGuard = createLaunchGuard()
