import { randomUUID } from 'node:crypto'
import {
  workshopBuilds, workshopCategories, type WorkshopBrowseOptions, type WorkshopBrowsePage, type WorkshopPreview,
  type WorkshopRequirement, type WorkshopRequirements
} from '../shared/mod-download'
import { DownloadError } from './mod-download-error'
import type { Request, Result } from './mod-download-sources'
import { validWorkshopId, workshopRecords, type SteamLocations } from './mod-download-workshop'

type Fields = Record<string, unknown>
type Metadata = { preview: WorkshopPreview; coverUrl?: string }
export type WorkshopResult = Result & { metadata?: Metadata }
type BrowseResult = Omit<WorkshopBrowsePage, 'items' | 'official'> & { items: WorkshopResult[]; official: Result }
const origin = 'https://steamcommunity.com'
const perPage = 15
const sorts = ['trend', 'lastupdated', 'mostrecent', 'totaluniquesubscribers']
const fields = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {}
const count = (v: unknown) => {
  const n = typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
}
const plain = (v: unknown, limit: number) => typeof v === 'string'
  ? v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
  : ''

function browseUrl(options: WorkshopBrowseOptions) {
  if (!options || typeof options.query !== 'string' || options.query.length > 160 ||
      /[\x00-\x1f\x7f:/\\]/.test(options.query) || /^\d+$/.test(options.query.trim()) ||
      !Number.isInteger(options.page) || options.page < 1 || options.page > 1000 || !sorts.includes(options.sort) ||
      (options.build !== '' && !workshopBuilds.includes(options.build)) ||
      (options.category !== '' && (typeof options.category !== 'string' || !Object.hasOwn(workshopCategories, options.category)))) {
    throw new DownloadError('请核对工坊筛选条件，关键词限 160 字。项目号或详情页链接请直接核对。')
  }
  const params = new URLSearchParams({
    appid: '108600', section: 'readytouseitems', browsesort: options.sort, p: String(options.page),
    num_per_page: String(perPage), l: 'schinese'
  })
  if (options.sort === 'trend') params.set('days', '7')
  if (options.query.trim()) params.set('searchtext', options.query.trim())
  for (const tag of [options.build, options.category]) if (tag) params.append('requiredtags[]', tag)
  return origin + '/workshop/browse/?' + params
}

// Bound decompressed bytes too. No cookies, arbitrary redirects, scripts or account data.
export async function readWorkshopBody(response: Response, limit: number, signal?: AbortSignal) {
  if (response.status !== 200 || response.redirected || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body?.getReader()
  if (!reader) return null
  const stop = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', stop, { once: true })
  const parts: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (signal?.aborted) return null
      if (done) break
      size += value.length
      if (size > limit) return null
      parts.push(Buffer.from(value))
    }
  } finally {
    signal?.removeEventListener('abort', stop)
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(parts)
}

function publicRequest(request: Request, url: string, accept: string, signal = AbortSignal.timeout(10_000)) {
  return request(url, {
    method: 'GET', credentials: 'omit', redirect: 'error', signal,
    headers: { Accept: accept, 'User-Agent': 'Project-Zomboid-Vault' }
  })
}

const namedEntities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }
function requirementTitle(text: string) {
  return plain(text.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d{1,7}|#x[a-fA-F0-9]{1,6});/g, (_, entity: string) => {
    if (!entity.startsWith('#')) return namedEntities[entity]
    const n = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
    return n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' '
  }), 180)
}

// Parse only the anonymous Steam template, not links in descriptions, collections or comments.
// A changed or incomplete template is unknown, never evidence that there are no requirements.
function requirements(html: string, id: string): WorkshopRequirements | undefined {
  const description = html.indexOf('<div class="workshopItemDescription" id="highlightContent">')
  if (description < 0) return
  const header = html.slice(0, description)
  const marker = /\bvar\s+publishedfileid\s*=\s*'(\d{1,20})'/.exec(header)
  const project = /<a onclick="SubscribeItem\(\s*'(\d{1,20})',\s*'108600'\s*\);" id="SubscribeItemBtn"/.exec(header)
  if (marker?.[1] !== id || project?.[1] !== id) return
  const start = header.indexOf('<div class="rightDetailsBlock">')
  const end = header.indexOf('<!-- created by -->')
  if (start < 0 || end <= start || end >= project.index) return
  const sidebar = header.slice(start, end)
  const container = '<div class="requiredItemsContainer" id="RequiredItems">'
  const pos = sidebar.indexOf(container)
  if (pos < 0) return /required\s*items?/i.test(sidebar) ? undefined : { items: [] }
  if (sidebar.lastIndexOf(container) !== pos) return
  const link = /\s*<a href="https:\/\/steamcommunity\.com\/(?:workshop|sharedfiles)\/filedetails\/\?id=(\d{1,20})"(?: target="_blank")?(?: data-subscribed="[01]")?>\s*<div class="requiredItem">([^<]{1,2048})<\/div>\s*<\/a>/y
  link.lastIndex = pos + container.length
  const items: WorkshopRequirement[] = []
  const seen = new Set<string>()
  for (;;) {
    const offset = link.lastIndex
    const next = link.exec(sidebar)
    if (!next) {
      if (!items.length || !/^\s*<\/div>\s*<\/div>\s*$/.test(sidebar.slice(offset))) return
      return { items }
    }
    const workshopId = next[1]
    if (!validWorkshopId(workshopId)) return
    if (seen.has(workshopId)) continue
    if (items.length >= 64) return { items, warning: '仅显示前 64 个必需项目，完整列表请查看 Steam 原页。' }
    seen.add(workshopId)
    items.push({ workshopId, title: requirementTitle(next[2]) || '工坊项目 ' + workshopId, state: 'unknown' })
  }
}

