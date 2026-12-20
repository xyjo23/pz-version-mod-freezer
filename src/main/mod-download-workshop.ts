import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { WorkshopState } from '../shared/mod-download'
import { checkedDirectory, inspectPath } from './incremental-files'

export type SteamLocations = { steamPath: string | null; workshopPath: string | null }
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

async function read(file: string) {
  if (!await checkedDirectory(path.dirname(file), true)) return null
  const stat = await inspectPath(file)
  if (!stat) return null
  if (!stat.isFile() || stat.size > 8_388_608n) throw new Error('bad size')
  const raw = await fs.readFile(file, 'utf8')
  const after = await inspectPath(file)
  if (!after || after.ino !== stat.ino || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs) throw new Error('changing')
  return parse(raw)
}

async function fromLibrary(workshop: string, id: string): Promise<WorkshopState | null> {
  const file = path.join(workshop, 'appworkshop_108600.acf')
  const manifest = await read(file)
  if (!manifest) return null
  const app = child(manifest, 'appworkshop')
  if (!app || app.get('appid') !== '108600') return 'unknown'
  const installed = child(app, 'workshopitemsinstalled')
  const details = child(app, 'workshopitemdetails')
  if (!installed || !details) return 'unknown'
  const local = child(installed, id)
  const remote = child(details, id)
  if (!local && !remote) return installed.has(id) || details.has(id) ? 'unknown' : 'not-found'
  if (!local) return 'downloading'
  const current = local.get('manifest')
  const latest = remote?.get('manifest')
  if (typeof current !== 'string' || !/^\d+$/.test(current) || typeof latest !== 'string' || !/^\d+$/.test(latest)) return 'unknown'
  if (latest !== current) return 'needs-update'
  const folder = path.join(workshop, 'content', '108600', id, 'mods')
  if (!await checkedDirectory(folder, true)) return 'unknown'
  const entries = await fs.readdir(folder, { withFileTypes: true })
  return entries.some(entry => entry.isDirectory() && !entry.isSymbolicLink()) ? 'installed' : 'unknown'
}

export async function workshopState(locations: SteamLocations, id: string): Promise<WorkshopState> {
  if (!/^[1-9]\d{0,19}$/.test(id)) return 'unknown'
  const libraries = new Set<string>()
  let incomplete = false
  if (locations.workshopPath) libraries.add(path.resolve(locations.workshopPath, '../..'))
  if (locations.steamPath) {
    const steamApps = path.join(locations.steamPath, 'steamapps')
    libraries.add(path.join(steamApps, 'workshop'))
    try {
      const file = await read(path.join(steamApps, 'libraryfolders.vdf'))
      const folders = file && child(file, 'libraryfolders')
      if (folders) for (const [index, data] of folders) {
        if (!/^\d+$/.test(index)) continue
        const folder = typeof data === 'string' ? data : data.get('path')
        if (typeof folder === 'string' && path.isAbsolute(folder) && !/^[/\\]{2}/.test(folder)) {
          libraries.add(path.join(folder, 'steamapps', 'workshop'))
        }
      }
    } catch { incomplete = true }
  }
  let observed = false
  for (const root of libraries) {
    try {
      const status = await fromLibrary(root, id)
      if (status === 'unknown') incomplete = true
      else if (status === 'not-found') observed = true
      else if (status) return status
    } catch { incomplete = true }
  }
  return observed && !incomplete ? 'not-found' : 'unknown'
}
