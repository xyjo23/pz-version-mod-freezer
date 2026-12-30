import path from 'node:path'
import type { FreezeConfig, FreezeVersionSummary, LauncherSnapshot } from '../shared/types'
import type { WorldApi, WorldIndex, WorldRef, WorldRow } from '../shared/world-library'
import { checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { discoverLocalMods, normalizeModId } from './mod-resolver'
import { groupModCandidates, unresolvedModSource } from '../shared/mod-sources'
import { atomicWriteJsonIfChanged } from './safe-write'
import { createSaveBackup, interruptedSaveSwitches, listSaves } from './save-center'
import { continuationTarget, type WorldIntent } from './world-continue'

type Version = FreezeVersionSummary
type Binding = { key: string; digest: string | null; date: string; backup?: string; saveId?: string }
type Entry = { row: WorldRow; version: Version; saveId: string; digest: string; intent: WorldIntent; ids: string[] }
const hash = (...values: unknown[]) => sha(JSON.stringify(values))
const pinPath = (base: string, key: string) => path.join(base, 'world-bindings', key + '.json')
const optional = async (file: string) => {
  if (!(await checkedDirectory(path.dirname(file), true)) || !(await inspectPath(file))) return null
  return readRegularFile(file)
}
const parse = (contents: Buffer) => JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''))
const same = (a?: string, b?: string) => !!a && !!b && path.relative(a, b) === ''
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)
export const worldModIds = (file: Buffer | null) => [...new Set(
  [...(file?.toString('utf8').replace(/^\uFEFF/, '') ?? '').matchAll(/^[ \t]*mods?[ \t]*=[ \t]*([^\r\n]+)/gim)]
    .flatMap(match => match[1].split(/[;,]/)).map(normalizeModId).filter(Boolean)
)]

// Hash the registered environment, not every game file on every visit. The
// normal launch guard independently verifies actual content and selected mods.
async function environment(base: string, v: Version) {
  const root = v.freezeRoot
  const c: FreezeConfig = parse(await readRegularFile(path.join(root, 'metadata', 'freeze.json')))
  const identity = [path.resolve(root).toLowerCase(), c.Version, c.BuildID]
  const agents = hash(...identity, c.GameJarSHA256, c.Created)
  const runtime = hash(...identity, c.GameJarSHA256 || c.BaseGameJarSHA256, c.Created)
  const inputs = [
    path.join(root, 'manifests', 'game.sha256.csv'), path.join(root, 'manifests', 'mods.sha256.csv'),
    path.join(base, 'experimental-agents', agents, 'agents.json'), path.join(base, 'runtime-settings', runtime, 'heap.json')
  ]
  const values = await Promise.all(inputs.map(async file => {
    const data = await optional(file)
    return data ? sha(data) : null
  }))
  return hash(identity, c.Created, c.Revision, c.GameJarSHA256, c.BaseGameJarSHA256, c.BaseFreezeRoot,
    v.storageMode, c.ReferencedMods, values)
}

