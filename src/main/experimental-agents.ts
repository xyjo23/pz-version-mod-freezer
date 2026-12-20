import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { AgentApi, AgentIdentity, AgentLaunch, AgentSource } from '../shared/experimental-agents'
import type { IncrementalTarget } from '../shared/incremental'
import type { FreezeConfig } from '../shared/types'
import { assertSegment, checkedDirectory, fingerprintTree, inspectPath, sha } from './incremental-files'
import { replace, resolveTarget } from './incremental-service'
import { readJavaRuntimeEvidence } from './java-archive-analysis'
import { classPattern, discoverZombieBuddy, readPremain, snapshotFile, zombiePremain } from './experimental-agent-inspect'
import { checkedNative, installNative, nativeDestination, nativeSource, removeNative, validateNative, type NativeReceipt } from './zombiebuddy-native'

type Options = {
  base: string
  target(expected: string): Promise<IncrementalTarget>
  check(): Promise<void>
  pickJar(): Promise<string | null>
}
type ModReceipt = { folder: string; digest: string }
type Entry = AgentIdentity & { id: string; enabled: boolean; owned?: NativeReceipt; mod?: ModReceipt }
type Scope = { config: FreezeConfig; key: string; dir: string; ledger: string; mods: string }
type Ticket = {
  scope: string; file: string; source: AgentSource; token: string
  expires: number; state: string; before: string | null
}

const maxEntries = 12
const agentId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const normalize = (file: string) => path.resolve(file).toLowerCase()
const binary = (scope: Scope, id: string) => path.join(scope.dir, id + '.jar')
const saved = (key: string, entries: Entry[]) => JSON.stringify({ schema: 1, key, entries, digest: sha(JSON.stringify(entries)) })

function storage(base: string, config: FreezeConfig): Scope {
  // Keep this namespace independent of the file-storage mode. Converting a
  // verified version into a deduplicated build must not transfer authorizations
  // to new copies or make the original build's settings disappear.
  const key = sha(JSON.stringify([normalize(config.FreezeRoot), config.Version, config.BuildID, config.GameJarSHA256, config.Created]))
  const dir = path.join(base, 'experimental-agents', key)
  return { config, key, dir, ledger: path.join(dir, 'agents.json'), mods: path.join(config.CachePath, 'mods') }
}

function validateIdentity(row: Entry) {
  assertSegment(row.name)
  if (typeof row.id !== 'string' || !agentId.test(row.id) || typeof row.enabled !== 'boolean' ||
      typeof row.sha256 !== 'string' || !/^[0-9A-F]{64}$/.test(row.sha256) ||
      !Number.isInteger(row.bytes) || row.bytes < 1 || row.bytes > 128 * 1024 ** 2 ||
      !Number.isInteger(row.classMajor) || row.classMajor < 45 || row.classMajor > 144 ||
      typeof row.premain !== 'string' || !classPattern.test(row.premain) || row.premain.length > 256 ||
      row.name.length > 255 || !/\.jar$/i.test(row.name) || /[\u202a-\u202e\u2066-\u2069]/.test(row.name) ||
      !['jar', 'zombiebuddy', 'zombiebuddy-native'].includes(row.source) ||
      (row.source !== 'jar') !== (row.premain === zombiePremain)) throw new Error('插件登记内容无效。')
  if (row.source === 'zombiebuddy-native') {
    validateNative(row)
    if (row.mod !== undefined) {
      assertSegment(row.mod.folder)
      if (!/^[0-9A-F]{64}$/.test(row.mod.digest)) throw new Error('ZombieBuddy 缓存记录无效。')
    }
    if (!row.owned || typeof row.owned !== 'object' || Array.isArray(row.owned)) throw new Error('原生安装记录无效。')
  } else if (row.native || row.owned) throw new Error('插件登记与加载方式不符。')
}

