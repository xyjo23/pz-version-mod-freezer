import type { WorldRow } from '../../shared/world-library'
import type { SaveEntry } from '../../shared/save-center'

export type WorldAction = 'continue' | 'trial' | 'review' | 'saves' | 'repair' | 'mods'
export type ChosenWorld = { target: string; path?: string; saveId?: string }
export type Inventory =
  | { status: 'checking' }
  | { status: 'unavailable'; message: string }
  | { status: 'checked'; missing: string[]; ambiguous: string[] }

// Guard, analysis and MOD tools report paths, while world and save pickers can
// also supply a directory identity. A path-only echo must not discard that ID.
export function chooseContext(previous: ChosenWorld | undefined, target: string, path?: string, saveId?: string) {
  if (!path && !saveId) return undefined
  if (!saveId && path && previous?.target === target && previous.path?.toLowerCase() === path.toLowerCase()) return previous
  return { target, path, saveId }
}

// The list is already sorted by recency. Only an explicit choice takes
// precedence over the active version. Never match on the display name.
export function chooseWorld(rows: WorldRow[], target: string, key: string, path?: string, saveId?: string) {
  if (key) return rows.find(row => row.key === key && (!saveId || row.saveId === saveId))?.key ?? ''
  if (saveId) return rows.find(row => row.saveId === saveId)?.key ?? ''
  if (path && /[\\/]mods\.txt$/i.test(path)) return rows.find(row => row.contextPath === path)?.key ?? ''
  return (rows.find(row => row.target.toLowerCase() === target.toLowerCase())
    ?? rows[0])?.key ?? ''
}

// undefined means this is the first visit. An empty string means a requested
// save disappeared; refreshing again must not silently select another world.
export function chooseSave(saves: Pick<SaveEntry, 'id' | 'contextPath'>[], previous?: string, requested?: string, scope?: string) {
  const id = previous ?? requested
  if (id !== undefined) return saves.some(save => save.id === id) ? id : ''
  if (scope && /[\\/]mods\.txt$/i.test(scope)) return saves.find(save => save.contextPath === scope)?.id ?? ''
  return saves[0]?.id
}

// Local ID matching is a shortcut to the appropriate tool. The real guard
// still checks integrity, dependencies and launch conditions on every launch.
export function worldReadiness(world: WorldRow, inventory: Inventory) {
  if (world.binding === 'changed') return { ready: false, title: '绑定环境已变化', detail: world.reason || '请检查后再决定恢复备份、重新绑定或解绑。' }
  if (!world.contextPath || !world.canContinue) return { ready: false, title: '无法自动继续', detail: world.reason || '请在游戏内手动选择存档。' }
  if (inventory.status === 'checking') return { ready: false, title: '正在核对 MOD 清单', detail: '' }
  if (inventory.status === 'unavailable') return { ready: false, title: '暂时无法确认 MOD 状态', detail: '请刷新世界库，或打开启动检查查看详细原因。' }
  if (inventory.missing.length) return { ready: false, title: '清单中有 MOD 缺失', detail: '先修复缺失项，再检查这个世界。' }
  if (inventory.ambiguous.length) return { ready: false, title: '有多项来源待确认', detail: '请在 MOD 中心核对重复的 ID。' }
  return { ready: true, title: '可进入启动检查', detail: '继续前会检查文件完整性和 MOD 兼容性。' }
}