async function scan(base: string, versions: Version[], onlyRoot?: string, interrupted?: WorldIndex['interrupted']) {
  const warnings: string[] = []
  const entries: Entry[] = []
  for (const v of versions) {
    if (v.origin !== 'Managed' || (onlyRoot && !same(v.freezeRoot, onlyRoot))) continue
    try {
      const root = v.freezeRoot
      if (!v.managerRoot || !v.cachePath || !same(path.dirname(root), path.join(v.managerRoot, 'frozen')) ||
          !same(v.cachePath, path.join(root, 'cache')) || !v.isHealthy || v.shareInstallStatus === 'Quarantined') {
        throw new Error('版本目录异常或尚未通过验证。')
      }
      // A directory switch can be interrupted after the last visible save
      // has moved away. Only the home index checks the active version.
      if (interrupted && v.isActive) {
        try {
          const pending = await interruptedSaveSwitches({ managerRoot: v.managerRoot, cachePath: v.cachePath,
            source: 'Frozen', managed: true, version: v.version, buildId: v.buildId ?? 'unknown' })
          for (const item of pending) interrupted.push({ target: root, mode: item.mode, name: item.name })
        } catch { warnings.push(v.name + ' · 未能核对中断的存档替换，请到存档中心检查。') }
      }
      const saves = await listSaves(path.join(v.cachePath, 'Saves'), warnings)
      if (!saves.length) continue
      const env = await environment(base, v)
      const provenance = await optional(path.join(root, 'metadata', 'world-copy.json'))
      const copy = provenance && parse(provenance)
      for (const save of saves) {
        if (/^Multiplayer/i.test(save.mode)) continue
        try {
          const key = hash(path.resolve(save.folder).toLowerCase())
          const context = path.join(save.folder, 'mods.txt')
          const contents = await optional(context)
          const digest = hash(env, contents ? sha(contents) : null)
          const raw = await optional(pinPath(base, key))
          const binding: Binding | null = raw && parse(raw)
          if (raw && (!binding || binding.key !== key || typeof binding.date !== 'string' ||
              (binding.digest !== null && !/^[A-F0-9]{64}$/.test(binding.digest)))) throw new Error('绑定记录损坏。')
          const intent = { home: root, game: v.gamePath ?? '', cache: v.cachePath, context, version: v.version }
          let reason = ''
          if (!contents) reason = '该世界没有独立的 mods.txt，请在游戏内手动选择。'
          else if (v.storageMode === 'ThinReference') reason = '引用版共享游戏文件，请在游戏内手动选择。'
          else if (versions.some(other => other !== v && same(other.gamePath, v.gamePath))) {
            reason = '该游戏目录还被其他版本使用，请在游戏内手动选择世界。'
          } else {
            try { await continuationTarget(intent) } catch (e) { reason = errorText(e) }
          }
          const state = !binding?.digest ? 'none' : binding.digest === digest && binding.saveId === save.id ? 'current' : 'changed'
          if (state === 'changed') reason = binding?.saveId !== save.id
            ? '存档目录已替换或旧绑定缺少目录记录。请核对世界后重新绑定或解绑。'
            : '绑定后版本、运行设置或 MOD 清单已变化，请先检查，再重新绑定或解绑。'
          const ids = worldModIds(contents)
          const row: WorldRow = {
            name: save.name, mode: save.mode, modifiedAt: save.modifiedAt, savePath: save.folder, saveId: save.id,
            version: v.version, versionName: v.name, buildId: v.buildId ?? '', target: root,
            contextPath: contents ? context : null, key, revision: hash(save.id, digest, binding),
            binding: state, boundAt: binding?.digest ? binding.date : undefined,
            copy: copy?.mode === save.mode && copy.name === save.name && ['trial', 'restore'].includes(copy.action)
              ? copy.action : undefined,
            modCount: ids.length, canContinue: !reason, reason
          }
          entries.push({ row, saveId: save.id, digest, version: v, intent, ids })
        } catch (e) { warnings.push(v.name + ' / ' + save.name + ' · ' + errorText(e)) }
      }
    } catch (e) { warnings.push(v.name + ' · ' + errorText(e)) }
  }
  return { entries, warnings }
}

export async function copiedWorld(base: string, version: Version) {
  const { entries, warnings } = await scan(base, [version])
  if (entries.length !== 1) throw new Error(warnings.join(' ') || '未能识别独立世界副本。')
  return entries[0].row
}

export async function resolveWorld(base: string, versions: Version[], ref: WorldRef, onlyRoot?: string) {
  const { entries } = await scan(base, versions, onlyRoot)
  const selected = entries.filter(item => item.row.key === ref?.key)
  if (selected.length !== 1 || selected[0].row.revision !== ref.revision) throw new Error('世界、环境或绑定已变化，请刷新世界列表。')
  return selected[0]
}

