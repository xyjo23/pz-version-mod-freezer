import { workshopUpdateBatch, type DownloadEntry, type WorkshopUpdate } from '../shared/mod-download'
import { DownloadError } from './mod-download-error'
import type { Request } from './mod-download-sources'
import { fetchWorkshopDetails } from './mod-download-steam'
import { validWorkshopId } from './mod-download-workshop'

type Fields = Record<string, unknown>
const object = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}

// Compare only the previously displayed local snapshot. Manifest numbers are opaque
// decimal strings. Never use JS floating-point arithmetic or lexical order on them.
function compare(entry: DownloadEntry, remote?: Fields): WorkshopUpdate {
  const entryId = entry.id
  const unknown = (reason: string): WorkshopUpdate => ({ entryId, status: 'unknown', reason })
  if (!remote || remote.result !== 1 || (remote.consumer_app_id !== 108600 && remote.consumer_app_id !== '108600') ||
      (remote.visibility != null && remote.visibility !== 0) || remote.banned ||
      (remote.file_type != null && remote.file_type !== 0)) {
    return unknown('公开详情不可用或归属不明')
  }
  const stamp = remote.time_updated
  const updated = (typeof stamp === 'number' || typeof stamp === 'string') && /^[1-9]\d{0,9}$/.test(String(stamp)) &&
    Number(stamp) < 4102444800 ? Number(stamp) : undefined
  const hash = remote.hcontent_file
  const manifest = typeof hash === 'string' && validWorkshopId(hash) ? hash : undefined
  if (manifest && manifest === entry.workshopManifest) {
    return { entryId, status: 'same', updated, reason: '公开文件清单与本机一致' }
  }
  if (manifest) {
    return { entryId, status: 'changed', updated, reason: '公开文件清单与本机不同，需在 Steam 核对' }
  }
  if (updated && entry.workshopInstalledTime && updated > entry.workshopInstalledTime) {
    return { entryId, status: 'changed', updated, reason: '公开更新时间较晚，可能仅修改了说明' }
  }
  return unknown('缺少可比的文件清单，无法确认版本')
}

export async function checkWorkshopUpdates(
  ids: string[], lookup: (id: string) => DownloadEntry, request: Request
): Promise<WorkshopUpdate[]> {
  const invalid = () => new DownloadError('请选择本次扫描中已安装的不同工坊项目。')
  if (!Array.isArray(ids) || !ids.length || ids.length > workshopUpdateBatch) throw invalid()
  const entries = Array.from(ids, id => {
    if (typeof id !== 'string' || id.length > 64) throw invalid()
    const row = lookup(id)
    if (row.source !== 'Steam' || !row.workshopId || !validWorkshopId(row.workshopId) ||
        !row.workshopManifest || !validWorkshopId(row.workshopManifest) ||
        (row.workshopState !== 'installed' && row.workshopState !== 'needs-update')) throw invalid()
    return row
  })
  const projects = new Set(entries.map(e => e.workshopId!))
  if (projects.size !== entries.length) throw invalid()
  const packet = object(await fetchWorkshopDetails([...projects], request).catch(() => null))
  const response = object(packet.response)
  const details = response.publishedfiledetails
  const index = new Map<string, Fields | undefined>()
  if (!Array.isArray(details) || details.length > projects.size || (response.result != null && response.result !== 1)) {
    throw new DownloadError('Steam 公开核对暂不可用，已保留本机结果。可稍后继续。')
  }
  for (const raw of details) {
    const item = object(raw)
    const id = item.publishedfileid
    if (typeof id === 'string' && projects.has(id)) index.set(id, index.has(id) ? undefined : item)
  }
  return entries.map(row => compare(row, index.get(row.workshopId!)))
}
