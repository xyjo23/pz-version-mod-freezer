import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalTarget } from '../shared/incremental'
import type { ModRepairIssue, ModRepairOptions, ModRepairPreview, ModRepairRequest, ModRepairScan } from '../shared/mod-repair'
import type { CompatibilityModRecord } from '../shared/types'
import { assertSegment, baselineRoots, checkedDirectory, fingerprintTree, inspectPath, readRegularFile, sha, verifyLayout, type Tree } from './incremental-files'
import { readStore, type Destination } from './mod-package-store'
import { discoverLocalMods, normalizeModId } from './mod-resolver'
import { extraFile, key, matches, parseManifest, samePath, sourceIndex, type Candidate, type RepairServices } from './mod-repair-sources'
import { listSaves } from './save-center'

type Problem = { issue: ModRepairIssue; sources: Candidate[]; old?: Tree }
export type Change = { name: string; old?: Tree; restore: boolean; source: Candidate }

export function validateOptions(value: ModRepairOptions) {
  if (!value || typeof value !== 'object' || (value.contextPath !== undefined && typeof value.contextPath !== 'string') ||
      (value.modId !== undefined && (typeof value.modId !== 'string' || value.modId.length > 512 || /[\r\n\0]/.test(value.modId))) ||
      [value.archives, value.workshop].some(flag => flag !== undefined && typeof flag !== 'boolean')) {
    throw new Error('修复范围无效。')
  }
  const modId = normalizeModId(value.modId ?? '')
  if (!modId && value.modId?.trim()) throw new Error('请填写有效的 Mod ID。')
  return { contextPath: value.contextPath || '', modId, workshop: !!value.workshop, archives: !!value.archives }
}

async function scope(target: Destination, context: string, warnings: string[]) {
  const contexts: ModRepairScan['contexts'] = []
  let file = path.join(target.mods, 'default.txt')
  for (const save of await listSaves(path.join(target.root, 'cache', 'Saves'), warnings)) {
    const mods = path.join(save.folder, 'mods.txt')
    if ((await inspectPath(mods))?.isFile()) contexts.push({ path: save.folder, name: save.mode + ' / ' + save.name })
  }
  if (context) {
    const match = contexts.find(row => samePath(row.path, context) || samePath(path.join(row.path, 'mods.txt'), context))
    if (!match || !path.isAbsolute(context)) throw new Error('未找到当前版本内的世界清单，请重新选择。')
    file = path.join(match.path, 'mods.txt')
  }
  const bytes = await inspectPath(file) ? await readRegularFile(file) : Buffer.alloc(0)
  const ids = new Set<string>()
  for (const line of bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*mods?\s*=\s*(.*?)\s*$/i.exec(line)
    if (match) match[1].split(/[;,]/).map(normalizeModId).filter(Boolean).forEach(id => ids.add(id))
  }
  return { contexts, ids, hash: sha(bytes) }
}

function problem(kind: ModRepairIssue['kind'], modId: string | null, directory: string | null, reason: string,
  sources: Candidate[], blocker?: string, old?: Tree): Problem {
  const choices = sources.map(row => row.choice)
  const issue: ModRepairIssue = {
    id: sha(JSON.stringify([kind, modId, directory])), modId, kind, directory, reason, choices, requiredBy: [], path: [],
    recommended: choices.length === 1 ? choices[0].id : null,
    blocker: blocker || (!choices.length ? (directory ? '找不到与原始基线完全一致的副本。' : '无可用来源，请前往下载管理器补充。') : null)
  }
  return { issue, sources, old }
}

