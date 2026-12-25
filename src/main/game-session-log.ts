import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import type { GameSession, SessionEvidence } from '../shared/game-session'
import { LuaSourceLog } from './lua-source-log'
import { StorageWarningLog } from './storage-warning-log'
import { WorldLoadLog } from './world-load-log'

export type ConsoleSnapshot = {
  path: string
  size: number
  modifiedAt: string | null
  identity?: string
  anchor?: string
  unavailable?: boolean
  capturedAt?: number
}

const read = async (handle: FileHandle, start: number, length: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
    if (bytesRead === 0) throw new Error('日志在读取时发生变化')
    offset += bytesRead
  }
  return buffer
}

// A launcher often truncates console.txt in place, then writes more bytes than
// the old file contained before our first poll. Size and mtime alone miss this.
const anchorAt = async (file: FileHandle, end: number): Promise<string> => {
  const length = Math.min(end, 256)
  return createHash('sha256').update(await read(file, end - length, length)).digest('hex')
}

const withLog = async <T>(file: string, use: (handle: FileHandle, cursor: ConsoleSnapshot) => Promise<T>): Promise<T | undefined> => {
  try {
    const stat = await fs.lstat(file, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('不支持链接或特殊文件')
    const handle = await fs.open(file, 'r')
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.ino !== stat.ino || info.dev !== stat.dev) throw new Error('日志文件已变化')
      const size = Number(info.size)
      return await use(handle, {
        path: file, size, modifiedAt: info.mtime.toISOString(),
        identity: [info.dev, info.ino, info.birthtimeNs].join(':'),
        anchor: await anchorAt(handle, size)
      })
    } finally { await handle.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export const snapshotConsole = async (cachePath: string): Promise<ConsoleSnapshot> => {
  const file = path.join(cachePath, 'console.txt')
  const empty = { path: file, size: 0, modifiedAt: null, capturedAt: Date.now() }
  try { return await withLog(file, async (_, cursor) => ({ ...cursor, capturedAt: Date.now() })) ?? empty }
  catch { return { ...empty, unavailable: true } }
}

type LogDelta = { cursor: ConsoleSnapshot; bytes: Buffer; rotated: boolean; truncated: boolean; unavailable: boolean }

export const consoleDelta = async (before: ConsoleSnapshot, maxBytes: number): Promise<LogDelta> => {
  const idle = { cursor: before, bytes: Buffer.alloc(0), rotated: false, truncated: false, unavailable: false }
  try {
    return await withLog(before.path, async (handle, cursor) => {
      if (before.unavailable) return { ...idle, cursor, unavailable: true }
      const rotated = before.modifiedAt !== null && (cursor.size < before.size ||
        (before.identity !== undefined && before.identity !== cursor.identity) ||
        (before.anchor !== undefined && before.anchor !== await anchorAt(handle, before.size)))
      const start = rotated ? 0 : before.size
      const length = Math.min(maxBytes, cursor.size - start)
      const truncated = start + length < cursor.size
      const bytes = await read(handle, cursor.size - length, length)
      return { cursor, bytes, rotated, truncated, unavailable: false }
    }) ?? idle
  } catch { return { ...idle, unavailable: true } }
}

export const addLimit = (session: GameSession, text: string): void => {
  if (!session.limitations.includes(text)) session.limitations.push(text)
}

type Finding = Pick<SessionEvidence, 'kind' | 'message'> & { dependencyWarning?: boolean; storageWarning?: boolean }
const vanillaLua = /\bat\s+Lua\(Vanilla\)\./i
const waitForCompression = /^LOG\s*:\s*General\s+f:\d+>\s*\[Viewpoint\] setup: first person waits for the game's Texture compression\s*$/

const identify = (line: string): Finding | undefined => {
  if (waitForCompression.test(line)) return { kind: 'graphics', message: 'Viewpoint 第一人称模式需要游戏开启纹理压缩' }
  if (/^LOG\s*:\s*General\s+f:\d+>\s*\[Viewpoint\] video memory: [1-9]\d* evictions? .* \d+ MiB of \d+ free\s*$/.test(line)) {
    return { kind: 'graphics', message: 'Viewpoint 记录到显存资源被换出。频繁换出时请检查显存占用与纹理设置。' }
  }
  if (/\b(?:OutOfMemory(?:Error)?|Java heap space|GC overhead limit exceeded|unable to create native thread|insufficient memory for the Java Runtime|native memory allocation .*failed)\b/i.test(line)) {
    return { kind: 'memory', message: '内存耗尽或 JVM 分配内存失败' }
  }
  if (/\b(?:EXCEPTION_ACCESS_VIOLATION|SIGSEGV|EXCEPTION_STACK_OVERFLOW|STATUS_ACCESS_VIOLATION|A fatal error has been detected by the Java Runtime Environment)\b/i.test(line)) {
    return { kind: 'native', message: 'JVM 或原生模块崩溃信号' }
  }
  if (/\bFATAL\b/i.test(line)) return { kind: 'fatal', message: '日志含 FATAL 记录' }
  // Known B42 messages include exception names or nested "ERROR:" text.
  // Classify these before the generic JVM and Lua rules, after fatal signals.
  if (/^WARN\s*:\s*General\b.*Translator\.reportMissingArgumentsFromPastAbuse>\s*Exception thrown java\.util\.[A-Za-z]+Format[A-Za-z]*Exception:/.test(line)) {
    return { kind: 'warning', message: '翻译文本格式警告，请核对占位符和对应的翻译包。' }
  }
  if (/^WARN\s*:\s*Mod\b.*ChooseGameInfo\.readModInfoAux\s*>\s*broken modid .*cannot use mod storage/i.test(line)) {
    return { kind: 'warning', message: '工坊库存或本地 MOD 的 ID 不符合存储要求，可能无法保存 MOD 设置。请勿直接改动存档内的 ID。', storageWarning: true }
  }
  if (/^ERROR:\s*General\b.*ImportedSkeleton\.collectBoneFrames\s*>\s*Could not find bone index/.test(line)) {
    return { kind: 'error', message: '模型动画缺少骨骼索引。若外观或动作异常，请在下次启动前选择同一存档运行兼容性分析，查看骨骼节点和 GLB 动画候选。' }
  }
  if (/^LOG\s*:\s*General\s+f:\d+>\s*ERROR: template ".+" not found B\s*$/.test(line)) {
    return { kind: 'error', message: '游戏脚本缺少引用的模板，请在副本检查前置和加载顺序。' }
  }
  if (/^ERROR:\s*Lua\b.*Lua\(Vanilla\)\.handleMannequinZone\s*>\s*ERROR: Mannequin zone missing properties/.test(line)) {
    return { kind: 'error', message: '地图缺少人体模型区域属性。请核对地图来源和游戏版本。' }
  }
  if (/^ERROR:\s*General\b.*BuildingRoomsEditor\.checkBuildingAndRoomIDs>\s*buildingDef\.ID=/.test(line)) {
    return { kind: 'error', message: '地图建筑编号与预期不符。请在维护工具查看地图载入日志。' }
  }
  if (/^ERROR:\s*General\b.*(?:invalid room metaID|duplicate RoomDef\.metaID)/.test(line)) {
    return { kind: 'error', message: '地图房间编号无效或重复。请在维护工具查看地图载入日志。' }
  }
  // Build 42 logs failed requires as WARN even with no external MODs.
  // Keep the warning visible, but separate it from a failed Lua execution.
  if (/^\s*WARN\s*:\s*Lua\b/i.test(line) && /\brequire\s*\(.*\)\s*failed\b/i.test(line)) {
    return { kind: 'lua', message: vanillaLua.test(line) ? '原版 Lua 依赖加载警告（WARN）' : 'Lua 依赖加载警告（WARN）', dependencyWarning: true }
  }
  const error = /\b(?:ERROR|Exception|ExceptionLogger)\b/i.test(line)
  if ((error && /\b(?:Lua|Kahlua|LuaManager)\b|\.lua\b/i.test(line)) ||
      /\b(?:LuaException|KahluaException|Lua error|attempt to (?:index|call) .*nil|require\s*\(.*\)\s*failed)\b/i.test(line)) {
    return { kind: 'lua', message: 'Lua 脚本报错或依赖加载失败' }
  }
  const exception = line.match(/\b(?:java|javax|zombie|org|com)(?:\.[\w$]+)*\.([a-zA-Z]+(?:Exception|Error))\b/)
  if (exception || (error && /\bjava\b/i.test(line))) {
    const common = /^(?:RuntimeException|IllegalArgumentException|NullPointerException|IOException|NoClassDefFoundError|ClassNotFoundException|NoSuchMethodError|StackOverflowError|IllegalStateException|IndexOutOfBoundsException)$/
    return { kind: 'java', message: exception && common.test(exception[1]) ? 'Java 异常 · ' + exception[1] : 'Java 异常或类加载错误' }
  }
  if (error && /IsoMetaGrid|roomID|BuildingDef|RoomDef|building ID|room ID/i.test(line)) return { kind: 'error', message: '地图载入错误，详见维护工具中的地图载入日志' }
  if (error) return { kind: 'error', message: '其他 ERROR 或异常记录' }
}

// Keep categorized evidence only. Paths, user names, chat, server details,
// launch arguments and free-form content are not part of the session history.
export class SessionLog {
  private decoder = new StringDecoder('utf8')
  private partial = ''
  private loaded = false
  private readonly ids: Map<string, string>
  private readonly inventory: Map<string, string>
  private collectorLines = 0
  needsTextureCompression = false
  private cursor: ConsoleSnapshot
  private readonly session: GameSession
  private readonly loads: WorldLoadLog
  private readonly storage: StorageWarningLog
  private readonly sources: LuaSourceLog
  crossedAudioFailure = false
  cleanExit = false
  observed = false
  luaFailure: 'linked' | 'unattributed' | null = null

  constructor(before: ConsoleSnapshot, session: GameSession, installedIds: string[] = [], contextPath?: string, elapsed?: () => number) {
    this.cursor = before
    this.session = session
    this.loads = new WorldLoadLog(session, contextPath, elapsed)
    this.storage = new StorageWarningLog(session, installedIds)
    this.sources = new LuaSourceLog(session, installedIds, before.path)
    this.ids = new Map(session.modIds.map(id => [id.toLowerCase(), id]))
    this.inventory = new Map(installedIds.filter(id => /^[\p{L}\p{N}_. -]{1,160}$/u.test(id) && !/\d{16,}/.test(id))
      .map(id => [id.toLowerCase(), id]))
  }

  private line(text: string): void {
    const line = text.slice(0, 8192)
    if (this.sources.record(line)) return
    this.loads.line(line)
    if (/\bObject tried to call nil in CrossedStopMenuAudio\b/.test(line)) this.crossedAudioFailure = true
    // 42.21 can reach the menu without logging a MainScreenState transition.
    // Both reviewed versions also enter this callback with the loader off.
    // A notification proves menu arrival only, never successful activation.
    if (/\bSTATE:\s*(?:enter|exit)\s+(?:zombie\.gameStates\.)?MainScreenState\b|\btriggerEvent\s+OnMainMenuEnter\b/i.test(line) ||
        // Some B42 MOD loggers re-emit Lua under General with the MOD tag repeated.
        /^LOG\s*:\s*(?:Lua\s+f:\d+>|General\s+f:\d+>\s*\[ZombieBuddy\])\s*\[ZombieBuddy\] (?:ZombieBuddy\.getVersion\(\) = 2\.3\.[34]|showing installation notification\.)\s*$/.test(line)) {
      this.session.menuSeen = true
      this.loaded = false
    }
    if (/\bSTATE:\s*exit\s+(?:zombie\.gameStates\.)?GameLoadingState\b/i.test(line)) this.loaded = true
    if (/\bSTATE:\s*(?:enter|exit)\s+(?:zombie\.gameStates\.)?IngameState\b|\btriggerEvent\s+OnGameStart\b/i.test(line) ||
      (this.loaded && /\b[1-9]\d* players? found\b/i.test(line))) {
      this.session.worldSeen = true
      this.loads.entered()
    }
    if (/\bGameThread exited\.?\s*$/i.test(line)) this.cleanExit = true

    // Viewpoint prints the exit and multiline stderr of its collector test
    // inside console.txt. Its child can abort while the game keeps running.
    if (/^(?:LOG|WARN|ERROR|DEBUG)\s*:/i.test(line)) this.collectorLines = 0
    if (/^LOG\s*:\s*General\s+f:\d+>\s*\[Viewpoint\] collector: the game's Java does not start with \[.*\]: exit 1: Picked up JAVA_TOOL_OPTIONS:/.test(line)) {
      this.collectorLines = 40
    }
    const childFailure = this.collectorLines > 0 && /^FATAL ERROR in native method: processing of -javaagent failed, processJavaStart failed\s*$/.test(line)
    if (this.collectorLines > 0) this.collectorLines = childFailure ? 0 : this.collectorLines - 1
    if (waitForCompression.test(line)) this.needsTextureCompression = true
    const diagnosis: Finding | undefined = childFailure
      ? { kind: 'java', message: 'Viewpoint 的 Java 垃圾回收器检测子进程加载 Agent 失败' } : identify(line)
    if (!diagnosis) return
    const { dependencyWarning, storageWarning, ...finding } = diagnosis
    if (storageWarning) this.storage.record(line)
    const label = finding.kind === 'lua' ? line.match(/\bLua\(\(MOD:([^)\r\n]{1,160})\)\)\./i)?.[1].trim().toLowerCase() : undefined
    const explicitId = label ? this.inventory.get(label) : undefined
    const tokens = line.matchAll(/\[([^\]\r\n]{1,160})\]|\bMOD\s*[:=]\s*([^\r\n,;)\]]{1,160})|[\\/]mods[\\/]([^\\/\r\n]{1,160})[\\/]/gi)
    const modId = storageWarning || vanillaLua.test(line) ? null : explicitId ?? Array.from(tokens,
      match => this.ids.get((match[1] ?? match[2] ?? match[3]).trim().toLowerCase())).find(Boolean) ?? null
    if (finding.kind === 'lua' && !dependencyWarning && this.luaFailure !== 'linked') {
      this.luaFailure = modId ? 'linked' : 'unattributed'
    }
    const existing = this.session.evidence.find(row => row.message === finding.message && row.modId === modId)
    if (existing) { existing.count++; return }
    const rows = this.session.evidence
    if (rows.length >= 40) {
      addLimit(this.session, '证据按类型与 MOD 分组，最多保留 40 组。')
      const priority = (kind: SessionEvidence['kind'], message: string) =>
        ['memory', 'native', 'fatal'].includes(kind) ? 3 :
          kind === 'warning' || message.includes('（WARN）') ? 0 : kind === 'error' ? 1 : 2
      let expendable = -1
      let rank = priority(finding.kind, finding.message)
      for (const [i, row] of rows.entries()) {
        const weight = priority(row.kind, row.message)
        if (weight < rank) { expendable = i; rank = weight }
      }
      if (expendable === -1) return
      rows.splice(expendable, 1)
    }
    rows.push({ ...finding, modId, count: 1 })
  }

  async sample(final = false): Promise<boolean> {
    const delta = await consoleDelta(this.cursor, 4 * 1024 * 1024)
    this.cursor = delta.cursor
    const oldLimits = this.session.limitations.length
    if (delta.unavailable) addLimit(this.session, '日志曾不可读，无法确认归属的内容已跳过。')
    if (delta.rotated || delta.truncated) {
      this.loads.reset(delta.truncated)
      delete this.session.sourceCounts
      delete this.session.worldSourceCounts
      this.decoder = new StringDecoder('utf8')
      this.partial = ''
      this.loaded = false
      this.cleanExit = false
      this.collectorLines = 0
      if (delta.rotated) addLimit(this.session, '检测到日志替换或重写，切换期间可能有遗漏。')
      if (delta.truncated) addLimit(this.session, '单次日志增长超过 4 MiB，该次仅检查末尾。')
    }
    if (delta.bytes.length) this.observed = true
    const data = this.partial + this.decoder.write(delta.bytes) + (final ? this.decoder.end() : '')
    const lines = data.split(/\r?\n/)
    if (delta.truncated) lines.shift()
    this.partial = final ? '' : (lines.pop() ?? '').slice(0, 8192)
    for (const line of lines) if (line) this.line(line)
    if (final && !this.observed) addLimit(this.session, '未捕获本次新增的 console.txt 内容。')
    return final || !!delta.bytes.length || oldLimits !== this.session.limitations.length
  }

  // The JVM can fail before console.txt is initialized. Accept a report only
  // when the file name, header PID and creation time all match this launch.
  async jvmCrash(roots: string[], since: number): Promise<boolean> {
    const pid = this.session.pid
    if (!pid) return false
    for (const root of new Set(roots)) {
      try {
        const file = path.join(root, 'hs_err_pid' + pid + '.log')
        const info = await fs.lstat(file)
        if (!info.isFile() || info.nlink !== 1 || info.birthtimeMs < since || info.mtimeMs < since) continue
        const handle = await fs.open(file, 'r')
        try {
          const current = await handle.stat()
          if (info.ino !== current.ino || info.dev !== current.dev || current.nlink !== 1) continue
          const head = (await read(handle, 0, Math.min(current.size, 16384))).toString('utf8').split(/^-{3,}/m)[0]
          if (Number(head.match(/\bpid\s*=\s*(\d+)\b/i)?.[1]) !== pid) continue
          if (!/fatal error has been detected by the Java Runtime Environment|insufficient memory for the Java Runtime Environment|EXCEPTION_ACCESS_VIOLATION|SIGSEGV/i.test(head)) continue
          for (const line of head.split(/\r?\n/).slice(0, 35)) {
            if (/^#.*(?:memory|EXCEPTION_ACCESS_VIOLATION|SIGSEGV|fatal error has been detected)/i.test(line)) this.line(line)
          }
          return true
        } finally { await handle.close() }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') addLimit(this.session, '无法读取候选 JVM 崩溃报告。')
      }
    }
    return false
  }
}
