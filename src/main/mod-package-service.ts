import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { IncrementalTarget } from '../shared/incremental'
import type { DownloadTask } from '../shared/mod-download'
import { selectWithDependencies } from '../shared/mod-download-plan'
import type { PackageApi, PackageItem, PackagePlan } from '../shared/mod-package'
import type { CompatibilityModRecord } from '../shared/types'
import { baselineRoots, checkedDirectory, fingerprintTree, readRegularFile, sha, verifyLayout } from './incremental-files'
import { checkReferences, resolveTarget } from './incremental-service'
import { planModLoadout } from './mod-loadout-planner'
import { withPackage } from './mod-package-archive'
import { commitPackages, directoryFor, readStore, summary, verifyRevision, type Destination, type Incoming, type Ownership } from './mod-package-store'
import { discoverLocalMods } from './mod-resolver'
import { groupModCandidates } from './mod-sources'
import { findDependencies } from './mod-download-dependencies'
import type { SteamLocations } from './mod-download-workshop'

type Options = {
  steam?: () => Promise<SteamLocations>
  downloads?: () => Promise<DownloadTask[]>
  base: string
  packageFor: (id: string) => Promise<{ path: string; task: DownloadTask }>
  target: (expected: string) => Promise<IncrementalTarget>
  check: () => Promise<void>
  checkThin: (active: IncrementalTarget, names: string[]) => Promise<void>
  after: (active: IncrementalTarget) => Promise<string | undefined>
}

async function catalog(target: Destination) {
  const before = await readRegularFile(target.baseline)
  const reserved = baselineRoots(before)
  if (await checkedDirectory(target.mods, true)) {
    await verifyLayout(target.mods)
    for (const entry of await fs.readdir(target.mods)) reserved.add(entry.toLowerCase())
  }
  const store = await readStore(target)
  const mods = (await discoverLocalMods(target.mods, target.version)).map(m => m.record)
  const fingerprint = sha(JSON.stringify([target.key, store.hash, sha(before), [...reserved].sort(), mods]))
  return { mods, store, before, reserved, fingerprint }
}

function sameOrigin(old: DownloadTask, task: DownloadTask) {
  return old.source === task.source && (old.source === 'Local' || (!!old.repositoryId && old.repositoryId === task.repositoryId))
}

type Candidate = { item: PackageItem; prior: Ownership | undefined; record: CompatibilityModRecord }
type SelectionContext = { current: CompatibilityModRecord[]; candidates: Candidate[]; version: string }

function planSelection(current: CompatibilityModRecord[], removed: Ownership[], added: CompatibilityModRecord[], version: string) {
  const rest = current.filter(record => !removed.some(row => path.basename(record.rootPath) === row.current.directory))
  const validation = planModLoadout([...rest, ...added], [], added.map(mod => mod.modId!), null, version)
  return validation.blockers.join('\n') || null
}

function checkSelection(current: CompatibilityModRecord[], removed: Ownership[], added: CompatibilityModRecord[], version: string) {
  if (added.length) {
    const issue = planSelection(current, removed, added, version)
    if (issue) throw new Error(issue)
  } else {
    const rest = current.filter(record => !removed.some(row => path.basename(record.rootPath) === row.current.directory))
    const dependent = rest.find(mod => !mod.sourceIssue && mod.require.some(id => removed.some(row => row.current.modId === id)))
    if (dependent) throw new Error('仍有已安装 MOD 依赖此项，请先核对。' + dependent.name)
  }
}

function selectedItems<T extends Candidate>(candidates: T[], ids: string[]) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw new Error('请选择有效的安装项。')
  const selected = candidates.filter(c => ids.includes(c.item.id))
  if (selected.length !== ids.length) throw new Error('所选安装项不在当前预览内。')
  return selected
}

function selectionIssue(current: CompatibilityModRecord[], selected: Candidate[], version: string) {
  const blocked = selected.find(c => c.item.blocker)
  if (blocked) return blocked.item.blocker
  return planSelection(current, selected.flatMap(c => c.prior ? [c.prior] : []), selected.map(c => c.record), version)
}

