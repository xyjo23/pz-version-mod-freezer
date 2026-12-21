import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import type { FreezeVersionSummary } from '../shared/types'
import { checkedDirectory, inspectPath } from './incremental-files'
import { validWorkshopId } from './mod-download-workshop'
import { normalizeModId } from './mod-resolver'

type Scope = { cache: string; name: string; hits: Set<string> }
const label = (value: string) => value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 48)
const modKey = (value: string) => normalizeModId(value.trim().replace(/^['"]|['"]$/g, '')).toLowerCase()
const localRoot = (root: string) => path.isAbsolute(root) && !/^[/\\]{2}/.test(root) && path.dirname(root) !== root
const describe = (values: string[], limit: number) => values.slice(0, limit).join('、') + (values.length > limit ? ' 等 ' + values.length + ' 项' : '')

// This is a bounded read-only check of explicit declarations, never a proof of compatibility
// or subscription state. Only the registered managed cache and specific file names are allowed.
export async function workshopImpact(versions: FreezeVersionSummary[], id: string, modIds: string[]): Promise<{ detail: string; warn: boolean }> {
  if (!validWorkshopId(id)) throw new Error('工坊项目号无效。')
  const ids = new Set(modIds.map(modKey).filter(Boolean))
  const scopes: Scope[] = []
  const incomplete = new Set<string>()
  let remainingBytes = 16 * 1024 * 1024
  let remainingFiles = 3000
  let remainingEntries = 50000
  const prefix = 'ws' + id + '__'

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
        if (opened.ino !== st.ino || opened.dev !== st.dev || opened.size !== st.size || opened.nlink !== 1n) throw new Error()
        const bytes = Buffer.alloc(Number(st.size))
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) throw new Error()
          offset += bytesRead
        }
        const after = await inspectPath(file)
        if (after?.ino !== st.ino || after.dev !== st.dev || after.size !== st.size || after.mtimeNs !== st.mtimeNs) throw new Error()
        const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
        if (/[\x00\ufffd]/.test(text)) throw new Error()
        return text
      } finally { await handle.close() }
    } catch { incomplete.add(scope.name) }
  }

  // Gather historical IDs first. A world in version A can name a MOD discovered only in B.
  for (const version of versions.slice(0, 128)) {
    const name = label(version.name) || label(version.version) || '未命名版本'
    const root = version.freezeRoot
    const cache = version.cachePath
    if (version.origin !== 'Managed' || !cache || !localRoot(root) || !localRoot(cache) ||
        path.relative(path.join(root, 'cache'), cache) !== '' ||
        (version.managerRoot && (!localRoot(version.managerRoot) ||
          path.relative(path.join(version.managerRoot, 'frozen'), path.dirname(root)) !== ''))) {
      incomplete.add(name)
      continue
    }
    if (!version.isHealthy || version.shareInstallStatus === 'Quarantined') incomplete.add(name)
    const scope: Scope = { name, cache, hits: new Set() }
    try { await checkedDirectory(cache) } catch { incomplete.add(name); continue }
    scopes.push(scope)
    const mods = path.join(cache, 'mods')
    for (const item of await list(scope, mods, false)) {
      if (!item.name.toLowerCase().startsWith(prefix)) continue
      if (!item.isDirectory()) { incomplete.add(name); continue }
      scope.hits.add('冻结 MOD 目录')
      const folder = path.join(mods, item.name)
      const layers = (await list(scope, folder, false)).filter(entry =>
        entry.isDirectory() && /^(common|\d{2}(?:\.\d+){0,2})$/i.test(entry.name))
      let identified = false
      for (const layer of ['', ...layers.map(l => l.name)]) {
        const metadata = await read(scope, path.join(folder, layer, 'mod.info'))
        if (!metadata) continue
        for (const match of metadata.matchAll(/^[ \t]*id[ \t]*=([^\r\n]+)/gim)) {
          const key = modKey(match[1])
          if (!key || key.length > 512 || /[,;]/.test(key)) { incomplete.add(name); continue }
          ids.add(key)
          identified = true
        }
      }
      if (!identified) incomplete.add(name)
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
        if (!pair && !loaded) continue
        understood = true
        const workshop = pair?.[1].toLowerCase() === 'workshopitems'
        const values = (pair?.[2] ?? part).split(/[;,]/).map(modKey).filter(Boolean)
        if (workshop && values.some(value => !validWorkshopId(value))) incomplete.add(scope.name)
        if (values.some(value => workshop ? value === id : ids.has(value))) {
          scope.hits.add(reason + (ini ? ' · ' + (workshop ? 'WorkshopItems' : 'Mods') : ''))
        }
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

  const hits = scopes.filter(scope => scope.hits.size)
  const lines = ['工坊 ' + id + ' · 已检查 ' + scopes.length + ' 个受管版本。']
  for (const scope of hits.slice(0, 5)) lines.push('「' + scope.name + '」' + describe([...scope.hits], 5))
  if (hits.length > 5) lines.push('另有 ' + (hits.length - 5) + ' 个版本包含相关记录。')
  if (!hits.length && scopes.length) lines.push('在可读取的清单中未发现直接引用。')
  if (!ids.size) lines.push('没有可核对的 Mod ID，按名称启用的项目可能漏检。')
  if (incomplete.size) lines.push('未完整核验的版本 · ' + describe([...incomplete], 4))
  lines.push('Steam 原版、未登记版本及间接依赖未核验。同名 MOD 可能来自不同来源，请先核对存档所需项目。')
  return { detail: lines.join('\n'), warn: !!(hits.length || incomplete.size || !ids.size || !scopes.length) }
}
