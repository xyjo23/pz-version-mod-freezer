import path from 'node:path'
import type { GameSession, LuaSourceGroup, LuaSources, SourceCounts } from '../shared/game-session'
import { safeSessionModId, sessionModIndex } from './session-mod-id'

const maxIds = 512
const maxSourceCount = 20000

export function validSourceCounts(value: SourceCounts | null | undefined): boolean {
  if (value === undefined || value === null) return true
  return Object.keys(value).length === 4 && [value.local, value.external, value.unknown, value.total]
    .every(n => Number.isSafeInteger(n) && n >= 0 && n <= maxSourceCount) &&
    value.local + value.external + value.unknown === value.total
}

const marker = /^LOG\s*:\s*(?:General|Lua)\s+f:\d+>\s*PZVAULT_(WORLD_)?SOURCE_(?:UNAVAILABLE|COUNTS local=(\d{1,5}) external=(\d{1,5}) unknown=(\d{1,5}) total=(\d{1,5}))\s*$/

export function validLuaSources(info: LuaSources | undefined): boolean {
  if (info === undefined) return true
  const validGroup = (group: LuaSourceGroup) => {
    if (!group || Object.keys(group).length !== 2 || !Number.isSafeInteger(group.unlistedLines) ||
      group.unlistedLines < 0 || !Array.isArray(group.mods) || group.mods.length > maxIds ||
      !group.mods.every(safeSessionModId)) return false
    return new Set(group.mods.map(id => id.toLowerCase())).size === group.mods.length
  }
  return !!info && Object.keys(info).length === 2 && validGroup(info.workshop) && validGroup(info.cache)
}

// B42 reports the calling Lua script, not the destination of the file access.
// Ignore inventory discovery, mod.info warnings and arbitrary mentions of paths.
const callSite = /^LOG\s*:\s*Mod\s+f:\d+>\s*mod (.{1,160}) calls (getFileReader|getFileWriter) at ((?:[A-Za-z]:)?[\\/][^:\r\n]+\.lua):[1-9]\d*; use getModStorage\(\):(reader\(name\)|writer\(name\) or appender\(name\)) instead\s*$/
const workshop = /\/steamapps\/workshop\/content\/108600\/[1-9]\d*\/mods\//
const script = /^[^/]+\/(?:(?:common|\d+(?:\.\d+)*)\/)?media\/lua\/(?:client|shared|server)\/.+\.lua$/

export class LuaSourceLog {
  private readonly cacheMods: string
  private readonly ids: Map<string, string | null>
  private readonly info: LuaSources

  constructor(private readonly session: GameSession, installedIds: string[], consoleFile: string) {
    this.cacheMods = path.join(path.dirname(consoleFile), 'mods').replaceAll('\\', '/').toLowerCase() + '/'
    this.ids = sessionModIndex([...installedIds, ...session.modIds])
    this.info = session.luaSources = { workshop: { mods: [], unlistedLines: 0 }, cache: { mods: [], unlistedLines: 0 } }
  }

  record(line: string): boolean {
    if (this.session.source === 'Frozen' && this.session.context === 'save' && line.includes('PZVAULT_')) {
      const report = marker.exec(line)
      if (report) {
        const key = report[1] ? 'worldSourceCounts' : 'sourceCounts'
        const [local, external, unknown, total] = report.slice(2).map(Number)
        const counts = { local, external, unknown, total }
        if (report[2] === undefined) this.session[key] = null
        else if (validSourceCounts(counts)) this.session[key] = counts
        return true
      }
    }
    const match = callSite.exec(line)
    if (!match || (match[2] === 'getFileReader') !== match[4].startsWith('reader')) return false
    const file = match[3].replaceAll('\\', '/').toLowerCase()
    if (/\/\.{1,2}\/|[\x00-\x1f]/.test(file)) return false
    const local = file.startsWith(this.cacheMods)
    const item = local ? null : workshop.exec(file)
    if (!local && !item) return false
    const relative = file.slice(item ? item.index + item[0].length : this.cacheMods.length)
    if (!script.test(relative)) return false
    const group = item ? this.info.workshop : this.info.cache
    const id = this.ids.get(match[1].toLowerCase())
    if (!id || id !== match[1]) group.unlistedLines++
    else if (!group.mods.includes(id)) {
      if (group.mods.length < maxIds) group.mods.push(id)
      else group.unlistedLines++
    }
    return true
  }
}
