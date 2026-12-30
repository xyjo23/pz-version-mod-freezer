import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { GameSession, GameSessionContext, SessionStatus } from '../shared/game-session'
import { addLimit, SessionLog, type ConsoleSnapshot } from './game-session-log'
import { validLuaSources, validSourceCounts } from './lua-source-log'
import { atomicWriteJsonIfChanged } from './safe-write'
import { validStorageWarnings } from './storage-warning-log'
import { incompleteResume, validLoads } from './world-load-log'
import { recordVram, sustainedVramMs, validReading, validSessionVram, vramPressure, vramSampleInterval } from '../shared/vram'
import { probeVram } from './vram-probe'

type SessionStart = {
  source: GameSession['source']
  expectedVersion: string
  expectedBuildId: string
  cachePath: string
  executable?: string
  session: GameSessionContext
}

type Stored = { schemaVersion: 1; scope: string; installation?: string; session: GameSession }
type Completion = 'exit' | 'early-exit' | 'launch-failed' | 'interrupted'
const watched = new Map<string, Stored & { directory: string; finishing?: boolean }>()
let notifyChange: (() => void) | undefined
export function onSessionChange(notify?: () => void) { notifyChange = notify }
const activeStatus = (status: SessionStatus): boolean => status === 'starting' || status === 'running'
export const liveSession = () => [...watched.values()].find(item => activeStatus(item.session.status))?.session
export const isSessionRunning = (): boolean => [...watched.values()].some(row => !row.finishing)
const now = (): string => new Date().toISOString()
const recordLimit = 80

const validateDirectory = async (directory: string, create: boolean): Promise<boolean> => {
  if (!path.isAbsolute(directory)) throw new Error('会话记录目录无效。')
  if (create) await fs.mkdir(directory, { recursive: true })
  try {
    const info = await fs.lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, await fs.realpath(directory))) {
      throw new Error('会话记录目录异常，拒绝使用链接。')
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const valid = (item: Stored, id: string): boolean => {
  const s = item?.session
  return item?.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(item.scope) && s?.id === id &&
    (s.source === 'Steam' || s.source === 'Frozen') && ['save', 'server', 'installed'].includes(s.context) &&
    [s.startedAt, s.updatedAt].every(t => Number.isFinite(Date.parse(t))) &&
    [s.version, s.buildId, s.summary, s.suggestion].every(v => typeof v === 'string') &&
    ['starting', 'running', 'normal', 'early-exit', 'launch-failed', 'crash', 'unknown', 'interrupted'].includes(s.status) &&
    (s.backupNote === undefined || typeof s.backupNote === 'string') &&
    (s.verifiedBackupIds === undefined || Array.isArray(s.verifiedBackupIds) && s.verifiedBackupIds.length <= 12 &&
      s.verifiedBackupIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) &&
    (s.backedUpSaveIds === undefined || Array.isArray(s.backedUpSaveIds) && s.backedUpSaveIds.length <= 12 &&
      s.backedUpSaveIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) &&
    [s.modIds, s.limitations].every(items => Array.isArray(items) && items.every(v => typeof v === 'string')) &&
    validSessionVram(s.vram) && validLoads(s) && validStorageWarnings(s) && validLuaSources(s.luaSources) &&
    validSourceCounts(s.sourceCounts) && validSourceCounts(s.worldSourceCounts) &&
    Array.isArray(s.evidence) && s.evidence.every(e => typeof e.message === 'string' && typeof e.count === 'number' &&
      ['memory', 'graphics', 'native', 'lua', 'java', 'fatal', 'error', 'warning'].includes(e.kind) && (e.modId === null || typeof e.modId === 'string')) &&
    (s.comparison === null || (typeof s.comparison.version === 'string' && typeof s.comparison.buildId === 'string' &&
      Number.isFinite(Date.parse(s.comparison.startedAt)) && [s.comparison.added, s.comparison.removed].every(ids =>
        Array.isArray(ids) && ids.every(v => typeof v === 'string'))))
}

const history = async (directory: string): Promise<Stored[]> => {
  if (!await validateDirectory(directory, false)) return []
  const names = (await fs.readdir(directory)).filter(name => /^\d{13}-[a-f0-9-]{36}\.json$/.test(name)).sort().reverse().slice(0, recordLimit)
  const rows: Stored[] = []
  for (const name of names) {
    try {
      const file = path.join(directory, name)
      const info = await fs.lstat(file)
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) continue
      const row = JSON.parse(await fs.readFile(file, 'utf8')) as Stored
      if (valid(row, name.slice(0, -5))) rows.push(row)
    } catch {
      // A partial or corrupt entry must not hide all the other sessions.
    }
  }
  return rows
}

