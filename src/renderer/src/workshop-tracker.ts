import type { DownloadEntry } from '../../shared/mod-download'

type Watch = {
  id: string
  until: number
  refresh(id: string): Promise<DownloadEntry>
  pending(value: boolean): void
  update(item: DownloadEntry): void
  failed(): void
  expired(): void
}

// One tracker per effect generation. Disposal invalidates late replies even
// when the user immediately starts watching the very same entry again.
export function watchWorkshop(watch: Watch) {
  let disposed = false
  let working = false
  const dispose = () => {
    disposed = true
    clearInterval(poll)
    clearTimeout(deadline)
  }
  const expire = () => {
    if (disposed) return
    dispose()
    watch.expired()
  }
  const active = () => {
    if (Date.now() >= watch.until) expire()
    return !disposed
  }
  const check = async () => {
    if (!active() || working) return
    working = true
    watch.pending(true)
    try {
      const item = await watch.refresh(watch.id)
      if (!active()) return
      if (item.id === watch.id) watch.update(item)
      else watch.failed()
    } catch {
      if (active()) watch.failed()
    } finally {
      working = false
      if (active()) watch.pending(false)
    }
  }
  const deadline = setTimeout(expire, Math.max(0, watch.until - Date.now()))
  const poll = setInterval(check, 5000)
  void check()
  return { check, dispose }
}