export function createPackageManager(options: Options): PackageApi {
  // The renderer receives only a nonce. Neither install roots nor archive paths
  // can be supplied by the renderer, a ZIP entry or a downloaded release.
  let preview: { token: string; taskId: string; fingerprint: string; created: number; target: string; context: SelectionContext } | undefined

  async function prepare(active: IncrementalTarget, task: DownloadTask, source: string, luaFiles: number) {
    const target = await resolveTarget(active)
    const state = await catalog(target)
    const records = (await discoverLocalMods(source, target.version)).map(m => m.record)
    const available = groupModCandidates(records)
    const existing = groupModCandidates(state.mods)
    const candidates = []
    for (const record of records) {
      const { modId, name, require: requires } = record
      const tree = await fingerprintTree(record.rootPath, true)
      const prior = state.store.rows.find(row => row.current.modId === modId)
      const sameId = modId ? existing.get(modId) ?? [] : []
      const external = requires.filter(id => !existing.has(id))
      const missing = external.filter(id => !available.has(id))
      const bundled = external.filter(id => available.has(id))
      const conflict = requires.find(id => {
        const found = existing.get(id) ?? available.get(id)
        return found && (found.length !== 1 || found[0].sourceUncertainty)
      })
      let blocker = record.sourceIssue || record.sourceUncertainty || null
      if (!blocker) {
        if (!modId || /[;,\r\n\u0000-\u001f]/.test(modId) || record.workshopId) blocker = '无法确认独立的本地 MOD 身份。'
        else if (requires.includes(modId)) blocker = '包内依赖存在循环，项目依赖自身。' + modId
        else if (available.get(modId)?.length !== 1) blocker = '包中有重复的 Mod ID。'
        else if (conflict) blocker = '依赖来源存在冲突或不适用。' + conflict
        else if (missing.length) blocker = '未找到必需依赖。' + missing.join('、')
        else if (prior) {
          if (sameId.length !== 1 || sameId[0].rootPath !== path.join(target.mods, prior.current.directory)) blocker = '受管目录缺失或 Mod ID 有冲突。'
          else if (!sameOrigin(prior.current.task, task)) blocker = '来源与原安装不同，拒绝替换。'
          else if (prior.current.digest === tree.digest || prior.current.task.sha256 === task.sha256) blocker = '此版本内容已安装。'
          else {
            try { await verifyRevision(sameId[0].rootPath, prior.current) }
            catch { blocker = '原有目录已被修改或无法核实，拒绝覆盖。' }
          }
        } else if (sameId.length || state.reserved.has(directoryFor(modId).toLowerCase())) blocker = '已有同名目录、基线或 Mod ID，不能接管。'
      }
      const id = sha(JSON.stringify([path.basename(record.rootPath), modId, tree.digest]))
      const item: PackageItem = {
        id, name, modId, files: tree.entries.length, bytes: tree.bytes, requires, bundled, missing, blocker, update: prior ? summary(prior) : null
      }
      candidates.push({ item, prior, record, tree })
    }
    const items = candidates.map(c => c.item)
    // Propagate blockers through the packaged dependency graph. Never allow
    // an otherwise valid add-on to bypass a blocked library in the same ZIP.
    const blocked = new Set(items.filter(item => item.blocker).map(item => item.modId))
    for (let i = 0; i < items.length; i++) {
      const prior = blocked.size
      for (const item of items) {
        if (item.blocker) continue
        const dependency = item.bundled.find(id => blocked.has(id))
        if (!dependency) continue
        item.blocker = '包内依赖不可安装。' + dependency
        blocked.add(item.modId)
      }
      if (prior === blocked.size) break
    }
    // Only block an individual choice when its mandatory bundle alone is
    // cyclic. Independent items remain installable and optional updates can
    // change the graph, so check the actual selection separately as well.
    const cycles = new Map<PackageItem, string>()
    for (const item of items) {
      if (item.blocker || !item.bundled.length) continue
      const group = selectedItems(candidates, selectWithDependencies(items, [], item.id))
      const records = group.map(c => c.record)
      const plan = planModLoadout(records, [], records.map(mod => mod.modId!), null, target.version)
      const loop = plan.issues.find(issue => issue.kind === 'cycle')
      if (loop) cycles.set(item, loop.message)
    }
    for (const [item, message] of cycles) item.blocker = message
    const fingerprint = sha(JSON.stringify([state.fingerprint, task, items, luaFiles]))
    return { state, target, items, candidates, fingerprint }
  }

  async function commit(active: IncrementalTarget, target: Destination, state: Awaited<ReturnType<typeof catalog>>,
    outgoing: Ownership[], incoming: Incoming[], message: string) {
    const recheck = async () => {
      const current = await resolveTarget(await options.target(target.root))
      if ((await catalog(current)).fingerprint !== state.fingerprint) throw new Error('目标 MOD 或基线已变化，请重新核对。')
      const names = outgoing.map(r => r.current.directory)
      if (names.length) {
        await options.checkThin(active, names)
        await checkReferences(target, names.map(name => ({ name })))
      }
      await options.check()
    }
    const receiptPath = await commitPackages(target, state.store, state.before, outgoing, incoming, recheck, options.base)
    const warning = await options.after(active)
    return { message: warning ? message + ' ' + warning : message, receiptPath }
  }

  return {
    async installed(expected) {
      const target = await resolveTarget(await options.target(expected))
      return (await readStore(target)).rows.map(summary)
    },
    async inspect(expected, taskId) {
      preview = undefined
      const active = await options.target(expected)
      const { path: archive, task } = await options.packageFor(taskId)
      return withPackage(options.base, archive, task.sha256!, async (dir, luaFiles): Promise<PackagePlan> => {
        const { items, candidates, state, fingerprint, target } = await prepare(active, task, dir, luaFiles)
        const token = randomUUID()
        const context = {
          current: state.mods, version: target.version,
          candidates: candidates.map(({ item, prior, record }) => ({ item, prior, record }))
        }
        preview = { token, taskId, fingerprint, created: Date.now(), target: expected, context }
        const warnings = ['仅复制选中的 MOD，不会自动启用。更新前会检查引用并保留原目录。']
        if (task.source === 'Local') warnings.push('本地 ZIP 的作者身份未核实。更新同 ID 项前，请确认新旧包来自同一作者。')
        return { token, task, target: target.root, items, luaFiles, warnings }
      })
    },
    async selection(token, ids) {
      const saved = preview
      if (!saved || saved.token !== token || Date.now() - saved.created > 10 * 60_000) {
        throw new Error('安装预览已过期，请重新预览。')
      }
      const { candidates, current, version } = saved.context
      return selectionIssue(current, selectedItems(candidates, ids), version)
    },
    async dependencies(expected, token) {
      const saved = preview
      if (!saved || saved.token !== token || saved.target !== expected || Date.now() - saved.created > 10 * 60_000) {
        throw new Error('安装预览已过期，请重新预览。')
      }
      const active = await options.target(expected)
      const { path: archive, task } = await options.packageFor(saved.taskId)
      const { fingerprint, target, items } = await withPackage(options.base, archive, task.sha256!,
        (dir, luaFiles) => prepare(active, task, dir, luaFiles))
      if (fingerprint !== saved.fingerprint) throw new Error('安装包、目标或基线已变化，请重新预览。')
      return findDependencies(options, target.version, task, [...new Set(items.flatMap(item => item.missing))])
    },
    async install(expected, token, ids, trusted) {
      const saved = preview
      preview = undefined
      if (!saved || saved.token !== token || saved.target !== expected || Date.now() - saved.created > 10 * 60_000) throw new Error('安装预览已过期，请重新预览。')
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw new Error('请选择有效的安装项。')
      await options.check()
      const active = await options.target(expected)
      const { path: archive, task } = await options.packageFor(saved.taskId)
      return withPackage(options.base, archive, task.sha256!, async (dir, luaFiles) => {
        if (luaFiles && trusted !== true) throw new Error('请先核对并确认信任含 Lua 的安装包。')
        const { target, state, candidates, fingerprint } = await prepare(active, task, dir, luaFiles)
        if (saved.fingerprint !== fingerprint) throw new Error('安装包、目标或基线已变化，请重新预览。')
        const selected = selectedItems(candidates, ids)
        const issue = selectionIssue(state.mods, selected, target.version)
        if (issue) throw new Error(issue)
        const outgoing = selected.flatMap(c => c.prior ? [c.prior] : [])
        const incoming = selected.map(({ record, tree }) => ({ task, tree, source: record.rootPath, modId: record.modId!, name: record.name }))
        return commit(active, target, state, outgoing, incoming, '已安装 ' + selected.length + ' 项。需要时请到 MOD 中心启用。')
      })
    },
    async change(expected, id, action) {
      if (action !== 'uninstall' && action !== 'rollback') throw new Error('无效的安装操作。')
      await options.check()
      const active = await options.target(expected)
      const target = await resolveTarget(active)
      const state = await catalog(target)
      const row = state.store.rows.find(row => row.current.id === id)
      if (!row) throw new Error('安装记录已变化，请刷新。')
      const matches = state.mods.filter(mod => mod.modId === row.current.modId)
      if (matches.length !== 1 || matches[0].rootPath !== path.join(target.mods, row.current.directory)) throw new Error('MOD 身份不一致或有冲突，请先核对。')
      if (action === 'uninstall') {
        checkSelection(state.mods, [row], [], target.version)
        return commit(active, target, state, [row], [], '已卸载，原目录保留在本次操作备份中。')
      }
      const prev = row.previous
      if (!prev) throw new Error('没有可回滚的版本。')
      const folder = path.join(state.store.root, prev.operation, 'old')
      const source = path.join(folder, prev.directory)
      const tree = await verifyRevision(source, prev)
      await verifyLayout(folder)
      const prior = (await discoverLocalMods(folder, target.version)).find(m => m.record.rootPath === source)?.record
      if (!prior || prior.modId !== prev.modId || prior.sourceIssue || prior.sourceUncertainty) throw new Error('备份 MOD 身份已变化。')
      checkSelection(state.mods, [row], [prior], target.version)
      return commit(active, target, state, [row], [{ source, tree, name: prev.name, modId: prev.modId, task: prev.task }], '已回滚到上一版本。')
    }
  }
}
