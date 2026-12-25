import type { GameSession, WorldLoad } from './game-session'

const matches = (load: WorldLoad, session: GameSession) =>
  session.context === 'save' && load.entered && load.target === 'matched' && load.order === 'matched' &&
  load.mods === session.modIds.length && load.mods > 0

// An ID warning can be emitted before a world is chosen. Only identify
// repeat observations across two separately verified, comparable sessions.
function comparable(current: GameSession, previous: GameSession | undefined): previous is GameSession {
  return !!previous && current.comparison?.sessionId === previous.id && previous.status === 'normal' &&
    current.source === previous.source && current.version === previous.version && current.buildId === previous.buildId &&
    current.modIds.length === previous.modIds.length && current.modIds.every((id, i) => id === previous.modIds[i]) &&
    !!previous.loads?.some(load => matches(load, previous)) && !!current.loads?.some(load => matches(load, current))
}

const invalidCharacters = (id: string) => {
  const parts = []
  if (id.includes(' ')) parts.push('空格')
  if (/[^A-Za-z0-9_. \u0080-\uFFFF-]/.test(id)) parts.push('符号')
  if (/[^\x00-\x7f]/.test(id)) parts.push('非 ASCII 字符')
  return parts.join('、') || '请核对版本要求'
}

export function storageReview(session: GameSession, baseline?: GameSession) {
  const previous = comparable(session, baseline) ? baseline : undefined
  const savedBefore = previous?.loads?.some(load => matches(load, previous) && load.saveSeen) ?? false
  const previousWarnings = new Set(previous?.storageWarnings?.mods.filter(row => row.selected).map(row => row.modId))
  const order = new Map(session.modIds.map((id, index) => [id, index + 1]))
  const loads = session.loads?.filter(load => matches(load, session)) ?? []
  const reentered = loads.length > 0 && (savedBefore || loads.slice(0, -1).some(load => load.saveSeen))
  const steps = loads.length === 0 ? '尚未确认按原清单进入目标世界。'
    : reentered ? '已观察到保存日志后按同一清单再次入场。'
    : loads.some(load => load.saveSeen) ? '已见保存日志，尚未确认按同一清单再次入场。'
    : '已按清单入场，尚未捕获相应保存日志。'
  const rows = (session.storageWarnings?.mods ?? []).map(row => ({
    ...row, order: row.selected ? order.get(row.modId) : undefined, reason: invalidCharacters(row.modId),
    repeated: row.selected && previousWarnings.has(row.modId)
  })).sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
  return { rows, steps, repeats: rows.filter(row => row.repeated).length }
}