async function registry(scope: Scope) {
  if (!await inspectPath(scope.ledger)) return { entries: [] as Entry[], before: null }
  const { bytes, digest } = await snapshotFile(scope.ledger, 128 * 1024)
  const { entries } = JSON.parse(bytes.toString('utf8')) as { entries: Entry[] }
  if (!Array.isArray(entries) || entries.length > maxEntries || bytes.toString('utf8') !== saved(scope.key, entries)) {
    throw new Error('本机插件登记损坏或与当前版本不符，已停止加载。')
  }
  entries.forEach(validateIdentity)
  for (const key of ['sha256', 'premain', 'id'] as const) {
    if (new Set(entries.map(e => e[key])).size !== entries.length) throw new Error('插件登记中出现重复项。')
  }
  return { entries, before: digest }
}

export async function readRuntime(config: FreezeConfig) {
  const jre = path.join(config.GamePath, 'jre64')
  await checkedDirectory(jre)
  const release = await inspectPath(path.join(jre, 'release'))
  if (!release?.isFile() || release.size > 1024n * 1024n) throw new Error('无法读取本版游戏的 Java 版本。')
  const runtime = await readJavaRuntimeEvidence(config.GamePath)
  if (!runtime) throw new Error('无法确认本版游戏的 Java 运行时。')
  return runtime
}

async function review(scope: Scope, source: AgentSource, picked: string) {
  const file = source !== 'jar'
    ? await discoverZombieBuddy(scope.mods, scope.config.Version!)
    : picked
  if (!/\.jar$/i.test(file) || /(?:^|[\\/])(?:saves|workshop|steamapps)[\\/]/i.test(file)) {
    throw new Error('请从独立本地目录选择 JAR，勿使用存档、Steam 或工坊路径。')
  }
  const { bytes, identity, digest: sha256 } = await snapshotFile(file)
  const { classMajor, premain } = await readPremain(bytes)
  if (source !== 'jar' && premain !== zombiePremain) throw new Error('入口类与 ZombieBuddy 不符。')
  if (source === 'jar' && premain === zombiePremain) throw new Error('请通过自动查找 ZombieBuddy 核对当前版本的 MOD 来源。')
  const runtime = await readRuntime(scope.config)
  if (classMajor > runtime.classMajor) throw new Error('此插件需要 Java ' + (classMajor - 44) + ' 或更新版本，游戏为 ' + runtime.version + '。')
  const info: AgentIdentity = { source, premain, classMajor, name: path.basename(file), bytes: bytes.length, sha256 }
  const dll = source === 'zombiebuddy-native' ? await nativeSource(file, info) : undefined
  if (dll) await nativeDestination(scope.config.GamePath, scope.config.LaunchArguments)
  return { info, file, bytes, dll: dll?.bytes, runtime: runtime.version, state: sha(JSON.stringify([identity, file, info, runtime, dll?.identity])) }
}

async function checkedCopy(scope: Scope, row: Entry) {
  if (row.source === 'zombiebuddy-native') {
    const source = await discoverZombieBuddy(scope.mods, scope.config.Version!)
    if (row.mod) {
      const root = path.join(scope.mods, row.mod.folder)
      if (source !== path.join(root, 'libs', 'ZombieBuddy.jar') || (await fingerprintTree(root, true)).digest !== row.mod.digest) {
        throw new Error('ZombieBuddy 缓存已变化，请在独立管理页检查并修复。')
      }
    }
    const jar = await snapshotFile(source)
    if (jar.digest !== row.sha256) throw new Error('当前 MOD 与原生加载器版本不同，请在 ZombieBuddy 管理中更新或修复。')
    await nativeSource(source, { ...row })
    return checkedNative(scope.config.GamePath, row.owned!, row.native!.version)
  }
  const file = binary(scope, row.id)
  const { bytes, digest } = await snapshotFile(file)
  if (digest !== row.sha256 || bytes.length !== row.bytes) throw new Error('已安装插件内容变化，请停用并核对该文件。')
  const header = await readPremain(bytes)
  if (header.classMajor !== row.classMajor || header.premain !== row.premain) throw new Error('插件入口与登记状态不符。')
  if (row.source === 'zombiebuddy') {
    const source = await discoverZombieBuddy(scope.mods, scope.config.Version!)
    if ((await snapshotFile(source)).digest !== digest) throw new Error('ZombieBuddy 的 MOD 来源有更新，请移除后重新导入。')
  }
  return file
}

