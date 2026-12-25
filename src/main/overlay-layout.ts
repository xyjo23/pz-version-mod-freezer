type Bounds = { x: number; y: number; width: number; height: number }
type Monitor = { id: number; workArea: Bounds; scaleFactor: number }

// Electron work areas and window bounds are already device-independent.
// Never scale desktop origins, including those on the left or above primary.
export function overlayLayout(primary: Monitor, displays: Monitor[], preferSecondary: boolean) {
  const width = 244, height = 54
  const usable = ({ workArea: area, scaleFactor }: Monitor) =>
    Number.isFinite(scaleFactor) && scaleFactor > 0 && area.width >= width && area.height >= height &&
    [area.x, area.y, area.width, area.height].every(Number.isFinite)
  const other = displays.find(display => display.id !== primary.id && usable(display))
  const selected = preferSecondary && other ? other : usable(primary) ? primary : other
  if (!selected) return null
  const area = selected.workArea
  const x = area.x + Math.max(0, area.width - width - 20)
  const y = area.y + Math.min(22, area.height - height)
  return { displayId: selected.id, bounds: { x, y, width, height } }
}

export function needsOverlayMove(current: Bounds, next: Bounds) {
  // A fractional Windows scale may round-trip a window one DIP off.
  return (['x', 'y', 'width', 'height'] as const).some(key => Math.abs(current[key] - next[key]) > 1)
}