export async function inspectMods(services: RepairServices, input: IncrementalTarget, target: Destination, raw: ModRepairOptions) {
  const options = validateOptions(raw)
  const warnings: string[] = []
  const { contexts, ids, hash } = await scope(target, options.contextPath, warnings)
  const before = await readRegularFile(target.baseline)
  const baseline = parseManifest(before)
  const occupied = baselineRoots(before)
  const store = await readStore(target)
  const managed = new Set(store.rows.map(row => key(row.current.directory)))
  const managedIds = new Set(store.rows.map(row => row.current.modId))
  const byId = new Map<string, CompatibilityModRecord[]>()
  const byRoot = new Map<string, CompatibilityModRecord[]>()
  const local: CompatibilityModRecord[] = []
  if (await checkedDirectory(target.mods, true)) {
    await verifyLayout(target.mods)
    for (const name of await fs.readdir(target.mods)) occupied.add(key(name))
    for (const { record } of await discoverLocalMods(target.mods, target.version)) {
      const name = key(path.relative(target.mods, record.rootPath).split(path.sep)[0])
      byRoot.set(name, [...(byRoot.get(name) ?? []), record])
      if (record.modId) byId.set(record.modId, [...(byId.get(record.modId) ?? []), record])
      local.push(record)
    }
  }
  const findSources = await sourceIndex(services, input, target, options, warnings)
  const damage = new Map<string, Problem>()
  const unidentified: Problem[] = []
  const damagedIds = new Set<string>()
  for (const [directory, root] of baseline) {
    const folder = path.join(target.mods, root.name)
    const records = byRoot.get(directory) ?? []
    const present = await checkedDirectory(folder, true)
    const old = present ? await fingerprintTree(folder) : undefined
    if (old && matches(old, root)) continue
    let blocker: string | undefined
    if (managed.has(directory) || /^PV_/i.test(root.name)) blocker = '属于下载管理器，请通过安装记录处理。'
    else if (records.length > 1 || records.some(row => !samePath(folder, row.rootPath))) blocker = '包含嵌套 MOD，无法安全替换整个目录。'
    else if (old && extraFile(old, root)) blocker = '含基线之外的文件，请先备份并核对。'
    const sources = blocker ? [] : await findSources(null, root)
    const id = sources[0]?.choice.modId ?? records[0]?.modId ?? null
    if (id && records[0]?.modId && records[0].modId !== id) {
      blocker = '实际 Mod ID 与基线副本不同，请先核对，不能覆盖其他 MOD。'
    } else if (id && (byId.get(id)?.some(record => !samePath(record.rootPath, folder)) ||
        sources.some(candidate => candidate.choice.modId !== id) || damage.has(id))) {
      blocker = '相同 Mod ID 对应多个目录，请先处理冲突。'
      const previous = damage.get(id)
      if (previous) {
        previous.issue.blocker = blocker
        unidentified.push(previous)
      }
    }
    const entry = problem('damaged', id, root.name, old ? '目录内容与原始基线不符' : '基线中的目录缺失', sources, blocker, old)
    if (id) damage.set(id, entry)
    else unidentified.push(entry)
    for (const record of records) if (record.modId && record.modId !== id) damagedIds.add(record.modId)
  }

  const roots = options.modId ? new Set([options.modId]) : new Set([...ids, ...damage.keys()])
  const problems: Problem[] = options.modId ? [] : unidentified
  const byProblem = new Map<string, Problem>()
  // Follow every candidate branch during discovery so an explicit source
  // switch can reveal its own dependency choices without a second scan.
  const parents = new Map<string, Set<string>>()
  const queue = [...roots]
  const seen = new Set<string>()
  for (const id of queue) {
    if (seen.has(id)) continue
    seen.add(id)
    const records = byId.get(id) ?? []
    let entry = damage.get(id)
    if (!entry && (records.length > 1 || damagedIds.has(id))) {
      entry = problem('ambiguous', id, null, '本机 Mod ID 冲突或元数据损坏', [], '请先核对本机目录，不能自动覆盖。')
    } else if (!entry && !records.length) {
      const blocker = managedIds.has(id) ? '该 ID 已由下载管理器维护。' : undefined
      entry = problem(roots.has(id) ? 'missing' : 'dependency', id, null, roots.has(id) ? '缺少此 MOD' : '缺少前置 MOD',
        blocker ? [] : await findSources(id), blocker)
    } else if (!entry && (records[0].sourceIssue || records[0].sourceUncertainty)) {
      entry = problem('ambiguous', id, null, '本机来源不可用', [], records[0].sourceIssue || records[0].sourceUncertainty!)
    }
    if (entry) {
      problems.push(entry)
      byProblem.set(id, entry)
    }
    const required = entry ? entry.issue.blocker ? [] : entry.sources.flatMap(source => source.record.require) : records[0].require
    for (const dependency of new Set(required)) {
      queue.push(dependency)
      if (!parents.has(dependency)) parents.set(dependency, new Set())
      parents.get(dependency)!.add(id)
    }
  }
  for (const [id, row] of byProblem) {
    row.issue.requiredBy = [...(parents.get(id) ?? [])]
    // The first BFS parent always leads toward a root. Other parents may be cycles.
    const chain = [id]
    let current = id
    while (!roots.has(current) && chain.length < 128) {
      const parent = parents.get(current)?.values().next().value
      if (!parent) break
      chain.push(parent)
      current = parent
    }
    row.issue.path = chain.reverse()
  }
  const issues = problems.map(entry => entry.issue)
  const revision = sha(JSON.stringify([target.key, options, hash, sha(before), store.hash, local, issues,
    problems.map(row => [row.old?.identity, row.old?.digest, row.sources.map(source =>
      [source.tree.digest, source.archive ? undefined : source.tree.identity])])]))
  return { scan: { contexts, warnings, revision, issues }, byId, problems, byProblem, before, occupied, ids, roots, ledger: store.hash }
}

