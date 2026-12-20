import { randomUUID } from 'node:crypto'
import type { DownloadEntry, DownloadSource, WorkshopState } from '../shared/mod-download'
import { workshopState, type SteamLocations } from './mod-download-workshop'

export type Asset = {
  repository: string; repositoryId: string; version: string; assetId: string
  bytes: number; name: string; expected: string | null
}
export type Result = { item: DownloadEntry; asset?: Asset }
export type Request = (url: string, init: RequestInit) => Promise<Response>
export const maxPackageBytes = 512 * 1024 * 1024
export class DownloadError extends Error {}
export const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i
const api = 'https://api.github.com'
const allowedHosts = new Set(['api.github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
const safeText = (s: string) => s.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 200)
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new DownloadError('GitHub 返回的资源信息不完整。')
  return v as Record<string, unknown>
}
const id = (value: unknown) => {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new DownloadError('资源标识无效。')
  return String(value)
}

async function get(request: Request, endpoint: string, signal: AbortSignal, binary = false, offset = 0): Promise<Response> {
  let url = new URL(api + endpoint)
  for (let attempt = 0; attempt <= 4; attempt++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !(binary ? allowedHosts.has(url.hostname) : url.hostname === 'api.github.com')) {
      throw new DownloadError('重定向超出 GitHub 资源域名范围，下载已停止。')
    }
    const headers: Record<string, string> = {
      Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json',
      'User-Agent': 'Project-Zomboid-Vault',
      'Accept-Encoding': 'identity'
    }
    if (offset) headers.Range = 'bytes=' + offset + '-'
    const result = await request(url.href, { signal, redirect: 'manual', credentials: 'omit', headers })
    if (result.status === 200 || binary && result.status === 206) return result
    await result.body?.cancel()
    const location = result.headers.get('location')
    if (location && [301, 302, 303, 307, 308].includes(result.status)) {
      url = new URL(location, url)
      continue
    }
    if ([403, 429].includes(result.status)) throw new DownloadError('GitHub 暂时限制访问或该仓库不公开。请稍后重试。')
    if (result.status === 404) throw new DownloadError('没有找到公开仓库、Release 或指定资源。')
    throw new DownloadError('GitHub 访问失败，状态码 ' + result.status)
  }
  throw new DownloadError('GitHub 重定向次数过多。')
}

async function json(request: Request, endpoint: string, signal: AbortSignal) {
  const response = await get(request, endpoint, signal)
  const reader = response.body?.getReader()
  if (!reader) throw new DownloadError('GitHub 没有返回信息。')
  const parts: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > 3 * 1024 * 1024) throw new DownloadError('GitHub 返回信息过大。')
      parts.push(Buffer.from(value))
    }
  } finally { await reader.cancel().catch(() => undefined) }
  return object(JSON.parse(Buffer.concat(parts).toString('utf8')))
}

const repository = async (request: Request, slug: string, signal: AbortSignal) => {
  const repo = await json(request, '/repos/' + slug, signal)
  if (repo.private !== false || typeof repo.full_name !== 'string' || repo.full_name.toLowerCase() !== slug.toLowerCase()) {
    throw new DownloadError('仓库身份有变化，请使用当前公开仓库地址。')
  }
  return id(repo.id)
}

export async function openAsset(request: Request, asset: Asset, signal: AbortSignal, offset: number) {
  if (await repository(request, asset.repository, signal) !== asset.repositoryId) throw new DownloadError('仓库身份已变化，请重新检索。')
  return get(request, '/repos/' + asset.repository + '/releases/assets/' + asset.assetId, signal, true, offset)
}