const compare = (current: GameSession, last: GameSession): GameSession['comparison'] => {
  const existing = new Set(last.modIds)
  const next = new Set(current.modIds)
  const sharedBefore = last.modIds.filter(id => next.has(id))
  const sharedAfter = current.modIds.filter(id => existing.has(id))
  return {
    sessionId: last.id, startedAt: last.startedAt, version: last.version, buildId: last.buildId,
    versionChanged: last.version !== current.version || last.buildId !== current.buildId,
    added: current.modIds.filter(id => !existing.has(id)),
    removed: last.modIds.filter(id => !next.has(id)),
    orderChanged: JSON.stringify(sharedBefore) !== JSON.stringify(sharedAfter)
  }
}

const interrupt = (session: GameSession): void => {
  session.status = 'interrupted'
  session.endedAt = null
  session.summary = '未能持续观察到进程退出，游戏实际状态未知。'
  session.suggestion = '先检查游戏是否仍在运行，再对照对应时段的日志。'
}

// Never reconnect by PID alone. A new launcher may see a reused PID, and
// console.txt may already belong to an unrelated launch.
export const listGameSessions = async (directory: string): Promise<GameSession[]> => {
  const records = await history(directory)
  const results = new Map(records.map(row => [row.session.id, row.session]))
  for (const s of results.values()) if (activeStatus(s.status) && !watched.has(s.id)) interrupt(s)
  for (const row of watched.values()) {
    if (row.directory === directory) results.set(row.session.id, structuredClone(row.session))
  }
  return [...results.values()].sort((a, b) => b.id.localeCompare(a.id)).slice(0, recordLimit)
}