export function destination(source: Candidate) {
  const { name, choice } = source
  if (choice.kind === 'workshop') return 'WS' + choice.workshopId + '__' + name
  if (choice.kind === 'archive' || /^PV_/i.test(name)) return 'Repair_' + sha(choice.modId).slice(0, 20)
  return name
}

export function planChanges(state: Awaited<ReturnType<typeof inspectMods>>, request: ModRepairRequest) {
  if (!request || request.revision !== state.scan.revision) throw new Error('扫描已过期，清单、来源或本机 MOD 已变化，请重新扫描。')
  const { selected, choices } = request
  const lookup = new Map(state.problems.map(problem => [problem.issue.id, problem]))
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
      selected.some(id => !lookup.has(id)) || !choices || typeof choices !== 'object' || Array.isArray(choices) ||
      Object.entries(choices).some(([id, candidate]) => !lookup.get(id)?.sources.some(row => row.choice.id === candidate))) {
    throw new Error('请在当前扫描结果中选择修复项和有效来源。')
  }
  const changes: Change[] = []
  const blockers = new Set<string>()
  const warnings = new Set(state.scan.warnings)
  const items: ModRepairPreview['items'] = []
  const directories = new Set(state.occupied)
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const unresolved = new Set<string>()
  const enabled = new Map<string, CompatibilityModRecord>()
  for (const id of state.ids) {
    const records = state.byId.get(id)
    if (records?.length === 1) enabled.set(id, records[0])
  }
  function include(id: string, prefix: string[] = []) {
    if (visited.has(id)) return
    const chain = [...prefix, id]
    if (visiting.has(id)) {
      blockers.add('前置依赖循环 · ' + chain.join(' → '))
      return
    }
    if (visiting.size >= 128) {
      blockers.add('前置链超过 128 层，请先分段核对。' + id)
      return
    }
    visiting.add(id)
    const row = state.byProblem.get(id)
    let record: CompatibilityModRecord | undefined
    if (!row) record = state.byId.get(id)?.[0]
    else {
      const { issue, sources, old } = row
      const source = sources.find(item => item.choice.id === (choices[issue.id] ?? issue.recommended))
      if (issue.blocker || !source) {
        if (!issue.blocker && !source) unresolved.add(issue.id)
        blockers.add(chain.join(' → ') + ' · ' + (issue.blocker ?? '有多个来源，请明确选择。'))
      } else {
        record = source.record
        const name = issue.directory ?? destination(source)
        assertSegment(name)
        if (!issue.directory && directories.has(key(name))) blockers.add('目标目录已占用，不能覆盖 ' + name)
        directories.add(key(name))
        changes.push({ name, old, source, restore: !!issue.directory })
        const { tree, choice } = source
        items.push({ modId: id, directory: name, source: choice.label, action: issue.directory ? 'restore' : 'add',
          dependency: !selected.includes(issue.id), bytes: tree.bytes, files: tree.entries.length,
          luaFiles: choice.luaFiles, chain })
        if (source.archive) warnings.add('下载包将复制为独立本地 MOD，不纳入包管理器的更新记录。')
      }
    }
    if (record) {
      enabled.set(id, record)
      for (const dependency of record.require) include(dependency, chain)
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const key of selected) {
    const { issue } = lookup.get(key)!
    if (issue.modId) {
      const via = issue.path.slice(0, -1)
      const ancestors = via.every(id => !state.byProblem.has(id)) ? via : []
      for (const parent of ancestors) {
        const records = state.byId.get(parent)
        if (records?.length === 1) enabled.set(parent, records[0])
      }
      include(issue.modId, ancestors)
    }
    else blockers.add((issue.directory ?? '未知目录') + ' · ' + issue.blocker)
  }
  for (const [id, row] of enabled) for (const other of row.incompatible) {
    if (enabled.has(other) && (visited.has(id) || visited.has(other))) blockers.add(id + ' 声明与 ' + other + ' 不兼容。')
  }
  if (!changes.length && !blockers.size) blockers.add('没有可执行的修复。')
  return { changes, unresolved, preview: { items, warnings: [...warnings], blockers: [...blockers] } }
}
