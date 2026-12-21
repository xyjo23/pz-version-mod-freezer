export type HeapSettings = { initialMb: number; maximumMb: number }
export type RuntimeChange = ({ action: 'save' } & HeapSettings) | { action: 'reset' | 'restore' }
export type RuntimeStatus = {
  revision: string
  totalMb: number
  availableMb: number
  ceilingMb: number
  recommended: HeapSettings | null
  current: HeapSettings | null
  backup: { savedAt: string; heap: HeapSettings | null } | null
  defaults: { initialMb: number | null; maximumMb: number | null } | null
  javaVersion: string | null
  issue: string | null
  backupIssue: string | null
  conflict: string | null
}

export type RuntimeApi = {
  inspect(target: string): Promise<RuntimeStatus>
  apply(target: string, revision: string, change: RuntimeChange): Promise<RuntimeStatus>
}

// Use installed RAM for stable limits. Free RAM is a point-in-time hint only.
export function heapGuidance(totalMb: number) {
  const reserve = Math.max(2048, Math.ceil(totalMb / 4))
  const ceilingMb = Math.max(0, totalMb - reserve)
  const maximumMb = Math.min(10240, Math.floor(Math.min(ceilingMb, totalMb / 2) / 512) * 512)
  const initialMb = Math.min(2048, Math.floor(maximumMb / 1024) * 256)
  return { ceilingMb, recommended: maximumMb < 1024 ? null : { initialMb, maximumMb } }
}

export function heapIssue({ initialMb, maximumMb }: HeapSettings, ceilingMb: number): string | null {
  if (ceilingMb < 1024) return '预留系统内存后空间不足，请先使用游戏默认值。'
  if (!Number.isSafeInteger(maximumMb) || maximumMb < 1024 || maximumMb > ceilingMb) {
    return '最大堆内存须为 1024 至 ' + ceilingMb + ' MiB 的整数。'
  }
  if (!Number.isSafeInteger(initialMb) || initialMb < 256 || initialMb > maximumMb) {
    return '初始堆内存须为至少 256 MiB 的整数，且不能超过最大堆内存。'
  }
  return null
}

export function requestedHeap(status: RuntimeStatus, change: RuntimeChange): HeapSettings | null {
  if (change?.action === 'reset') return null
  let heap: HeapSettings | null
  if (change?.action === 'save') {
    heap = { initialMb: change.initialMb, maximumMb: change.maximumMb }
  } else if (change?.action === 'restore') {
    if (!status.backup) throw new Error('没有可恢复的内存设置备份。')
    heap = status.backup.heap
  } else throw new Error('不支持的内存设置操作。')
  if (heap) {
    const error = status.conflict ?? heapIssue(heap, status.ceilingMb)
    if (error) throw new Error(error)
  }
  return heap
}

export function sameHeap(a: HeapSettings | null, b: HeapSettings | null) {
  return a?.initialMb === b?.initialMb && a?.maximumMb === b?.maximumMb
}

export function heapFlags(heap: HeapSettings): string[] {
  return ['-Xms' + heap.initialMb + 'm', '-Xmx' + heap.maximumMb + 'm']
}

// Preview state lives in the current browser page only.
export function createRuntimePreview(): RuntimeApi {
  const versions = new Map<string, RuntimeStatus>()
  let revision = 0
  const inspect = async (target: string): Promise<RuntimeStatus> => {
    if (!target || target === 'Steam') throw new Error('请先选择冻结版。')
    if (!versions.has(target)) versions.set(target, {
      revision: String(++revision), totalMb: 16384, availableMb: 9280, ...heapGuidance(16384),
      defaults: { initialMb: null, maximumMb: 10240 }, javaVersion: '25.0.5.1',
      current: null, backup: null, issue: null, backupIssue: null, conflict: null
    })
    return versions.get(target)!
  }
  return {
    inspect,
    async apply(target, expected, change) {
      const before = await inspect(target)
      if (expected !== before.revision) throw new Error('设置已变化，请重新检查。')
      const current = requestedHeap(before, change)
      if (sameHeap(before.current, current)) return before
      const backup = { savedAt: new Date().toISOString(), heap: before.current }
      const status = { ...before, revision: String(++revision), current, backup }
      versions.set(target, status)
      return status
    }
  }
}
