import type { GameSession } from './game-session'

export function sessionEvidence(s: GameSession) {
  const rows = s.loads ?? []
  const matched = rows.filter(row => s.context === 'save' && row.entered && row.target === 'matched' &&
    row.order === 'matched' && row.mods > 0 && row.mods === s.modIds.length)
  const reloaded = matched.slice(0, -1).some(row => row.saveSeen)
  const spans = matched.flatMap(row => {
    if (row.enteredMs == null || row.savedMs == null || row.savedMs < row.enteredMs || !row.saveSeen) return []
    return [row.savedMs - row.enteredMs]
  })
  const first = matched[0]
  return {
    entered: matched.length,
    saves: matched.filter(row => row.saveSeen).length,
    reloaded,
    firstMs: first?.enteredMs,
    longestMs: spans.length ? Math.max(...spans) : undefined,
    local: !!s.worldSourceCounts && !s.worldSourceCounts.external && !s.worldSourceCounts.unknown &&
      s.worldSourceCounts.local === s.modIds.length && s.modIds.length > 0,
    normal: s.status === 'normal' && s.exitCode === 0
  }
}
