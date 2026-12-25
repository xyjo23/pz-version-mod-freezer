import type { DownloadEntry, DownloadSource, DownloadTask } from './mod-download'
import type { ManagedMod, PackageItem } from './mod-package'

// Explicitly requested updates use only a verified repository key, never a
// ZIP filename, description, untrusted URL, or free-form mod metadata.
export function updateQuery(task: DownloadTask): { source: Exclude<DownloadSource, 'Steam'>; value: string } | null {
  if (!task.repositoryId || !task.assetId || !/^[1-9]\d{0,15}$/.test(task.repositoryId) || !/^[1-9]\d{0,15}$/.test(task.assetId)) return null
  if (task.source === 'Nexus' && task.repository === 'projectzomboid') return { source: 'Nexus', value: task.repositoryId }
  if (task.source === 'GitHub' && task.repository && /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(task.repository)) {
    return { source: 'GitHub', value: task.repository }
  }
  return null
}

export type UpdateReview = { state: 'same' | 'candidate' | 'check' | 'unknown'; note: string }
const comparable = (name?: string) => name && /^v?\d{1,8}(?:\.\d{1,8}){0,3}$/i.test(name)
  ? name.replace(/^v/i, '').split('.').map(Number) : null
export const newerModVersion = (current?: string, next?: string) => {
  const a = comparable(current)
  const b = comparable(next)
  if (!a || !b) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0)
  }
  return false
}

export function reviewUpdate(task: DownloadTask, results: DownloadEntry[]): UpdateReview {
  const rows = results.filter(row => row.repositoryId && row.assetId)
  if (!updateQuery(task) || !rows.length) return { state: 'unknown', note: '没有可核验的附件记录，请到来源页查看。' }
  if (rows.some(row => row.source !== task.source || row.repositoryId !== task.repositoryId)) {
    throw new Error('项目身份已变化，请先核对作者和来源。')
  }
  const existing = rows.find(row => row.assetId === task.assetId)
  if (existing && (existing.version !== task.version || existing.bytes !== task.total ||
      (existing.upstreamSha256 && existing.upstreamSha256 !== task.sha256))) {
    return { state: 'check', note: '同一附件的版本、大小或上游摘要有变化，请复核来源。' }
  }
  const newerFiles = rows.filter(row => row.assetId !== task.assetId && row.candidate && newerModVersion(task.version, row.version))
  if (newerFiles.length) {
    return { state: 'candidate', note: '发现 ' + newerFiles.length + ' 个较高版本的候选文件，请核对文件用途和 Mod ID。' }
  }
  if (existing && (task.source === 'GitHub' || rows.length === 1)) {
    return { state: 'same', note: '来源仍列出同一附件，未发现可确认的更高版本。' }
  }
  return { state: 'check', note: '文件清单不同或包含多个变体，需手动比对。' }
}

// Check a project only once even if its archive contains several mods. Bound
// each explicit request, offer subsequent batches, and isolate failed sources.
export async function reviewBatch(mods: ManagedMod[], start: number,
  search: (source: DownloadSource, query: string) => Promise<DownloadEntry[]>) {
  const groups = new Map<string, { query: NonNullable<ReturnType<typeof updateQuery>>; mods: ManagedMod[] }>()
  for (const mod of mods) {
    const query = updateQuery(mod.task)
    if (!query) continue
    const key = query.source + '/' + query.value.toLowerCase()
    const group = groups.get(key) ?? { query, mods: [] }
    group.mods.push(mod)
    groups.set(key, group)
  }
  const reviews: Record<string, UpdateReview> = {}
  for (const { query, mods } of [...groups.values()].slice(start, start + 12)) {
    const rows = await search(query.source, query.value).catch(() => [])
    for (const mod of mods) {
      try { reviews[mod.id] = reviewUpdate(mod.task, rows) }
      catch { reviews[mod.id] = { state: 'unknown', note: '来源身份不匹配，已停止比对。' } }
    }
  }
  return { reviews, total: groups.size, checked: Math.min(start + 12, groups.size) }
}

export function selectWithDependencies(items: PackageItem[], selected: string[], id: string): string[] {
  const chosen = new Set(selected)
  const add = (item?: PackageItem) => {
    if (!item || chosen.has(item.id) || item.blocker) return
    chosen.add(item.id)
    for (const required of item.bundled) add(items.find(dep => !dep.blocker && !dep.update && dep.modId === required))
  }
  add(items.find(item => item.id === id))
  return [...chosen]
}