function checkEnvironment() {
  if (Object.entries(process.env).some(([name, value]) =>
    /^(JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS)$/i.test(name) && value?.trim())) {
    throw new Error('已有 Java 环境选项，无法安全合并。请先停用实验插件或核对现有环境。')
  }
}

async function launchPlan(scope: Scope, rows: Entry[]): Promise<AgentLaunch | null> {
  const enabled = rows.filter(r => r.enabled)
  if (!enabled.length) return null
  checkEnvironment()
  const runtime = await readRuntime(scope.config)
  const bin = path.join(scope.config.GamePath, 'jre64', 'bin')
  await checkedDirectory(bin)
  if (/[;"\r\n]/.test(bin)) throw new Error('游戏 Java 运行时路径不能包含分号或引号。')
  for (const library of ['java.dll', 'jli.dll', 'instrument.dll']) {
    const stat = await inspectPath(path.join(bin, library))
    if (!stat?.isFile()) throw new Error('本版 Java 运行时缺少 ' + library + '。')
  }
  // Never merge with external launch agents configured by the game or user.
  const launcher = path.join(scope.config.GamePath, 'ProjectZomboid64.json')
  const current = await inspectPath(launcher) ? (await snapshotFile(launcher, 1024 * 1024)).bytes.toString('utf8') : ''
  if (/-(?:javaagent|agentlib|agentpath):/i.test(current + '\n' + (scope.config.LaunchArguments ?? []).join('\n'))) {
    throw new Error('游戏已配置外部 Java 或原生 Agent，请先避免重复加载。')
  }
  const options: string[] = []
  for (const row of enabled) {
    if (row.classMajor > runtime.classMajor) throw new Error(row.name + ' 与当前 Java 版本不匹配。')
    const file = await checkedCopy(scope, row)
    if (/[="'\r\n]/.test(file)) throw new Error('插件路径不能包含引号或等号。')
    // The native loader starts the JAR itself. Use its verified absolute path.
    options.push((row.native ? '-agentpath:' : '-javaagent:') + file)
  }
  if (Buffer.byteLength(options.join(' ')) > 8000) throw new Error('插件启动选项过长，请减少启用的插件。')
  const digest = sha(JSON.stringify([scope.key, enabled, options, bin, runtime]))
  return { names: enabled.map(e => e.native ? 'ZombieBuddy ' + e.native.version + ' · zbNative.dll' : e.name), options, bin, digest }
}

// Both workspaces share the same per-build ledger. The dedicated manager
// commits only after it has staged and verified the complete MOD and pair.
export async function nativeRecord(base: string, config: FreezeConfig) {
  const scope = storage(base, config)
  await checkedDirectory(scope.dir, true)
  const { entries, before } = await registry(scope)
  const entry = entries.find(row => row.source === 'zombiebuddy-native')
  const conflict = entries.some(row => row.source === 'zombiebuddy')
    ? '此版本已登记旧版 JAR，请先在实验插件中停用并移除旧登记。'
    : !entry && entries.length >= maxEntries ? '启动插件数量已达到上限。' : null
  return {
    key: scope.key, before, entry, conflict,
    async commit(info: AgentIdentity, owned: NativeReceipt, mod: ModReceipt) {
      if (entry?.enabled || conflict) throw new Error(conflict ?? '请先停用 ZombieBuddy。')
      const row = { ...info, owned, mod, id: entry?.id ?? randomUUID(), enabled: false }
      validateIdentity(row)
      await checkedNative(config.GamePath, owned, info.native!.version)
      const rows = entry ? entries.map(e => e === entry ? row : e) : [...entries, row]
      await checkedDirectory(scope.dir, true)
      await fs.mkdir(scope.dir, { recursive: true, mode: 0o700 })
      await checkedDirectory(scope.dir)
      await replace(scope.ledger, saved(scope.key, rows), before)
    }
  }
}

// A new build has its own identity. Carry over the MOD sources, never
// orphan a pair installed by this launcher in an unrelated game directory.
export async function managedNativeExclusions(base: string, config: FreezeConfig): Promise<string[]> {
  const scope = storage(base, config)
  if (!await checkedDirectory(scope.dir, true)) return []
  const entry = (await registry(scope)).entries.find(row => row.source === 'zombiebuddy-native')
  if (!entry) return []
  await checkedNative(config.GamePath, entry.owned!, entry.native!.version)
  return ['ZombieBuddy.jar', 'zbNative.dll']
}

// This entry point belongs exclusively to the main-process launch guard.
// Thin/Steam/external versions cannot inherit another build's opt-in.
export async function agentLaunch(base: string, config: FreezeConfig): Promise<AgentLaunch | null> {
  if (!config.ManagerRoot || config.StorageMode === 'ThinReference' ||
      normalize(path.dirname(config.FreezeRoot)) !== normalize(path.join(config.ManagerRoot, 'frozen'))) return null
  const scope = storage(base, config)
  if (!await checkedDirectory(scope.dir, true)) return null
  const { entries } = await registry(scope)
  if (!entries.some(e => e.enabled)) return null
  await resolveTarget({ managerRoot: config.ManagerRoot, config })
  return launchPlan(scope, entries)
}

// pzexe accepts VM options before "--". JAVA_TOOL_OPTIONS would also load
// the agent in Java subprocesses such as Viewpoint's collector probe.
export function agentArguments(launch: AgentLaunch, args: string[]) {
  return args.includes('--') ? [...launch.options, ...args] : [...launch.options, '--', ...args]
}

export function agentEnvironment(launch: AgentLaunch): NodeJS.ProcessEnv {
  checkEnvironment()
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'JAVA_TOOL_OPTIONS') delete env[name]
  const key = Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  env[key] = launch.bin + (env[key] ? path.delimiter + env[key] : '')
  return env
}

export function createExperimentalAgents(options: Options): AgentApi {
  let ticket: Ticket | null = null
  async function selected(expected: string) {
    if (!expected || expected === 'Steam') throw new Error('请先选择本库完整或去重冻结版。')
    const target = await options.target(expected)
    if (target.config.FreezeRoot !== expected) throw new Error('冻结版本已切换。')
    await resolveTarget(target)
    const scope = storage(options.base, target.config)
    await checkedDirectory(scope.dir, true)
    return scope
  }
  async function save(expected: string, scope: Scope, rows: Entry[], before: string | null) {
    await options.check()
    if ((await selected(expected)).key !== scope.key) throw new Error('冻结版身份已变化。')
    await replace(scope.ledger, saved(scope.key, rows), before)
  }
  return {
    async list(expected) {
      const scope = await selected(expected)
      const { entries } = await registry(scope)
      const output = []
      for (const row of entries) {
        let issue = null
        try { await checkedCopy(scope, row) }
        catch (error) { issue = error instanceof Error ? error.message : String(error) }
        const { owned: _receipt, ...identity } = row
        output.push({ ...identity, issue })
      }
      return { entries: output }
    },
    async preview(expected, source) {
      ticket = null
      if (source !== 'jar' && source !== 'zombiebuddy' && source !== 'zombiebuddy-native') throw new Error('未知插件来源。')
      const scope = await selected(expected)
      const picked = source === 'jar' ? await options.pickJar() : ''
      if (picked === null) return null
      const { entries, before } = await registry(scope)
      if (entries.length >= maxEntries) throw new Error('单版本最多登记 12 个实验插件。')
      const { file, state, info, runtime } = await review(scope, source, picked)
      if (entries.some(e => e.sha256 === info.sha256 || e.premain === info.premain)) {
        throw new Error('同一插件或入口类已登记。如需更新，请先停用并移除旧副本。')
      }
      const token = randomUUID()
      ticket = { token, file, source, scope: scope.key, state, before, expires: Date.now() + 600_000 }
      return { ...info, token, path: file, runtime, gameDirectory: info.native ? scope.config.GamePath : undefined }
    },
    async install(expected, token, trusted) {
      const previous = ticket
      ticket = null
      if (!previous || previous.token !== token || previous.expires < Date.now() || trusted !== true) {
        throw new Error('请重新预览并明确确认信任此文件。')
      }
      const scope = await selected(expected)
      const { entries, before } = await registry(scope)
      if (scope.key !== previous.scope || before !== previous.before) throw new Error('版本或登记有变化，请重新预览。')
      const { state, info, bytes, dll } = await review(scope, previous.source, previous.file)
      if (state !== previous.state) throw new Error('来源在预览后已变化，请重新预览。')
      const row: Entry = { ...info, id: randomUUID(), enabled: false }
      if (dll) row.owned = {}
      validateIdentity(row)
      await options.check()
      await fs.mkdir(scope.dir, { recursive: true, mode: 0o700 })
      await checkedDirectory(scope.dir)
      if (dll && row.owned) {
        const rows = [...entries, row]
        let digest = before
        await installNative(scope.config.GamePath, bytes, dll, row.owned, async () => {
          await save(expected, scope, rows, digest)
          digest = sha(saved(scope.key, rows))
        })
        return '已在当前游戏副本安装 ZombieBuddy.jar 和 zbNative.dll，默认停用。'
      }
      const file = binary(scope, row.id)
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
      try {
        if ((await snapshotFile(file)).digest !== row.sha256) throw new Error('独立副本复核失败。')
        await save(expected, scope, [...entries, row], before)
      } catch (error) {
        if (await snapshotFile(file).then(v => v.digest === row.sha256, () => false)) await fs.unlink(file)
        throw error
      }
      return '已导入独立副本，当前未启用。'
    },
    async change(expected, id, action, trusted) {
      const scope = await selected(expected)
      const { entries, before } = await registry(scope)
      const row = entries.find(e => e.id === id)
      if (!row || !['enable', 'disable', 'remove'].includes(action)) throw new Error('插件或操作无效。')
      if (action === 'remove') {
        if (row.enabled || trusted !== true) throw new Error('请先停用插件并确认移除。')
        if (row.native) {
          await options.check()
          const kept = await removeNative(scope.config.GamePath, row.owned!, row.native.version)
          await save(expected, scope, entries.filter(e => e !== row), before)
          return kept.length ? '已取消登记。无法确认归属，已保留 ' + kept.join('、') : '已移除本启动器安装的原生文件。'
        }
        await save(expected, scope, entries.filter(e => e !== row), before)
        const file = binary(scope, row.id)
        try {
          if ((await snapshotFile(file)).digest === row.sha256) {
            await fs.unlink(file)
            return '已移除独立副本，原来源不变。'
          }
        } catch { /* An unverified file must not be deleted. */ }
        return '已取消登记。无法确认副本状态，原位置如有文件则已保留。' + file
      }
      if (action === 'enable') {
        if (trusted !== true || row.enabled) throw new Error('请先核对插件并确认启用。')
        row.enabled = true
        await launchPlan(scope, entries)
      } else row.enabled = false
      await save(expected, scope, entries, before)
      return row.enabled ? '已为当前冻结版启用，下次启动仍须通过守卫检查。' : '已停用此插件。'
    }
  }
}
