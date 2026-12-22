import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalSource } from '../shared/incremental'
import type { WorkshopClient, WorkshopState } from '../shared/mod-download'
import { checkedDirectory, inspectPath } from './incremental-files'
import { normalizeModId } from './mod-resolver'

export type SteamLocations = {
  steamPath: string | null
  workshopPath: string | null
  client?: WorkshopClient
  matchesSubscriber?: (value: string) => boolean
}
export type LocalWorkshop = {
  id: string
  state: WorkshopState
  modIds: string[]
  names: string[]
  latest?: string
  installedTime?: number
  subscriberMatched?: true
  // Main process only. No library path or ACF data goes into a DownloadEntry.
  source?: Extract<IncrementalSource, { kind: 'Workshop' }>
}
export const validWorkshopId = (id: string): boolean =>
  /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n
type Values = Map<string, string | Values>
const child = (values: Values, key: string) => {
  const entry = values.get(key)
  return entry instanceof Map ? entry : undefined
}

// Parse Steam KeyValues as a tree. Matching flattened item IDs conflates
// WorkshopItemDetails with WorkshopItemsInstalled during downloads.
function parse(raw: string): Values {
  const tokens = /(?:\s+|\/\/[^\r\n]*)|([{}])|"((?:[^"\\]|\\.)*)"/y
  let offset = 0
  function next() {
    while (offset < raw.length) {
      tokens.lastIndex = offset
      const token = tokens.exec(raw)
      if (!token) throw new Error('invalid token')
      offset = tokens.lastIndex
      if (token[1]) return { brace: token[1] }
      if (token[2] !== undefined) return { value: token[2].replace(/\\(["\\])/g, '$1') }
    }
    return undefined
  }
  function group(depth: number): Values {
    if (depth > 16) throw new Error('depth')
    const map: Values = new Map()
    for (;;) {
      const key = next()
      if (!key && !depth || key?.brace === '}' && depth) return map
      const name = key?.value?.toLowerCase()
      const value = next()
      if (!name || map.has(name) || !value || value.brace === '}') throw new Error('partial or duplicate')
      map.set(name, value.brace ? group(depth + 1) : value.value!)
    }
  }
  return group(0)
}

async function readText(file: string, max: bigint) {
  if (!await checkedDirectory(path.dirname(file), true)) return null
  const stat = await inspectPath(file)
  if (!stat) return null
  if (!stat.isFile() || stat.size > max) throw new Error('bad size')
  const handle = await fs.open(file, 'r')
  let raw: Buffer
  try {
    const opened = await handle.stat({ bigint: true })
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error('changing')
    raw = Buffer.alloc(Number(stat.size))
    let offset = 0
    while (offset < raw.length) {
      const { bytesRead } = await handle.read(raw, offset, raw.length - offset, offset)
      if (!bytesRead) throw new Error('truncated')
      offset += bytesRead
    }
  } finally { await handle.close() }
  const after = await inspectPath(file)
  if (!after || after.ino !== stat.ino || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs) throw new Error('changing')
  return raw.toString('utf8').replace(/^\uFEFF/, '')
}

async function read(file: string) {
  const text = await readText(file, 8_388_608n)
  return text === null ? null : parse(text)
}

const localPath = (value: unknown): value is string => typeof value === 'string' &&
  path.isAbsolute(value) && !/^[/\\]{2}/.test(value)

async function findLibraries(locations: SteamLocations) {
  const libraries = new Map<string, string>()
  const add = (folder: string) => {
    const root = path.resolve(folder)
    libraries.set(process.platform === 'win32' ? root.toLowerCase() : root, root)
  }
  let incomplete = false
  if (localPath(locations.workshopPath) && path.basename(locations.workshopPath) === '108600' &&
      path.basename(path.dirname(locations.workshopPath)).toLowerCase() === 'content') add(path.resolve(locations.workshopPath, '../..'))
  if (localPath(locations.steamPath)) {
    const steamApps = path.join(locations.steamPath, 'steamapps')
    add(path.join(steamApps, 'workshop'))
    try {
      const file = await read(path.join(steamApps, 'libraryfolders.vdf'))
      const folders = file && child(file, 'libraryfolders')
      if (file && !folders) incomplete = true
      if (folders) for (const [index, data] of folders) {
        if (!/^\d+$/.test(index)) continue
        const folder = typeof data === 'string' ? data : data.get('path')
        if (localPath(folder)) add(path.join(folder, 'steamapps', 'workshop'))
        else incomplete = true
      }
    } catch { incomplete = true }
  }
  return { libraries: [...libraries.values()], incomplete }
}

// The download page has no target game version. Report IDs found across the
// root, common and version layers, never claim that all are active together.
async function metadata(folder: string) {
  await checkedDirectory(folder)
  const roots = (await fs.readdir(folder, { withFileTypes: true })).filter(d => d.isDirectory() && !d.isSymbolicLink())
  const modIds = new Set<string>()
  const names = new Set<string>()
  for (const dir of roots.slice(0, 128)) {
    const root = path.join(folder, dir.name)
    await checkedDirectory(root)
    const variants = (await fs.readdir(root, { withFileTypes: true }))
      .filter(d => d.isDirectory() && !d.isSymbolicLink() && /^(common|\d{2}(?:\.\d+){0,2})$/i.test(d.name))
      .map(d => d.name).slice(0, 32)
    for (const layer of ['', ...variants]) {
      const text = await readText(path.join(root, layer, 'mod.info'), 1_048_576n)
      if (!text) continue
      let id = ''
      let name = ''
      for (const line of text.split(/\r?\n/)) {
        const match = /^\s*(id|name)\s*=\s*(.+)$/i.exec(line)
        if (!match) continue
        const value = match[2].trim().replace(/^['"]|['"]$/g, '')
        if (value.length > 180 || /[\x00-\x1f\x7f\ufffd\u202a-\u202e\u2066-\u2069]/.test(value)) continue
        if (match[1].toLowerCase() === 'name') name ||= value
        else if (!/[;,]/.test(value)) id ||= normalizeModId(value)
      }
      if (!id) continue
      modIds.add(id)
      if (name) names.add(name)
    }
  }
  return { modIds: [...modIds], names: [...names] }
}

type Observation = { root: string; id: string; local?: Values; remote?: Values; malformed: boolean }
const blank = (id: string, state: WorkshopState): LocalWorkshop => ({ id, state, modIds: [], names: [] })

async function observe({ root, id, local, remote, malformed }: Observation): Promise<LocalWorkshop> {
  if (malformed) return blank(id, 'unknown')
  const known = remote?.get('manifest')
  const latest = remote?.get('latest_manifest') ?? known
  if (typeof latest !== 'string' || !validWorkshopId(latest)) return blank(id, 'unknown')
  if (!local) return { ...blank(id, 'details-only'), latest }
  const current = local.get('manifest')
  if (typeof current !== 'string' || !validWorkshopId(current)) return blank(id, 'unknown')
  try {
    const modsPath = path.join(root, 'content', '108600')
    const info = await metadata(path.join(modsPath, id, 'mods'))
    if (!info.modIds.length) return blank(id, 'unknown')
    const timestamp = local.get('timeupdated')
    const installedTime = typeof timestamp === 'string' && /^[1-9]\d{0,9}$/.test(timestamp) && Number(timestamp) < 4102444800
      ? Number(timestamp) : undefined
    return { id, state: current === latest ? 'installed' : 'needs-update', latest, installedTime, ...info,
      source: { kind: 'Workshop', modsPath, project: { id, manifest: current } } }
  } catch { return blank(id, 'unknown') }
}

export const confirmed = (row: LocalWorkshop) => row.state === 'installed' || row.state === 'needs-update'

// Read all ACFs once per request. A details-only record is weaker evidence than
// files found in another library. Two different local copies need manual review.
export async function workshopRecords(locations: SteamLocations, id?: string): Promise<LocalWorkshop[]> {
  if (id !== undefined && !validWorkshopId(id)) return [blank(id, 'unknown')]
  const { libraries, incomplete } = await findLibraries(locations)
  let uncertain = incomplete
  let observed = false
  const work: Observation[] = []
  for (const root of libraries) {
    try {
      const manifest = await read(path.join(root, 'appworkshop_108600.acf'))
      if (!manifest) continue
      const app = child(manifest, 'appworkshop')
      const installed = app && child(app, 'workshopitemsinstalled')
      const details = app && child(app, 'workshopitemdetails')
      if (app?.get('appid') !== '108600' || !installed || !details) { uncertain = true; continue }
      observed = true
      for (const key of id ? [id] : new Set([...installed.keys(), ...details.keys()])) {
        if (!validWorkshopId(key) || (!installed.has(key) && !details.has(key))) continue
        const local = child(installed, key)
        const remote = child(details, key)
        work.push({ root, id: key, local, remote, malformed: installed.has(key) !== !!local || details.has(key) !== !!remote })
      }
    } catch { uncertain = true }
  }
  const rows = new Map<string, LocalWorkshop[]>()
  for (let i = 0; i < work.length; i += 8) {
    for (const row of await Promise.all(work.slice(i, i + 8).map(observe))) {
      const list = rows.get(row.id) ?? []
      list.push(row)
      rows.set(row.id, list)
    }
  }
  if (id && !rows.size) return [blank(id, observed && !uncertain ? 'not-found' : 'unknown')]
  const subscribers = new Map<string, boolean>()
  if (!uncertain && locations.client === 'assigned' && locations.matchesSubscriber) {
    for (const item of work) {
      const value = item.remote?.get('subscribedby')
      subscribers.set(item.id, !subscribers.has(item.id) && typeof value === 'string' && locations.matchesSubscriber(value))
    }
  }
  return [...rows].map(([key, list]) => {
    if (list.length === 1 && list[0].state !== 'unknown' && subscribers.get(key)) list[0].subscriberMatched = true
    const indexed = list.filter(confirmed)
    if (indexed.length === 1 && !list.some(row => row.state === 'unknown')) return indexed[0]
    return list.every(row => row.state === 'details-only' && row.latest === list[0].latest) ? list[0] : blank(key, 'unknown')
  })
}

export async function workshopState(locations: SteamLocations, id: string): Promise<WorkshopState> {
  return (await workshopRecords(locations, id))[0].state
}

export async function resolveWorkshopSource(id: string, locate: () => Promise<SteamLocations>) {
  if (!validWorkshopId(id)) throw new Error('请输入有效的工坊项目号。')
  const [row] = await workshopRecords(await locate(), id)
  if (row?.state === 'needs-update') throw new Error('本机工坊清单提示项目版本变化，请先在 Steam 核对后重新扫描。')
  if (!row?.source || row.state !== 'installed') throw new Error('无法确认该工坊项目的唯一安装目录。请先在下载页重新检查本机安装。')
  return row.source
}