export async function workshopRequired(request: Request, row: WorkshopResult, locate: () => Promise<SteamLocations>): Promise<WorkshopRequirements> {
  const id = row.item.workshopId
  if (row.item.source !== 'Steam' || !id || !validWorkshopId(id)) throw new DownloadError('请选择具体的 Steam 工坊项目。')
  const unavailable = (warning: string) => ({ items: [], warning })
  try {
    const url = origin + '/sharedfiles/filedetails/?id=' + id + '&l=english'
    const response = await publicRequest(request, url, 'text/html')
    const bytes = await readWorkshopBody(response, 3 * 1024 * 1024)
    if (response.status === 429 || response.status === 403) return unavailable('Steam 暂时限制了访问，请稍后重试。')
    const result = bytes && requirements(bytes.toString('utf8'), id)
    if (!result) return unavailable('无法核实此项目的工坊前置，请在 Steam 原页确认。')
    if (result.items.length) {
      // Never submit local IDs to Steam. One local pass covers all direct children.
      const local = await locate().then(locations => workshopRecords(locations)).catch(() => [])
      const states = new Map(local.map(item => [item.id, item.state]))
      for (const item of result.items) item.state = states.get(item.workshopId) ?? 'unknown'
    }
    return result
  } catch {
    return unavailable('暂时无法读取工坊前置，请检查网络或在 Steam 原页确认。')
  }
}

