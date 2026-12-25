import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import type { FreezeVersionSummary } from '../shared/types'
import type { WorkshopState } from '../shared/mod-download'
import { checkedDirectory, inspectPath } from './incremental-files'
import { sameVersion } from './scan-digests'
import { validWorkshopId } from './mod-download-workshop'
import { WorkshopDeclarations, impactId, impactKey as modKey, validImpactKey } from './workshop-impact-graph'

type Root = { folder: string; project?: string }
type Scope = { target: string; cache: string; name: string; hits: Set<string>; pending: Root[]; graph: WorkshopDeclarations }
export type WorkshopImpact = {
  detail: string; warn: boolean; versions: { target: string; reasons: string[] }[]; incomplete: string[]; modIds: string[]
}
const label = (value: string) => value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 48)
const localRoot = (root: string) => typeof root === 'string' && path.isAbsolute(root) && !/^[/\\]{2}/.test(root) &&
  !root.split(/[/\\]/).some(part => part === '.' || part === '..') && path.dirname(root) !== root
const describe = (values: string[], limit: number) => values.slice(0, limit).join('、') + (values.length > limit ? ' 等 ' + values.length + ' 项' : '')

// This is a bounded read-only check of explicit declarations, never a proof of compatibility
// or subscription state. Only the registered managed cache and specific file names are allowed.
export async function workshopImpact(versions: FreezeVersionSummary[], id: string, modIds: string[],
  localState?: WorkshopState | null): Promise<WorkshopImpact> {
  if (!validWorkshopId(id)) throw new Error('工坊项目号无效。')
  const aliases = new Map<string, string>()
  for (const value of modIds.slice(0, 2048)) if (validImpactKey(modKey(value))) aliases.set(modKey(value), impactId(value))
  const uncertainLocal = localState !== undefined && localState !== 'installed' ||
    modIds.length > 2048 || modIds.some(value => !validImpactKey(modKey(value)))
  const scopes: Scope[] = []
  const incomplete = new Set<string>()
  const unresolved = new Set<string>()
  const parents = new Map<string, Set<string>>()
  let remainingBytes = 16 * 1024 * 1024
  let remainingFiles = 3000
  let remainingEntries = 50000
  let remainingKeys = 50000

  async function list(scope: Scope, folder: string, optional = true) {
    const rows: Dirent[] = []
    try {
      if (remainingEntries <= 0) throw new Error()
      if (!await checkedDirectory(folder, optional)) return rows
      for await (const entry of await fs.opendir(folder)) {
        if (--remainingEntries < 0) throw new Error()
        if (entry.isSymbolicLink()) incomplete.add(scope.name)
        else rows.push(entry)
      }
    } catch { incomplete.add(scope.name) }
    return rows
  }

  // Never follow directories or hard-linked lists. Verify the opened file's identity and cap
  // bytes even if a list is being rewritten while the dialog is prepared.
  async function read(scope: Scope, file: string, required = false) {
    try {
      if (--remainingFiles < 0 || remainingBytes <= 0) throw new Error()
      if (!await checkedDirectory(path.dirname(file), !required)) return
      const st = await inspectPath(file)
      if (!st && !required) return
      if (!st?.isFile() || st.nlink !== 1n || st.size > 1048576n || Number(st.size) > remainingBytes) throw new Error()
      remainingBytes -= Number(st.size)
      const handle = await fs.open(file, 'r')
      try {
        const opened = await handle.stat({ bigint: true })
        if (!sameVersion(st, opened)) throw new Error()
        const bytes = Buffer.alloc(Number(st.size))
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw new Error()
          offset += bytesRead
        }
        const after = await inspectPath(file)
        if (!after || !sameVersion(st, after) || !sameVersion(st, await handle.stat({ bigint: true }))) throw new Error()
        const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
        if (/[\x00\ufffd]/.test(text)) throw new Error()
        return text
      } finally { await handle.close() }
    } catch { incomplete.add(scope.name) }
  }

  async function metadata(scope: Scope, { folder, project }: Root) {
    const entries = await list(scope, folder, false)
    const paths: string[] = []
    for (const entry of entries) {
      if (entry.isFile() && /^mod\.info$/i.test(entry.name)) paths.push(path.join(folder, entry.name))
      if (entry.isDirectory() && /^(common|\d{2}(?:\.\d+){0,2})$/i.test(entry.name)) {
        paths.push(path.join(folder, entry.name, 'mod.info'))
      }
    }
    let identified = false
    for (const file of paths) {
      const text = await read(scope, file)
      if (text === undefined) continue
      const names: string[] = [], dependencies: string[] = []
      for (const match of text.matchAll(/^[ \t]*(id|require)[ \t]*=([^\r\n]*)/gim)) {
        const identity = match[1].toLowerCase() === 'id'
        for (const value of identity ? [match[2]] : match[2].split(/[,;]/)) {
          if (--remainingKeys < 0) { incomplete.add(scope.name); return }
          if (!identity && !value.trim()) continue
          const key = modKey(value)
          if (!validImpactKey(key)) { incomplete.add(scope.name); continue }
          if (identity) {
            if (project === id && !aliases.has(key)) {
              if (aliases.size < 2048) aliases.set(key, impactId(value))
              else incomplete.add(scope.name)
            }
            names.push(value)
          } else dependencies.push(key)
        }
      }
      if (names.length !== 1) { incomplete.add(scope.name); continue }
      identified = true
      scope.graph.add(folder, project, names[0], dependencies)
    }
    if (!identified) incomplete.add(scope.name)
  }

  // Resolve the selected project's historical IDs before examining unrelated
  // manifests. Preserve the read budget for world and server lists first.
  for (const version of versions.slice(0, 128)) {
    const name = (label(version.name) || '未命名版本') + ' · ' + label(version.version)
    const root = version.freezeRoot
    const cache = version.cachePath
    if (version.origin !== 'Managed' || version.shareInstallStatus === 'Quarantined' ||
        !cache || !localRoot(root) || !localRoot(cache) ||
        path.relative(path.join(root, 'cache'), cache) !== '' ||
        !version.managerRoot || !localRoot(version.managerRoot) ||
        path.relative(path.join(version.managerRoot, 'frozen'), path.dirname(root)) !== '') {
      incomplete.add(name)
      continue
    }
    if (!version.isHealthy) incomplete.add(name)
    const scope: Scope = { target: root, name, cache, hits: new Set(), pending: [], graph: new WorkshopDeclarations() }
    try { await checkedDirectory(cache) } catch { incomplete.add(name); continue }
    const parent = path.dirname(root)
    const known = parents.get(parent) ?? new Set<string>()
    known.add(path.basename(root).toLowerCase())
    parents.set(parent, known)
    scopes.push(scope)
    const mods = path.join(cache, 'mods')
    for (const item of await list(scope, mods, false)) {
      if (!item.isDirectory()) continue
      const folder = path.join(mods, item.name)
      if (validWorkshopId(item.name)) {
        const nested = path.join(folder, 'mods')
        const children = (await list(scope, nested)).filter(entry => entry.isDirectory())
        if (children.length) {
          for (const child of children) scope.pending.push({ folder: path.join(nested, child.name), project: item.name })
          continue
        }
      }
      scope.pending.push({ folder, project: /^ws(\d+)__/i.exec(item.name)?.[1] })
    }
    for (const root of scope.pending) if (root.project === id) {
      scope.hits.add('冻结 MOD 目录')
      await metadata(scope, root)
    }
  }
  if (versions.length > 128) incomplete.add('超过本次检查范围的版本')

  async function check(scope: Scope, file: string, reason: string, required = false) {
    const body = await read(scope, file, required)
    if (body === undefined) return
    const ini = file.toLowerCase().endsWith('.ini')
    const loaded = path.basename(file).toLowerCase() === 'loaded.txt'
    let understood = false
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || /^(?:#|;|\/\/)/.test(line)) continue
      if (/^mods\s*(?:\{|$)/i.test(line)) understood = true
      const parts = ini ? [line] : line.split(/[{}]|,(?=\s*mods?\s*=)/i)
      for (const part of parts) {
        const pair = /^\s*(workshopitems|mods?)\s*=\s*(.*)$/i.exec(part)
        if (!pair && !loaded) {
          if (/^\s*(?:workshopitems|mods?)\b\s*\S+/i.test(part)) incomplete.add(scope.name)
          continue
        }
        understood = true
        const workshop = pair?.[1].toLowerCase() === 'workshopitems'
        const values = (pair?.[2] ?? part).split(/[;,]/).map(modKey).filter(Boolean)
        remainingKeys -= values.length
        if (remainingKeys < 0) { incomplete.add(scope.name); return }
        const keys = values.filter(workshop ? validWorkshopId : validImpactKey)
        if (keys.length !== values.length) incomplete.add(scope.name)
        if (keys.length) scope.graph.reference(reason + (ini ? ' · ' + (workshop ? 'WorkshopItems' : 'Mods') : ''), !!workshop, keys)
      }
    }
    if (!understood && !ini && !loaded) incomplete.add(scope.name)
  }

  for (const scope of scopes) {
    for (const filename of ['default.txt', 'mods.txt', 'loaded.txt']) {
      await check(scope, path.join(scope.cache, 'mods', filename), '本机清单 ' + filename)
    }
    const saves = path.join(scope.cache, 'Saves')
    for (const mode of await list(scope, saves)) {
      if (!mode.isDirectory()) continue
      const directory = path.join(saves, mode.name)
      const entries = await list(scope, directory, false)
      if (entries.some(entry => entry.name.toLowerCase() === 'mods.txt')) {
        await check(scope, path.join(directory, 'mods.txt'), '存档「' + label(mode.name) + '」', true)
      }
      for (const world of entries) if (world.isDirectory()) {
        await check(scope, path.join(directory, world.name, 'mods.txt'), '存档「' + label(world.name) + '」', true)
      }
    }
    const servers = path.join(scope.cache, 'Server')
    for (const entry of await list(scope, servers)) if (/\.ini$/i.test(entry.name)) {
      await check(scope, path.join(servers, entry.name), '服务器「' + label(entry.name.slice(0, -4)) + '」', true)
    }
  }

  for (const scope of scopes) {
    for (const root of scope.pending) {
      if (root.project === id) continue
      if (remainingEntries <= 0 || remainingFiles <= 0 || remainingBytes <= 0 || remainingKeys <= 0) {
        incomplete.add(scope.name)
        break
      }
      await metadata(scope, root)
    }
    const result = scope.graph.assess(id, aliases)
    if (result.unresolved) unresolved.add(scope.name)
    if (result.uncertainAlias) scope.hits.add('冻结副本中有同名 Mod ID，来源未确认')
    for (const reason of result.direct) scope.hits.add(reason)
    for (const reason of result.indirect) scope.hits.add(reason + ' · 可能间接依赖')
    if (result.chain) {
      scope.hits.add((result.indirect.size ? '依赖示例 ' : '冻结清单声明依赖，未确认启用 · ') + result.chain)
    }
  }

  // Count only immediate siblings of known managed versions. Never open an
  // unregistered folder, traverse a junction or print a directory name.
  let outside = 0
  for (const [parent, known] of parents) {
    try {
      await checkedDirectory(parent)
      for await (const entry of await fs.opendir(parent)) {
        if (--remainingEntries < 0) throw new Error()
        if ((entry.isDirectory() || entry.isSymbolicLink()) && !known.has(entry.name.toLowerCase())) outside++
      }
    } catch { incomplete.add('受管库顶层目录') }
  }
  const hits = scopes.filter(scope => scope.hits.size)
  const lines = ['工坊 ' + id + ' · 已检查 ' + scopes.length + ' 个受管版本。']
  for (const scope of hits.slice(0, 5)) lines.push('「' + scope.name + '」' + describe([...scope.hits], 5))
  if (hits.length > 5) lines.push('另有 ' + (hits.length - 5) + ' 个版本包含相关记录。')
  if (!hits.length && scopes.length) lines.push('在可读取的清单中未发现直接引用或明确的 require 依赖链。')
  const gaps: string[] = []
  if (!scopes.length) gaps.push('没有可核验的受管版本。')
  if (!aliases.size) gaps.push('没有可核对的 Mod ID，按名称启用的项目可能漏检。')
  if (uncertainLocal) gaps.push('当前工坊文件或项目 ID 未能完整确认。')
  if (incomplete.size) gaps.push('未完整核验的版本 · ' + describe([...incomplete], 4))
  if (unresolved.size) gaps.push('部分声明缺失或同名来源不明，可能漏检间接依赖 · ' + describe([...unresolved], 4))
  if (outside) gaps.push('受管库另有 ' + outside + ' 个目录未列入本轮检查，未读取其内容。')
  lines.push(...gaps, '包含旧版清单线索，需核对同名来源。Steam 原版、未登记版本、线上依赖和动态加载未核验。')
  return { detail: lines.join('\n'), warn: !!(hits.length || gaps.length),
    versions: hits.map(scope => ({ target: scope.target, reasons: [...scope.hits] })),
    incomplete: gaps, modIds: [...aliases.values()] }
}