function describe(session: GameSession, log: SessionLog, outcome?: Completion, jvmCrash = false): void {
  if (outcome === 'interrupted') return interrupt(session)
  const code = session.exitCode
  const has = (kind: string) => session.evidence.some(e => e.kind === kind)
  const strongSignal = has('native') || has('memory') || has('fatal')
  if (!outcome) {
    const last = session.loads?.at(-1)
    session.summary = last && !last.entered ? (last.seconds == null ? '已离开菜单，正在等待载入结果。' : '世界资源载入完成，尚未确认入场。')
      : session.worldSeen ? '已观察到进入世界的日志。'
      : session.menuSeen ? '已观察到主菜单状态日志。'
      : session.status === 'running' ? '进程运行中，尚未看到主菜单或世界载入证据。' : '正在等待游戏进程启动。'
    session.suggestion = session.continueBlockedExternal
      ? '菜单检测到本版缓存以外的 MOD，已停止自动继续。请先核对来源，再决定是否手动读档。'
      : '保持启动器运行，退出后可查看会话结论。'
    return
  }
  if (outcome === 'launch-failed') {
    session.status = 'launch-failed'
    session.summary = '启动未完成，未确认有新的游戏进程。'
    session.suggestion = '核对启动报告、游戏路径和 Steam 客户端状态。'
    return
  }
  if (outcome === 'early-exit') {
    session.status = 'early-exit'
    session.summary = jvmCrash ? '游戏在启动观察期内结束，已匹配本次 JVM 崩溃报告。' : '游戏在启动观察期内结束。'
  } else if (jvmCrash) {
    session.status = 'crash'
    session.summary = '游戏异常退出，已匹配本次进程的 JVM 崩溃报告。'
  } else if (code !== null && code !== 0) {
    session.status = 'crash'
    session.summary = '进程异常退出，退出码 ' + code + '（0x' + (code >>> 0).toString(16).toUpperCase() + '）。'
    addLimit(session, '非零退出码也可能由外部终止引起，不能单独判定崩溃原因。')
  } else if (!strongSignal && (code === 0 || log.cleanExit)) {
    session.status = 'normal'
    session.summary = code === 0 ? '进程正常结束，退出码为 0。' : '日志显示游戏线程正常结束，未取得退出码。'
  } else {
    session.status = 'unknown'
    session.summary = strongSignal ? '存在严重错误线索，无法确认退出原因。' : '进程已结束，缺少退出码和正常退出线索。'
  }
  if (code === null) addLimit(session, '未取得进程退出码，日志异常不一定导致退出。')
  if (session.status === 'normal' && incompleteResume(session)) {
    session.summary += session.continueBlockedExternal ? '自动继续已停止。' : '未确认进入所选世界。'
  }
  if (session.evidence.length) addLimit(session, '仅汇总本次新增日志中的线索。关联 MOD 来自同一行的已知 ID，不能据此认定责任。')
  if (has('memory')) session.suggestion = '优先核对 JVM 可用内存、系统剩余内存和崩溃报告。'
  else if (has('native') || (code !== null && (code >>> 0) === 0xc0000005)) session.suggestion = '检查 JVM 崩溃报告、显卡驱动与原生扩展。'
  else if (log.needsTextureCompression && session.status === 'normal') session.suggestion = 'Viewpoint 正在等待游戏开启纹理压缩。请先在测试副本开启该选项，重启后再试低画质。' +
    (log.luaFailure ? '请另行核对 Lua 错误。' : '')
  else if (log.crossedAudioFailure) session.suggestion = 'Project Crossed 的菜单音频回调报错。若启用了 -nosound，请在副本移除此参数，改用游戏内静音后重试。'
  else if (has('java')) session.suggestion = '对照游戏版本、Java 扩展和缺失类日志。'
  else if (log.luaFailure === 'linked') session.suggestion = '结合 Lua 调用栈核对关联 MOD 的版本和依赖，使用副本复现。'
  else if (log.luaFailure) session.suggestion = '请结合 Lua 调用栈核对出错的脚本和依赖，当前未定位到关联 MOD。'
  else if (has('graphics')) session.suggestion = '检查游戏纹理压缩、显示分辨率、画质和显存占用。'
  else if (session.continueBlockedExternal) session.suggestion = '菜单发现本版缓存以外的 MOD。请在 MOD 中心核对来源和同 ID 文件，再试运行副本。'
  else if (incompleteResume(session)) session.suggestion = '请核对读档目标和入场提示。正常退出仅表示进程结束，不能确认本次继续世界成功。'
  else if (session.loads?.some(load => load.order === 'different')) session.suggestion = '日志中的 MOD 加载顺序与启动前清单不符。请先核对所进世界和版本，再检查依赖及同 ID 来源。'
  else if (session.evidence.some(e => /^地图(建筑|房间)编号/.test(e.message))) {
    session.suggestion = (session.worldSeen ? '已进入世界。' : '') + '地图编号存在差异，请在维护工具核对地图载入日志。排查前先备份世界，保留原地图顺序。'
  }
  else if (has('lua')) session.suggestion = 'Lua 依赖加载警告不一定影响运行。如有异常，请核对同一时段的其他错误记录。'
  else if (session.status === 'normal' && session.storageWarnings && session.evidence.length === 1 && has('warning')) {
    session.suggestion = session.storageWarnings.mods.some(row => row.selected)
      ? '启动前清单中有 MOD 收到存储警告。若设置未保留，请在副本中核对该 MOD 的版本和设置，保留原 ID。'
      : '扫描已安装 MOD 时也会出现存储警告，无法据此确认实际启用或存档受损。请保留原 ID。'
  }
  else if (session.status === 'normal' && !session.evidence.length) session.suggestion = '未捕获明确异常。'
  else session.suggestion = '对照本次日志和最近的版本、MOD 变化，使用存档副本复现。'
}

// Only the main process may use the opaque session scope to bind a copy.
export async function fieldSession(directory: string, id: string) {
  const records = await history(directory)
  const row = records.find(record => record.session.id === id)
  if (!row) throw new Error('会话已过期或无法验证，请重新选择。')
  return { ...row, latest: records.find(record => record.scope === row.scope) === row }
}

export const sessionScope = (source: GameSession['source'], cachePath: string,
  context: Pick<GameSessionContext, 'context' | 'contextPath'>) => createHash('sha256').update(JSON.stringify([
  source, path.resolve(cachePath).toLowerCase(), context.context, context.contextPath?.toLowerCase()
])).digest('hex')

