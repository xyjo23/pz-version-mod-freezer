import type { GameSession, StorageWarnings } from '../shared/game-session'
import { safeSessionModId, sessionModIndex } from './session-mod-id'

const maxMods = 40

export function validStorageWarnings(session: GameSession): boolean {
  const info = session.storageWarnings
  if (info === undefined) return true
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0
  if (!info || Object.keys(info).length !== 4 || !count(info.total) || !info.total ||
    !count(info.unmatched) || !count(info.omitted) || !Array.isArray(info.mods) ||
    info.mods.length > maxMods || (info.omitted > 0 && info.mods.length !== maxMods)) return false
  const seen = new Set<string>()
  let total = info.unmatched + info.omitted
  for (const row of info.mods) {
    if (!row || Object.keys(row).length !== 3 || !safeSessionModId(row.modId) || !count(row.count) || !row.count ||
      row.selected !== (session.context !== 'installed' && session.modIds.includes(row.modId))) return false
    const key = row.modId.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    total += row.count
  }
  return total === info.total
}

export class StorageWarningLog {
  private readonly inventory: Map<string, string | null>
  private readonly selected: Set<string>

  constructor(private readonly session: GameSession, installedIds: string[]) {
    this.selected = new Set(session.context === 'installed' ? [] : session.modIds)
    this.inventory = sessionModIndex(installedIds, this.selected)
  }

  record(line: string): void {
    const info: StorageWarnings = this.session.storageWarnings ??= { total: 0, unmatched: 0, omitted: 0, mods: [] }
    info.total++
    // Match only the quoted ID slot. The rest frequently contains paths and
    // tags that resemble other enabled MOD IDs and must not be attributed.
    const label = /^WARN\s*:\s*Mod\s+f:\d+\s+at ChooseGameInfo\.readModInfoAux\s*>\s*broken modid "([^"\r\n]{1,160})" in .+[\\/]mod\.info:/i.exec(line)?.[1]
    const modId = label && this.inventory.get(label.toLowerCase())
    if (!modId || label !== modId) { info.unmatched++; return }
    const existing = info.mods.find(row => row.modId === modId)
    if (existing) { existing.count++; return }
    const selected = this.selected.has(modId)
    if (info.mods.length >= maxMods) {
      const replace = selected ? info.mods.findIndex(row => !row.selected) : -1
      if (replace === -1) { info.omitted++; return }
      info.omitted += info.mods.splice(replace, 1)[0].count
    }
    info.mods.push({ modId, selected, count: 1 })
  }
}
