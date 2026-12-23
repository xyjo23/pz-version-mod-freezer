import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { heapFlags, heapGuidance, heapIssue, requestedHeap, sameHeap, type HeapSettings, type RuntimeApi, type RuntimeStatus } from '../shared/runtime-settings'
import type { FreezeConfig, LauncherSnapshot } from '../shared/types'
import { readRuntime } from './experimental-agents'
import { checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { replace } from './incremental-service'
import { frozenLaunchArguments } from './launch-arguments'

type Options = {
  base: string
  snapshot(): Promise<Pick<LauncherSnapshot, 'config' | 'isHealthy' | 'activeSource'>>
  hardware?: () => Hardware
}
type Hardware = { totalMb: number; availableMb: number; env: NodeJS.ProcessEnv }
type RecordData = { savedAt: string; heap: HeapSettings | null }
type ReadResult = { digest: string | null; data: RecordData | null; damaged: boolean }

const hardware = (): Hardware => ({
  totalMb: Math.floor(os.totalmem() / 1048576), availableMb: Math.floor(os.freemem() / 1048576), env: process.env
})
const damagedMessage = '本机内存设置损坏或与此冻结版不符，请恢复上次备份或重置为游戏默认值。'
const heapOption = /^-(?:Xm[sx]|XX:(?:InitialHeapSize|MaxHeapSize)=)/i

function conflict(env: NodeJS.ProcessEnv) {
  const found = Object.entries(env).find(([key, value]) =>
    /^(?:_JAVA_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS)$/i.test(key)
    && value?.split(/[\s'"]+/).some(part => heapOption.test(part)))
  return found ? found[0] + ' 中已指定堆内存，请先核对环境变量或使用游戏默认值。' : null
}

function storage(base: string, config: FreezeConfig) {
  // Keep separate settings for a thin copy and its base, even when both
  // launch the same executable. A dedup conversion keeps the same identity.
  const key = sha(JSON.stringify([path.resolve(config.FreezeRoot).toLowerCase(), config.Version, config.BuildID,
    config.GameJarSHA256 || config.BaseGameJarSHA256, config.Created]))
  const dir = path.join(base, 'runtime-settings', key)
  return { key, dir, current: path.join(dir, 'heap.json'), backup: path.join(dir, 'heap.previous.json') }
}

function encode(key: string, heap: HeapSettings | null) {
  const data = { schema: 1, key, savedAt: new Date().toISOString(), heap }
  return JSON.stringify({ ...data, digest: sha(JSON.stringify(data)) })
}

async function readRecord(file: string, key: string): Promise<ReadResult> {
  const stat = await inspectPath(file)
  if (!stat) return { digest: null, data: null, damaged: false }
  if (!stat.isFile() || stat.size > 16384n) throw new Error('内存设置文件类型或大小异常，已停止操作。')
  const bytes = await readRegularFile(file)
  const digest = sha(bytes)
  try {
    const { digest: expected, ...data } = JSON.parse(bytes.toString('utf8'))
    const { heap, savedAt } = data
    if (data.schema === 1 && data.key === key && expected === sha(JSON.stringify(data)) &&
        typeof savedAt === 'string' && Number.isFinite(Date.parse(savedAt)) &&
        (heap === null || (heap && !heapIssue(heap, Number.MAX_SAFE_INTEGER)))) {
      return { digest, data: { savedAt, heap: heap && { initialMb: heap.initialMb, maximumMb: heap.maximumMb } }, damaged: false }
    }
  } catch { /* Retain the digest so a confirmed reset can replace broken JSON safely. */ }
  return { digest, data: null, damaged: true }
}

export async function snapshotHeap(base: string, config: FreezeConfig) {
  const { dir, current, key } = storage(base, config)
  if (!await checkedDirectory(dir, true)) return null
  const record = await readRecord(current, key)
  if (record.damaged) throw new Error(damagedMessage)
  return record.data?.heap ?? null
}

export async function installSnapshotHeap(base: string, config: FreezeConfig, heap: HeapSettings) {
  const { dir, current, key } = storage(base, config)
  if (heapIssue(heap, Number.MAX_SAFE_INTEGER)) throw new Error(damagedMessage)
  await checkedDirectory(path.dirname(dir), true)
  await fs.mkdir(path.dirname(dir), { recursive: true })
  await fs.mkdir(dir)
  const content = encode(key, heap)
  try { await fs.writeFile(current, content, { flag: 'wx' }) }
  catch (error) { await fs.rmdir(dir).catch(() => {}); throw error }
  return async () => {
    if ((await readRegularFile(current)).toString('utf8') !== content) throw new Error('内存设置已被修改，保留现场。')
    await fs.unlink(current)
    await fs.rmdir(dir)
  }
}

async function gameDefaults(config: FreezeConfig): Promise<RuntimeStatus['defaults']> {
  try {
    const file = path.join(config.GamePath, 'ProjectZomboid64.json')
    await checkedDirectory(config.GamePath)
    const stat = await inspectPath(file)
    if (!stat?.isFile() || stat.size > 1048576n) return null
    const { vmArgs } = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (!Array.isArray(vmArgs)) return null
    const result: NonNullable<RuntimeStatus['defaults']> = { initialMb: null, maximumMb: null }
    for (const arg of [...vmArgs, ...(config.LaunchArguments ?? [])]) {
      if (typeof arg !== 'string') continue
      const match = /^-(Xms|Xmx|XX:InitialHeapSize=|XX:MaxHeapSize=)(\d+)([gmk]?)$/i.exec(arg.trim())
      if (!match) continue
      const unit = match[3].toLowerCase()
      const value = Number(match[2]) * (unit === 'g' ? 1024 : unit === 'm' ? 1 : unit === 'k' ? 1 / 1024 : 1 / 1048576)
      if (Number.isFinite(value)) result[/^Xms|Initial/i.test(match[1]) ? 'initialMb' : 'maximumMb'] = value
    }
    return result
  } catch { return null }
}

export function createRuntimeSettings(options: Options): RuntimeApi {
  async function inspect(target: string) {
    const { config, isHealthy, activeSource } = await options.snapshot()
    if (activeSource !== 'Frozen' || !isHealthy || !config || !target || target !== config.FreezeRoot) {
      throw new Error('当前冻结版已切换或不可用，请重新选择版本。')
    }
    const files = storage(options.base, config)
    await checkedDirectory(files.dir, true)
    const [current, backup, defaults, java] = await Promise.all([
      readRecord(files.current, files.key), readRecord(files.backup, files.key), gameDefaults(config),
      readRuntime(config).catch(() => null)
    ])
    const { totalMb, availableMb, env } = (options.hardware ?? hardware)()
    const guidance = heapGuidance(totalMb)
    const heap = current.data?.heap ?? null
    const status: RuntimeStatus = {
      revision: sha(JSON.stringify([files.key, current.digest, backup.digest, totalMb])),
      totalMb, availableMb, ...guidance, current: heap, backup: backup.data, defaults,
      javaVersion: java?.version ?? null, conflict: conflict(env),
      issue: current.damaged ? damagedMessage : heap && heapIssue(heap, guidance.ceilingMb),
      backupIssue: backup.damaged ? '上次备份损坏，无法恢复。' : null
    }
    return { status, files, current, backup }
  }
  return {
    inspect: async target => (await inspect(target)).status,
    async apply(target, revision, change) {
      const { status, files, current, backup } = await inspect(target)
      if (revision !== status.revision) throw new Error('版本或内存设置已变化，请重新检查。')
      const next = requestedHeap(status, change)
      if (!current.damaged && sameHeap(status.current, next)) return status
      await fs.mkdir(files.dir, { recursive: true, mode: 0o700 })
      await checkedDirectory(files.dir)
      // Preserve the last good backup when recovering corrupt preferences.
      if (!current.damaged) await replace(files.backup, encode(files.key, status.current), backup.digest)
      await replace(files.current, encode(files.key, next), current.digest)
      return (await inspect(target)).status
    }
  }
}

// pzexe adds VM options before '--' to the JSON defaults. The Agent helper
// prepends its own options to this array without introducing a second '--'.
export async function runtimeLaunchArguments(base: string, config: FreezeConfig, machine = hardware()) {
  const args = frozenLaunchArguments(config.LaunchArguments, config.CachePath)
  const files = storage(base, config)
  if (!await checkedDirectory(files.dir, true)) return args
  const record = await readRecord(files.current, files.key)
  if (record.damaged) throw new Error(damagedMessage)
  const heap = record.data?.heap
  if (!heap) return args
  const error = conflict(machine.env) ?? heapIssue(heap, heapGuidance(machine.totalMb).ceilingMb)
  if (error) throw new Error(error)
  const retained = args.filter(arg => !heapOption.test(arg))
  const separator = retained.indexOf('--')
  const vm = separator < 0 ? [] : retained.slice(0, separator)
  const game = separator < 0 ? retained : retained.slice(separator + 1)
  return [...vm, ...heapFlags(heap), '--', ...game]
}