export async function lastLocalSession(directory: string, cachePath: string) {
  const installation = sessionScope('Frozen', cachePath, {})
  const matches = (row: Stored) => row.installation === installation && row.session.source === 'Frozen' && row.session.context !== 'server'
  const latest = (await history(directory)).find(matches)
  // While the exit hook runs the last persisted sample can still say "running".
  const live = [...watched.values()].filter(row => row.directory === directory && matches(row))
    .sort((a, b) => b.session.id.localeCompare(a.session.id))[0]
  if (live && (!latest || live.session.id >= latest.session.id)) return structuredClone(live.session)
  if (!latest) return
  const session = latest.session
  if (activeStatus(session.status) && !watched.has(session.id)) interrupt(session)
  return session
}

const initial = (options: SessionStart): Stored => {
  const { session: context, cachePath, source } = options
  const scope = sessionScope(source, cachePath, context)
  const startedAt = now()
  const modIds = context.context === 'installed' || !context.context ? [] : context.modIds.filter(id =>
    id && id.length <= 160 && !/[\\/\x00-\x1F]|[0-9]{16,}/.test(id))
  return {
    schemaVersion: 1,
    scope,
    installation: sessionScope(source, cachePath, {}),
    session: {
      id: Date.now() + '-' + randomUUID(), source,
      version: options.expectedVersion, buildId: options.expectedBuildId,
      context: context.context ?? 'installed', modIds,
      startedAt, updatedAt: startedAt, endedAt: null, pid: null, exitCode: null,
      status: 'starting', summary: '', suggestion: '', menuSeen: false, worldSeen: false,
      evidence: [], comparison: null,
      limitations: [
        context.context && context.context !== 'installed'
          ? 'MOD 顺序取自启动前检查；实际进入的存档或服务器可能不同。'
          : '没有明确选择的存档或服务器，未推断实际启用清单。'
      ]
    }
  }
}

export class GameSessionTracker {
  private readonly onExit?: GameSessionContext['onExit']
  private readonly row: Stored
  private readonly directory: string
  private readonly log: SessionLog
  private readonly crashRoots: string[]
  private readonly since: number
  private queue = Promise.resolve()
  private readonly timer: NodeJS.Timeout
  private done = false
  private polling = false
  private steamAlive?: () => Promise<boolean>
  private failedPolls = 0
  private persisted = ''
  private nextSample = 0
  private lastSaved = 0
  private sampling = false
  writeFailed = false

  constructor(options: SessionStart, before: ConsoleSnapshot, pid: number | null, intervalMs = 2500,
    private readonly probe: typeof probeVram = probeVram, private readonly clock = () => performance.now()) {
    this.row = initial(options)
    this.onExit = options.session.onExit
    this.directory = options.session.directory
    const session = this.row.session
    session.pid = pid
    if (options.session.monitorVram) session.vram = null
    const began = performance.now()
    this.log = new SessionLog(before, session, options.session.installedIds, options.session.contextPath,
      () => Math.max(0, Math.round(performance.now() - began)))
    this.since = before.capturedAt ?? Date.parse(session.startedAt)
    this.crashRoots = [options.cachePath]
    if (options.executable && path.isAbsolute(options.executable)) this.crashRoots.push(path.dirname(options.executable))
    describe(session, this.log)
    watched.set(session.id, { ...this.row, directory: this.directory })
    notifyChange?.()
    this.queue = this.perform(async () => {
      const prior = (await history(this.directory)).find(entry => entry.scope === this.row.scope &&
        entry.session.status === 'normal' && !incompleteResume(entry.session))
      if (prior) session.comparison = compare(session, prior.session)
      await this.save()
    })
    this.timer = setInterval(() => void this.poll(), Math.max(10, intervalMs))
    this.timer.unref()
  }

  private perform(work: () => Promise<void>): Promise<void> {
    // Failure to persist diagnostics must not disrupt the game or its launch.
    this.queue = this.queue.then(work).catch(() => {
      this.writeFailed = true
      addLimit(this.row.session, '会话记录写入失败，请检查用户数据目录和可用空间。')
    })
    return this.queue
  }

  private async save(flushSample = false): Promise<void> {
    const session = this.row.session
    // Ignore routine VRAM updates when a frame adds no new log evidence.
    // The live history still reads every sample directly from watched.
    const state = JSON.stringify({ ...session, vram: undefined, updatedAt: undefined })
    if (!flushSample && state === this.persisted) return
    if (!await validateDirectory(this.directory, true)) throw new Error('会话目录不可用。')
    session.updatedAt = now()
    await atomicWriteJsonIfChanged(path.join(this.directory, session.id + '.json'), this.row)
    this.persisted = state
    this.lastSaved = this.clock()
  }