function pageURL(query: string): URL | undefined {
  if (!/[:/\\]/.test(query)) return undefined
  if (!/^https:\/\//i.test(query) || query.includes('\\')) throw new DownloadError('只支持对应平台的公开 HTTPS 链接。')
  const url = new URL(query)
  if (url.username || url.password || url.port) throw new DownloadError('请使用不含凭证和端口的官方页面。')
  return url
}

function githubTarget(input: string) {
  if (repoPattern.test(input)) return { slug: input }
  const url = pageURL(input)
  if (!url) return null
  const match = /^\/([^/]+\/[^/]+)(?:\/releases(?:\/(latest|tag\/([^/]+)|download\/([^/]+)\/([^/]+)|latest\/download\/([^/]+)))?)?\/?$/.exec(url.pathname)
  if (url.hostname !== 'github.com' || !match || !repoPattern.test(match[1]) || url.search) {
    throw new DownloadError('请输入 GitHub 的 owner/repo 或公开 Release 页面及附件链接。')
  }
  const tag = match[3] || match[4] ? decodeURIComponent(match[3] ?? match[4]) : undefined
  if (tag === '.' || tag === '..' || tag && (tag.length > 180 || safeText(tag) !== tag)) throw new DownloadError('版本标记无效。')
  const file = match[5] || match[6] ? decodeURIComponent(match[5] ?? match[6]) : undefined
  return { slug: match[1], tag, file }
}

const entry = (source: DownloadSource, title: string, detail: string, page: string): DownloadEntry =>
  ({ source, title, detail, page, id: randomUUID(), canDownload: false })

async function github(request: Request, query: string): Promise<Result[]> {
  const target = githubTarget(query)
  const signal = AbortSignal.timeout(25_000)
  if (!target) {
    if (query.length < 2 || query.length > 120) throw new DownloadError('请输入关键词、owner/repo 或公开 Release 地址。')
    const search = await json(request, '/search/repositories?per_page=12&q=' + encodeURIComponent('zomboid ' + query), signal)
    if (!Array.isArray(search.items)) throw new DownloadError('无法读取仓库搜索结果。')
    const results: Result[] = []
    for (const record of search.items.slice(0, 12)) {
      const { full_name, description, private: hidden } = object(record)
      if (typeof full_name !== 'string' || !repoPattern.test(full_name) || hidden !== false) continue
      const detail = '未验证的公开仓库 · ' + (typeof description === 'string' ? safeText(description) : '可查看最新 Release')
      results.push({ item: { ...entry('GitHub', full_name, detail, 'https://github.com/' + full_name), query: full_name } })
    }
    return results
  }
  const { slug, tag, file } = target
  const repoId = await repository(request, slug, signal)
  const release = await json(request, '/repos/' + slug + '/releases/' + (tag ? 'tags/' + encodeURIComponent(tag) : 'latest'), signal)
  if (release.draft !== false || !Array.isArray(release.assets) ||
      typeof release.tag_name !== 'string' || !release.tag_name || (tag && release.tag_name !== tag)) {
    throw new DownloadError('无法核对公开 Release 信息。')
  }
  const version = safeText(release.tag_name)
  const page = 'https://github.com/' + slug + '/releases/tag/' + encodeURIComponent(version)
  const output: Result[] = []
  for (const value of release.assets.slice(0, 100)) {
    const data = object(value)
    const { name, digest, size } = data
    if (data.state !== 'uploaded' || typeof name !== 'string' || !/\.zip$/i.test(name) || name !== safeText(name) ||
        /[\\/:]/.test(name) || (file && name !== file) || !Number.isSafeInteger(size)) continue
    const bytes = Number(size)
    const item: DownloadEntry = { ...entry('GitHub', name, slug + ' · ' + version, page), bytes, version }
    if (bytes <= 0 || bytes > maxPackageBytes) item.detail += ' · 超出 512 MiB 限制或内容为空'
    else if (digest != null && (typeof digest !== 'string' || !/^sha256:[\da-f]{64}$/i.test(digest))) item.detail += ' · 摘要格式异常'
    else {
      const expected = typeof digest === 'string' ? digest.slice(7).toUpperCase() : null
      item.detail += expected ? ' · 有上游 SHA-256' : ' · 无上游摘要，仅计算本地校验值，暂停后需从头下载'
      item.canDownload = true
      item.repositoryId = repoId
      item.assetId = id(data.id)
      output.push({ item, asset: { repository: slug, repositoryId: repoId, assetId: item.assetId, name, version, bytes, expected } })
      continue
    }
    output.push({ item })
  }
  return output.length ? output : [{ item: entry('GitHub', slug, '这个 Release 中没有匹配的 ZIP 附件。', page) }]
}

const workshopLabels: Record<WorkshopState, string> = {
  'not-found': '本机清单中未找到该项目',
  downloading: '本机已有详情，可能仍在下载',
  installed: '本机清单与 MOD 目录已匹配',
  'needs-update': '本机与最新清单版本不同',
  unknown: '无法确认本机状态'
}

export async function findDownloads(source: DownloadSource, value: string, request: Request, steam: () => Promise<SteamLocations>): Promise<Result[]> {
  if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f]/.test(value)) throw new DownloadError('请输入有效查询。')
  const query = value.trim()
  if (source === 'GitHub') return github(request, query)
  const url = pageURL(query)
  const numeric = /^[1-9]\d{0,19}$/
  if (source === 'Steam') {
    const workshopId = url ? url.searchParams.get('id') : numeric.test(query) ? query : null
    if (url && (url.hostname !== 'steamcommunity.com' || !/^\/(sharedfiles|workshop)\/filedetails\/?$/.test(url.pathname) ||
        !workshopId || !numeric.test(workshopId))) throw new DownloadError('请输入创意工坊项目号或详情页链接。')
    if (workshopId) {
      const state = await workshopState(await steam(), workshopId)
      const item = entry('Steam', '工坊项目 ' + workshopId, workshopLabels[state] + '。订阅状态与操作请在 Steam 内确认。',
        'https://steamcommunity.com/sharedfiles/filedetails/?id=' + workshopId)
      return [{ item: { ...item, workshopState: state } }]
    }
    return [{ item: entry('Steam', query || 'Project Zomboid 创意工坊', '在 Steam 打开官方搜索页，不会自动订阅。',
      'https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=' + encodeURIComponent(query)) }]
  }
  if (source !== 'Nexus') throw new DownloadError('未知的 MOD 来源。')
  const nexusId = url ? /^\/(?:games\/)?projectzomboid\/mods\/([1-9]\d{0,19})\/?$/i.exec(url.pathname)?.[1] : numeric.test(query) ? query : undefined
  if (url && (!['www.nexusmods.com', 'nexusmods.com'].includes(url.hostname) || !nexusId)) {
    throw new DownloadError('请输入 Nexus Mods 的 Project Zomboid 项目号或 MOD 页面链接。')
  }
  const page = nexusId ? 'https://www.nexusmods.com/projectzomboid/mods/' + nexusId + '?tab=files'
    : 'https://www.nexusmods.com/games/projectzomboid/mods?keyword=' + encodeURIComponent(query)
  return [{ item: entry('Nexus', nexusId ? 'Nexus Mods · ' + nexusId : query || 'Project Zomboid 模组', '在官网确认并下载 ZIP，然后从本地导入。', page) }]
}