export async function resolveContinuation(base: string, versions: Version[], ref: WorldRef, root?: string, context?: string) {
  const { row, intent } = await resolveWorld(base, versions, ref, root)
  if (!row.canContinue || row.contextPath !== context || !same(row.target, root)) {
    throw new Error(row.reason || '当前版本或检查清单与所选世界不一致。')
  }
  return intent
}

export function createWorldLibrary(options: {
  base: string; versions: () => Promise<Version[]>; idle: () => Promise<void>
  activate: (root: string) => Promise<LauncherSnapshot>
}): WorldApi {
  const { base, versions, idle, activate } = options
  const find = async (ref: WorldRef) => resolveWorld(base, await versions(), ref)
  // Only the main process chooses the root. A home-page check must not activate
  // another version, read all installed assets, or trust a renderer-supplied path.
  let roots = new Map<string, string>()
  return {
    async list(): Promise<WorldIndex> {
      const interrupted: NonNullable<WorldIndex['interrupted']> = []
      const { entries, warnings } = await scan(base, await versions(), undefined, interrupted)
      roots = new Map(entries.map(({ row }) => [row.key, row.target]))
      return { ...(interrupted.length && { interrupted }), worlds: entries.map(e => e.row).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)), warnings }
    },
    async check(ref) {
      const root = roots.get(ref?.key)
      if (!root) throw new Error('请先刷新世界列表。')
      const { row, ids, intent } = await resolveWorld(base, await versions(), ref, root)
      if (!row.contextPath) throw new Error('此世界没有独立的 MOD 清单。')
      if (!ids.length) return { missing: [], ambiguous: [] }
      const records = (await discoverLocalMods(path.join(intent.cache, 'mods'), row.version, true)).map(m => m.record)
      const issue = unresolvedModSource(records)
      if (issue) throw new Error(issue)
      const groups = groupModCandidates(records)
      const uncertain = ids.find(id => groups.get(id)?.some(m => m.sourceUncertainty))
      if (uncertain) throw new Error('无法确认 ' + uncertain + ' 的版本兼容性，请打开启动检查。')
      const current = await optional(row.contextPath)
      if (!current || hash(worldModIds(current)) !== hash(ids)) throw new Error('MOD 清单已变化，请刷新世界列表。')
      return { missing: ids.filter(id => !groups.has(id)), ambiguous: ids.filter(id => (groups.get(id)?.length ?? 0) > 1) }
    },
    async bind(ref, enabled) {
      if (typeof enabled !== 'boolean') throw new Error('请选择绑定或解除绑定。')
      await idle()
      const { version: v, row, digest, saveId } = await find(ref)
      const pin: Binding = { key: row.key, saveId, date: new Date().toISOString(), digest: enabled ? digest : null }
      if (enabled) {
        if (!row.contextPath) throw new Error('无法绑定没有 MOD 清单的世界。')
        const change = await createSaveBackup({
          managerRoot: v.managerRoot!, cachePath: v.cachePath!, version: v.version, buildId: row.buildId, source: 'Frozen', managed: true
        }, saveId, async () => { await idle(); await find(ref) })
        pin.backup = change.path
      }
      await find(ref)
      await atomicWriteJsonIfChanged(pinPath(base, row.key), pin)
      return enabled ? '已绑定当前环境并备份世界，可在存档中心预览和恢复。' : '已解除绑定，原有备份仍保留。'
    },
    async prepare(ref, action) {
      if (!['continue', 'review', 'saves'].includes(action)) throw new Error('未知的世界操作。')
      await idle()
      const { row, version } = await find(ref)
      if (action === 'continue' && !row.canContinue) throw new Error(row.reason)
      if (action !== 'saves' && !row.contextPath) throw new Error('没有可检查的存档清单。')
      if (!version.isActive) {
        const next = await activate(row.target)
        if (next.activeSource !== 'Frozen' || !same(next.config?.FreezeRoot, row.target)) throw new Error('切换版本失败。')
      }
      return (await find(ref)).row
    }
  }
}