  // Run separately from the log/exit queue. Never wait for a driver tool to
  // launch or close the game, or attach a late reading to a finished session.
  private sampleVram(): void {
    const session = this.row.session
    const requestedAt = this.clock()
    if (this.done || session.pid === null || session.vram === undefined || this.sampling || requestedAt < this.nextSample) return
    this.sampling = true
    const worldSeen = session.worldSeen
    void this.probe().then(reading => {
      if (this.done) return
      if (!reading || !validReading(reading)) { this.nextSample = this.clock() + 60000; return }
      this.nextSample = requestedAt + vramSampleInterval(reading)
      const sampledAt = now()
      return this.perform(async () => {
        if (this.done) return
        const previous = session.vram
        const next = session.vram = recordVram(previous, reading, sampledAt, worldSeen)
        // Checkpoint steady readings every 30 seconds. State changes, peaks,
        // log evidence and the final session update are written immediately.
        if (!previous || this.clock() - this.lastSaved >= 30000 || previous.totalMiB !== next.totalMiB ||
            previous.peakMiB !== next.peakMiB || previous.postEntry?.peakMiB !== next.postEntry?.peakMiB ||
            vramPressure(previous) !== vramPressure(next) ||
            ((previous.pressure?.currentMs ?? 0) < sustainedVramMs && (next.pressure?.currentMs ?? 0) >= sustainedVramMs)) {
          await this.save(true)
        }
      })
    }).catch(() => { this.nextSample = this.clock() + 60000 }).finally(() => { this.sampling = false })
  }

  private async poll(): Promise<void> {
    if (this.done || this.polling || this.row.session.pid === null) return
    this.polling = true
    try {
      if (this.steamAlive) {
        try {
          if (!await this.steamAlive()) { await this.finish('exit', null); return }
          this.failedPolls = 0
        } catch {
          if (++this.failedPolls >= 3) await this.finish('interrupted', null)
          return
        }
      }
      this.sampleVram()
      if (!this.done) await this.perform(async () => {
        if (await this.log.sample()) {
          describe(this.row.session, this.log)
          await this.save()
        }
      })
    } finally { this.polling = false }
  }

  setPid(pid: number): void {
    this.row.session.pid = pid
  }

  running(steamAlive?: () => Promise<boolean>): Promise<void> {
    if (this.done) return this.queue
    this.steamAlive = steamAlive
    this.sampleVram()
    return this.perform(async () => {
      this.row.session.status = 'running'
      await this.log.sample()
      describe(this.row.session, this.log)
      await this.save()
    })
  }

  finish(reason: Completion, code: number | null): Promise<void> {
    if (this.done) return this.queue
    this.done = true
    clearInterval(this.timer)
    return this.perform(async () => {
      const session = this.row.session
      session.exitCode = code
      let jvmCrash = false
      if (reason === 'exit' || reason === 'early-exit') {
        await this.log.sample(true)
        jvmCrash = await this.log.jvmCrash(this.crashRoots, this.since)
        session.endedAt = now()
      }
      describe(session, this.log, reason, jvmCrash)
      if (reason === 'exit' && this.onExit) {
        // Keep the live record visible until its receipt is persisted. The exited
        // child must no longer block the backup's independent process check.
        const row = watched.get(session.id)
        if (row) row.finishing = true
        try {
          const note = await this.onExit(session)
          if (note) session.backupNote = note
        } catch { session.backupNote = '退出自动备份未完成，请到任务中心核对，必要时手动备份。' }
        if (session.backupNote) addLimit(session, session.backupNote)
      }
      await this.save()
    }).finally(() => { watched.delete(this.row.session.id); notifyChange?.() })
  }
}

export async function recordLaunchFailure(
  context: GameSessionContext, source: GameSession['source'], version: string, buildId: string, cachePath: string
): Promise<void> {
  const tracker = new GameSessionTracker(
    { session: context, source, cachePath, expectedVersion: version, expectedBuildId: buildId },
    { path: path.join(cachePath, 'console.txt'), modifiedAt: null, size: 0 }, null
  )
  await tracker.finish('launch-failed', null)
}
