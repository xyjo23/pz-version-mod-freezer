import { randomUUID } from 'node:crypto'

import type { DownloadEntry, WorkshopActivity, WorkshopClient, WorkshopState } from '../shared/mod-download'
import { workshopActivities } from './mod-download-workshop-activity'
import { DownloadError } from './mod-download-error'
import type { Request, Result } from './mod-download-sources'
import { confirmed, validWorkshopId, workshopRecords, type LocalWorkshop, type SteamLocations } from './mod-download-workshop'

type Locate = () => Promise<SteamLocations>
type PublicProject = { title: string }
const endpoint = 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/'
const community = 'https://steamcommunity.com'
const maxDetails = 1024 * 1024
const invalid = '请输入有效的工坊项目号、Steam 详情页地址或关键词。'
const localLabels: Record<WorkshopState, string> = {
  installed: '本机清单和 MOD 文件已匹配',
  'needs-update': '本机已安装，清单提示版本变化',
  'details-only': '本机仅有项目详情，无法确认是否在下载',
  'not-found': '本机清单中未找到该项目',
  unknown: '无法确认本机安装状态'
}

function projectId(query: string): string | undefined {
  if (/^\d+$/.test(query)) {
    if (!validWorkshopId(query)) throw new DownloadError(invalid)
    return query
  }
  if (!/[:/\\]/.test(query)) return
  if (!/^https:\/\//i.test(query) || query.includes('\\')) throw new DownloadError(invalid)
  let url: URL
  try { url = new URL(query) } catch { throw new DownloadError(invalid) }
  const ids = url.searchParams.getAll('id')
  if (url.origin !== community || url.username || url.password ||
      !/^\/(?:sharedfiles|workshop)\/filedetails\/?$/.test(url.pathname) ||
      ids.length !== 1 || !validWorkshopId(ids[0])) throw new DownloadError(invalid)
  return ids[0]
}

// The only network request is this public details lookup for an explicit ID.
// No inventory, user, library paths, cookies or credentials leave the machine.
async function fetchDetails(id: string, request: Request): Promise<unknown> {
  const response = await request(endpoint, {
    method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(12_000),
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Project-Zomboid-Vault'
    },
    body: new URLSearchParams({ itemcount: '1', 'publishedfileids[0]': id }).toString()
  })
  if (response.status !== 200 || response.redirected || Number(response.headers.get('content-length')) > maxDetails) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body?.getReader()
  if (!reader) return null
  const parts: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > maxDetails) return null
      parts.push(Buffer.from(value))
    }
  } finally { await reader.cancel().catch(() => undefined) }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

async function verifyProject(id: string, request: Request): Promise<PublicProject | null> {
  const payload = object(await fetchDetails(id, request).catch(() => null))
  const reply = object(payload?.response)
  const list = reply?.publishedfiledetails
  if (!Array.isArray(list) || list.length !== 1 || (reply?.result != null && reply.result !== 1)) return null
  const item = object(list[0])
  if (!item || item.result !== 1) return null
  if (item.publishedfileid !== id) throw new DownloadError('Steam 返回的工坊项目号与请求不符，请核对链接。')
  if (item.consumer_app_id == null) return null
  if (item.consumer_app_id !== 108600 && item.consumer_app_id !== '108600') {
    throw new DownloadError('此工坊项目不属于 Project Zomboid（App ID 108600）。')
  }
  if (item.visibility != null && item.visibility !== 0) return null
  if (item.banned || typeof item.title !== 'string') return null
  const title = item.title.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 180)
  return title ? { title } : null
}

function result(local: LocalWorkshop, client: WorkshopClient = 'unknown', project?: PublicProject | null, activity?: WorkshopActivity): Result {
  const { id, state, names, modIds } = local
  const verification = project ? 'Steam 已核对游戏归属' : project === null ? '未能核实 Steam 公开详情' : '仅本机记录'
  return { item: {
    id: randomUUID(), source: 'Steam', workshopId: id, workshopState: state,
    workshopClient: client, workshopSubscription: 'unknown',
    workshopSubscriberMatched: local.subscriberMatched, workshopActivity: activity,
    workshopManifest: local.source?.project?.manifest, workshopLatest: local.latest,
    modIds: modIds.slice(0, 12), workshopVerified: !!project, canDownload: false,
    title: project?.title || names[0] || modIds[0] || '工坊项目 ' + id,
    page: community + '/sharedfiles/filedetails/?id=' + id,
    detail: '工坊号 ' + id + ' · ' + verification + ' · ' + localLabels[state] + '。订阅状态请在 Steam 确认。'
  } }
}

async function observations(steam: Locate, id?: string) {
  const locations = await steam()
  const [rows, events] = await Promise.all([workshopRecords(locations, id), workshopActivities(locations.steamPath)])
  return rows.map(local => ({ local, client: locations.client, activity: events.get(local.id) }))
}

async function installed(steam: Locate, includeIncomplete = false) {
  return (await observations(steam)).filter(({ local }) => includeIncomplete || confirmed(local))
    .sort(({ local: a }, { local: b }) => a.id.length - b.id.length || a.id.localeCompare(b.id))
}

export async function refreshSteamEntry(entry: DownloadEntry, steam: Locate): Promise<DownloadEntry> {
  const id = entry.workshopId
  if (entry.source !== 'Steam' || !id || !validWorkshopId(id)) throw new DownloadError('只能跟踪具体的 Steam 工坊项目。')
  const [{ local, client, activity }] = await observations(steam, id)
  const project = entry.workshopVerified ? { title: entry.title } : undefined
  const refreshed = result(local, client, project, activity).item
  return { ...refreshed, id: entry.id }
}

export async function installedWorkshop(steam: Locate, includeIncomplete = false): Promise<Result[]> {
  return (await installed(steam, includeIncomplete)).map(({ local, client, activity }) => result(local, client, undefined, activity))
}

export async function steamEntries(query: string, request: Request, steam: Locate): Promise<Result[]> {
  if (typeof query !== 'string' || query.length > 512 || /[\x00-\x1f\x7f]/.test(query)) throw new DownloadError(invalid)
  query = query.trim()
  const id = projectId(query)
  if (id) {
    const [project, local] = await Promise.all([
      verifyProject(id, request),
      observations(steam, id).then(rows => rows[0]).catch(() => null)
    ])
    return [result(local?.local ?? { id, state: 'unknown', names: [], modIds: [] }, local?.client, project, local?.activity)]
  }
  const keyword = query.toLowerCase()
  const matches = keyword ? (await installed(steam).catch(() => []))
    .filter(({ local }) => [...local.names, ...local.modIds].some(value => value.toLowerCase().includes(keyword))) : []
  const search: Result = { item: {
    id: randomUUID(), source: 'Steam', title: query || 'Project Zomboid 创意工坊',
    detail: '点击后在 Steam 检索创意工坊，不会自动订阅。',
    page: community + '/workshop/browse/?appid=108600&searchtext=' + encodeURIComponent(query),
    canDownload: false
  } }
  return [search, ...matches.map(({ local, client, activity }) => result(local, client, undefined, activity))]
}