// Rebuild only the official Workshop thumbnail path. Never forward arbitrary query strings.
function thumbnail(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 1024) return
  const match = /^https:\/\/(images\.steamusercontent\.com|steamuserimages-a\.akamaihd\.net)(\/ugc\/\d{1,20}\/[0-9a-f]{40}\/?)(?:\?[^#]*)?$/i.exec(raw)
  if (match) return 'https://' + match[1] + match[2] + '?imw=256&imh=256&ima=fit&impolicy=Letterbox'
}

export async function workshopCover(request: Request, row: WorkshopResult) {
  const url = thumbnail(row.metadata?.coverUrl)
  if (!url || row.item.source !== 'Steam' || !row.item.workshopId) return null
  try {
    const response = await publicRequest(request, url, 'image/jpeg,image/png,image/webp,image/gif')
    const bytes = await readWorkshopBody(response, 1024 * 1024)
    if (!bytes) return null
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if ((mime === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) ||
        (mime === 'image/gif' && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) ||
        (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
        (mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')) {
      return 'data:' + mime + ';base64,' + bytes.toString('base64')
    }
  } catch { /* A missing cover leaves the rest of the item available. */ }
  return null
}

export function workshopMetadata(item: Fields, author?: string): Metadata {
  const coverUrl = thumbnail(item.preview_url)
  const tags = Array.isArray(item.tags) ? item.tags.slice(0, 24).map(tag => plain(fields(tag).tag, 50)).filter(Boolean) : []
  const updated = count(item.time_updated)
  // Remote descriptions are plain text excerpts, never HTML, clickable links or BBCode.
  const summary = plain(item.short_description || item.description || item.file_description, 8192)
    .replace(/\[(?:img|previewyoutube)\b[^\]]{0,256}\].*?\[\/(?:img|previewyoutube)\]/gi, ' ')
    .replace(/\[\/?(?:h[123]|list|[*]|b|i|u|s|url|quote|code|spoiler|table|tr|td|th|hr|img|noparse)(?:=[^\]]{0,512})?\]/gi, ' ')
    .replace(/(?:https?|steam|nxm):\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 900)
  return {
    coverUrl,
    preview: {
      author, summary: summary || undefined, tags: [...new Set(tags)], cover: !!coverUrl,
      subscribers: count(item.subscriptions), updated: updated && updated < 4102444800 ? updated : undefined
    }
  }
}

function parseWorkshop(html: string, page: number) {
  // Steam's public browse page carries a JSON snapshot. Parse only data, never evaluate page code.
  const script = /<script\b[^>]*\bid=["']valve-ssr-data["'][^>]*>([\s\S]*?)<\/script\s*>/i.exec(html)
  if (!script) return
  const encoded = fields(fields(JSON.parse(script[1])).renderContext).queryData
  const queries = fields(typeof encoded === 'string' ? JSON.parse(encoded) : encoded).queries
  if (!Array.isArray(queries)) return
  const query = queries.find(q => Array.isArray(q?.queryKey) && q.queryKey[0] === 'workshop_browse')
  const data = fields(query?.state?.data)
  const total = count(data.total_count)
  const pages = count(data.total_pages)
  if (!Array.isArray(data.results) || data.results.length > 100 || (data.eresult != null && data.eresult !== 1) ||
      count(data.current_page) !== page || total == null || pages == null || (total && !pages)) return
  const names = new Map<string, string>()
  if (Array.isArray(data.creator_player_link_details)) {
    for (const creator of data.creator_player_link_details.slice(0, 100)) {
      const person = fields(fields(creator).public_data)
      const name = plain(person.persona_name, 80)
      if (name && typeof person.steamid === 'string') names.set(person.steamid, name)
    }
  }
  const items: WorkshopResult[] = []
  const seen = new Set<string>()
  for (const row of data.results) {
    const item = fields(row)
    const id = item.publishedfileid
    const title = plain(item.title, 180)
    if (typeof id !== 'string' || !validWorkshopId(id) || !title || seen.has(id) ||
        count(item.consumer_appid ?? item.consumer_app_id) !== 108600 || item.banned ||
        (item.visibility != null && item.visibility !== 0) || (item.file_type != null && item.file_type !== 0)) continue
    seen.add(id)
    items.push({
      item: {
        id: randomUUID(), source: 'Steam', title, workshopId: id, workshopSubscription: 'unknown',
        workshopVerified: false, canDownload: false, detail: '工坊号 ' + id + ' · Steam 公开列表',
        page: origin + '/sharedfiles/filedetails/?id=' + id
      },
      metadata: workshopMetadata(item, typeof item.creator === 'string' ? names.get(item.creator) : undefined)
    })
  }
  if (!items.length && (data.results.length || (total && page <= pages))) return
  return { items, total, pages: Math.min(pages, 1000) }
}

const browseCancelled = () => new DownloadError('已取消工坊检索。')

// Keep a deadline for the entire anonymous page, including response body reads.
// Some transports settle late on abort. Never register results from those reads.
async function readPage(request: Request, url: string, cancel: AbortSignal) {
  if (cancel.aborted) throw browseCancelled()
  const limit = new AbortController()
  const signal = AbortSignal.any([limit.signal, cancel])
  const timer = setTimeout(() => limit.abort(), 20_000)
  let stop!: () => void
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  const read = async () => {
    const response = await publicRequest(request, url, 'text/html', signal)
    if (signal.aborted) {
      await response.body?.cancel()
      throw signal.reason
    }
    const bytes = await readWorkshopBody(response, 3 * 1024 * 1024, signal)
    return { status: response.status, bytes }
  }
  try {
    const result = await Promise.race([read(), stopped])
    if (signal.aborted) throw signal.reason
    return result
  } catch {
    if (cancel.aborted) throw browseCancelled()
    return { status: limit.signal.aborted ? 408 : 0, bytes: null }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

function retryDelay(cancel: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (cancel.aborted) return reject(browseCancelled())
    const stop = () => { clearTimeout(timer); reject(browseCancelled()) }
    const timer = setTimeout(() => { cancel.removeEventListener('abort', stop); resolve() }, 1500)
    cancel.addEventListener('abort', stop, { once: true })
  })
}

export async function browseWorkshop(options: WorkshopBrowseOptions, request: Request, cancel = new AbortController().signal): Promise<BrowseResult> {
  const url = browseUrl(options)
  const page = options.page
  const official: Result = { item: {
    id: randomUUID(), source: 'Steam', title: 'Project Zomboid 创意工坊',
    detail: '在 Steam 查看相同筛选条件。', page: url, canDownload: false
  } }
  const unavailable = (warning: string) => ({ page, items: [], official, warning })
  let result = await readPage(request, url, cancel)
  if (result.status === 0 || result.status === 408 || result.status >= 500) {
    await retryDelay(cancel)
    result = await readPage(request, url, cancel)
  }
  if (cancel.aborted) throw browseCancelled()
  const { status, bytes } = result
  if (status === 429 || status === 403) return unavailable('Steam 暂时限制了工坊访问。请稍后重试或打开官方页面。')
  if (status === 408) return unavailable('读取 Steam 工坊超时，已重试一次。请检查网络，或在 Steam 打开相同筛选页。')
  if (status !== 200) return unavailable('暂时无法读取 Steam 工坊。可在 Steam 打开相同筛选页，或直接核对工坊号。')
  if (!bytes) return unavailable('工坊列表内容为空或超过 3 MiB 读取上限。请在 Steam 打开相同筛选页。')
  try {
    const parsed = parseWorkshop(bytes.toString('utf8'), page)
    if (parsed) return { page, official, ...parsed }
  } catch { /* Malformed snapshots are not zero results. */ }
  return unavailable('无法识别 Steam 工坊列表，页面格式可能已变化。请在官方页面查看结果。')
}
