// Only non-sensitive interface preferences may fall back to memory. Never shadow
// cross-window draft revisions or pretend a disk-backed operation succeeded.
export function preferenceStore(storage: () => Pick<Storage, 'getItem' | 'setItem'>) {
  const memory = new Map<string, string>()
  const listeners = new Set<() => void>()
  let limited = false
  function warn() {
    if (limited) return
    limited = true
    // An initial read can happen during React render.
    queueMicrotask(() => listeners.forEach(update => update()))
  }
  return {
    getItem(key: string): string | null {
      if (memory.has(key)) return memory.get(key)!
      try { return storage().getItem(key) } catch { warn(); return null }
    },
    setItem(key: string, value: string): boolean {
      try {
        const area = storage()
        // A blocked read must not lead to rewriting preferences blindly.
        area.getItem(key)
        area.setItem(key, value)
        memory.delete(key)
        return true
      } catch {
        memory.set(key, value)
        warn()
        return false
      }
    },
    limited: () => limited,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}
export const settingsStore = preferenceStore(() => window.localStorage)
