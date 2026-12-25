import type { WorldRow } from './world-library'
import type { WorkshopState } from './mod-download'

export type UpdateSafety = {
  workshopId: string
  localState?: WorkshopState
  manifest?: string
  latest?: string
  modIds: string[]
  incomplete: string[]
  versions: { target: string; reasons: string[]; name: string; version: string }[]
}

export function affectedWorlds(report: UpdateSafety, worlds: WorldRow[]) {
  const key = (value: string) => value.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
  const targets = new Set(report.versions.map(v => key(v.target)).filter(Boolean))
  return worlds.filter(w => targets.has(key(w.target)))
}

export function updateLabel(id: string, manifest?: string) {
  if (!/^[1-9]\d{0,19}$/.test(id)) throw new Error('工坊项目号无效。')
  return '工坊 #' + id + ' · 更新前' + (manifest && /^\d{1,24}$/.test(manifest) ? ' · 清单 ' + manifest : '')
}

export function compareLoadout(before: string[], after: string[]) {
  const old = new Set(before)
  const next = new Set(after)
  const common = before.filter(id => next.has(id))
  const retained = after.filter(id => old.has(id))
  return {
    added: after.filter(id => !old.has(id)),
    removed: before.filter(id => !next.has(id)),
    reordered: common.length !== retained.length || common.some((id, i) => id !== retained[i])
  }
}
