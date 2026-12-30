import { createHash, randomUUID } from 'node:crypto'

import type { DownloadEntry, NexusAccess } from '../shared/mod-download'
import { DownloadError, maxPackageBytes } from './mod-download-error'
import type { Asset, Request, Result } from './mod-download-sources'

// Public metadata: https://graphql.nexusmods.com/ (mods, mod, modFiles).
// Credentials and download grants: https://api.swaggerhub.com/apis/NexusMods/nexus-mods_public_api_params_in_form_data/1.0
const api = 'https://api.nexusmods.com'
const domain = 'projectzomboid'
const gameId = 583
const official = 'https://www.nexusmods.com/'
const modFields = 'modId gameId game { domainName } name version status summary'
const searchQuery = 'query PzVaultMods($filters: ModsFilter!) { mods(count: 15, filter: $filters) { nodes { ' + modFields + ' } } }'
const detailsQuery = 'query PzVaultFiles($modId: ID!) { mod(gameId: 583, modId: $modId) { ' + modFields + ' }' +
  ' modFiles(gameId: 583, modId: $modId) { fileId modId game { id domainName } category name version sizeInBytes manager uri detectedFileExtension scannedV2 } }'
const positive = (v: unknown): string | undefined => {
  if (typeof v !== 'number' && typeof v !== 'string') return
  const s = String(v)
  if (/^[1-9]\d{0,15}$/.test(s) && Number.isSafeInteger(Number(s))) return s
}
const modPage = (id: string, file?: string) => official + domain + '/mods/' + id + '?tab=files' + (file ? '&file_id=' + file : '')
const label = (s: unknown, max = 150) => typeof s === 'string'
  ? s.replace(/(?:https?:|nxm:)\/\/\S+|(?:key|token|signature|user_id)\s*=\s*\S+/gi, '')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max)
  : ''
const item = (title: string, detail: string, page: string): DownloadEntry =>
  ({ source: 'Nexus', id: randomUUID(), title, detail, page, canDownload: false })
type Row = Record<string, unknown>
const row = (v: unknown): Row => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new DownloadError('Nexus 返回的信息不完整。')
  return v as Row
}

type Grant = { key: string; expires: number }
type Account = { access: 'premium' | 'standard'; user: string }
type Lookup = { modId: string; fileId?: string; grant?: Grant & { user: string } }
const grants = new Map<string, Grant & { account: string }>()
let generation = 0
export function clearNexusAuthorizations(): void {
  generation++
  grants.clear()
}

const grantId = (asset: Asset, apiKey: string) =>
  createHash('sha256').update(JSON.stringify([
    asset.repositoryId, asset.assetId, asset.name, asset.version, asset.bytes, apiKey
  ])).digest('hex')
// Bind a grant to the verified account without retaining its user ID.
const accountTag = (account: Account, apiKey: string) =>
  createHash('sha256').update(JSON.stringify([account.user, apiKey])).digest('hex')
const expired = (time: number) => time <= Math.floor(Date.now() / 1000)
const activeGrant = (id: string) => {
  const grant = grants.get(id)
  if (grant && !expired(grant.expires)) return grant
  grants.delete(id)
}
// Fail stale retries before creating a queue entry. The worker still validates
// the actual account, file metadata and expiry again before requesting a link.
export function nexusRequirement(asset: Asset, access: NexusAccess, key?: string) {
  if (!key || access === 'unconfigured') return 'connect' as const
  if (access !== 'premium' && !activeGrant(grantId(asset, key))) return 'confirm' as const
}
export function assertNexusReady(asset: Asset, access: NexusAccess, key?: string) {
  const needed = nexusRequirement(asset, access, key)
  if (needed === 'connect') throw new DownloadError('请先连接 Nexus 账号，再继续下载。')
  if (needed === 'confirm') throw new DownloadError('该文件没有有效的 NXM 授权，请到官网重新确认下载。')
}
const assertCurrent = (token: number) => {
  if (generation !== token) throw new DownloadError('Nexus 授权已经更改，请重新检查。')
}

function parse(value: string): Lookup | undefined {
  if (/^\d+$/.test(value)) {
    if (!positive(value)) throw new DownloadError('请输入有效的 Nexus 项目号。')
    return { modId: value }
  }
  if (!/[\\/:?=&]/.test(value)) return undefined
  const invalid = new DownloadError('请使用 Project Zomboid 的 Nexus 官方 MOD 页面或有效的 NXM 授权。')
  if (value.includes('\\') || /\s|\/\.\.?\/|%2e/i.test(value)) throw invalid
  let url: URL
  try { url = new URL(value) } catch { throw invalid }
  if (url.username || url.password || url.port) throw invalid
  if (url.protocol === 'nxm:') {
    const match = /^\/mods\/([1-9]\d*)\/files\/([1-9]\d*)\/?$/.exec(url.pathname)
    if (!match || url.hostname.toLowerCase() !== domain || url.hash || !positive(match[1]) || !positive(match[2])) throw invalid
    const params = new URLSearchParams(url.search.replace(/\+/g, '%2B'))
    const key = params.get('key')
    const user = positive(params.get('user_id'))
    const expires = positive(params.get('expires'))
    if (params.size !== 3 || !key || !/^[a-z0-9_+/.=-]{1,1024}$/i.test(key) || !user || !expires || Number(expires) > 253402300799) throw invalid
    if (expired(Number(expires))) throw new DownloadError('NXM 授权已过期，请重新到官网确认下载。')
    return { modId: match[1], fileId: match[2], grant: { user, key, expires: Number(expires) } }
  }
  const match = /^\/(?:games\/)?projectzomboid\/mods\/([1-9]\d*)\/?$/i.exec(url.pathname)
  if (url.protocol !== 'https:' || !['www.nexusmods.com', 'nexusmods.com'].includes(url.hostname) ||
      !match || !positive(match[1]) || url.searchParams.getAll('file_id').length > 1) throw invalid
  const fileId = url.searchParams.get('file_id')
  if (fileId !== null && !positive(fileId)) throw invalid
  return { modId: match[1], fileId: fileId ?? undefined }
}

// Never pass transport/JSON errors, raw response bodies, signed URLs, or a
// redirect from an authenticated request to the renderer or job history.
const headers = { 'User-Agent': 'Project-Zomboid-Vault', 'Accept-Encoding': 'identity' }
class Unavailable extends DownloadError {}
async function send(request: Request, url: string, init: RequestInit) {
  try {
    return await request(url, { ...init, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' })
  } catch {
    throw new Unavailable('Nexus 请求未完成，请检查网络或稍后重试。')
  }
}

class AuthorizationRejected extends DownloadError {}
export class NexusAccountRejected extends DownloadError {
  constructor() { super('Nexus 未接受账号授权，请重新连接后再核对文件。') }
}

async function json(request: Request, endpoint: string, signal: AbortSignal, options: { apiKey?: string; body?: string }) {
  const response = await send(request, api + endpoint, {
    signal, method: options.body ? 'POST' : 'GET', body: options.body,
    headers: { ...headers, Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.apiKey ? { apikey: options.apiKey } : {}) }
  })
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 429) throw new DownloadError('Nexus 请求额度已用完，请稍后重试。')
    if (endpoint === '/v1/users/validate.json' && [401, 403].includes(response.status)) throw new NexusAccountRejected()
    if ([401, 403, 410].includes(response.status)) throw new AuthorizationRejected('Nexus 未授权或授权已过期，请在官网重新确认。')
    throw new DownloadError('Nexus 接口暂不可用，请稍后重试。')
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 3 * 1024 * 1024) throw new Error()
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new DownloadError('Nexus 返回的数据过大或无法解析。')
  } finally { await reader.cancel().catch(() => undefined) }
}

async function accountFor(request: Request, apiKey: string, signal: AbortSignal): Promise<Account> {
  if (!/^[!-~]{12,1024}$/.test(apiKey)) throw new DownloadError('Nexus API Key 格式无效。')
  const info = row(await json(request, '/v1/users/validate.json', signal, { apiKey }))
  const user = positive(info.user_id)
  if (!user || typeof info.is_premium !== 'boolean') throw new DownloadError('无法核验 Nexus 账号权限。')
  return { user, access: info.is_premium ? 'premium' : 'standard' }
}

export async function verifyNexusAccount(request: Request, key: string, cancel?: AbortSignal) {
  const limit = AbortSignal.timeout(15_000)
  const signal = cancel ? AbortSignal.any([limit, cancel]) : limit
  const stopped = () => new DownloadError(cancel?.aborted ? '本次 Nexus 授权核对已取消。' : 'Nexus 账号核对超时，请检查网络后重试。')
  if (signal.aborted) throw stopped()
  let abort!: () => void
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(stopped())
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    // A transport can still return a late reply after abort. No session state
    // changes until the caller accepts the result for its own live request.
    const account = await Promise.race([accountFor(request, key, signal), canceled])
    if (signal.aborted) throw stopped()
    return { access: account.access, tag: accountTag(account, key) }
  } finally { signal.removeEventListener('abort', abort) }
}

export async function nexusAccess(request: Request, apiKey?: string, signal?: AbortSignal): Promise<NexusAccess> {
  if (!apiKey) return 'unconfigured'
  return (await verifyNexusAccount(request, apiKey, signal)).access
}

async function publicInfo(request: Request, signal: AbortSignal, query: string, variables: Row) {
  const result = row(await json(request, '/v2/graphql', signal, { body: JSON.stringify({ query, variables }) }))
  if (result.errors) throw new DownloadError('Nexus 没有返回完整的公开资料。')
  return row(result.data)
}

function modInfo(value: unknown, expected?: string) {
  const mod = row(value)
  const id = positive(mod.modId)
  if (!id || (expected && expected !== id) || positive(mod.gameId) !== String(gameId) || row(mod.game).domainName !== domain ||
      mod.status !== 'published' || !label(mod.name)) throw new DownloadError('无法确认 Nexus 项目的游戏归属、项目号或发布状态。')
  return { id, title: label(mod.name), version: label(mod.version, 80), summary: label(mod.summary, 250) }
}

const readyCategories = new Set(['MAIN', 'UPDATE', 'OPTIONAL', 'MISCELLANEOUS'])
const verified = new Set(['VERIFIED', 'INTERNALLY_VERIFIED', 'MANUALLY_VERIFIED'])
function fileInfo(value: unknown, mod: string) {
  const f = row(value)
  const file = positive(f.fileId)
  const game = row(f.game)
  if (!file || positive(f.modId) !== mod || game.domainName !== domain || positive(game.id) !== String(gameId)) {
    throw new DownloadError('Nexus 文件所属的游戏或项目与选择不一致。')
  }
  const title = label(f.name)
  const version = label(f.version, 80)
  const bytes = Number(positive(f.sizeInBytes) ?? 0)
  // Older records carry the actual filename in uri. New records carry a
  // storage identifier, so never expose uri or use it as a download link.
  const oldExt = typeof f.uri === 'string' && /^[^\\/:?&#]+\.[a-z0-9]+$/i.test(f.uri) ? f.uri.split('.').pop()?.toLowerCase() : undefined
  const ext = typeof f.detectedFileExtension === 'string' ? f.detectedFileExtension.toLowerCase() : oldExt
  const reason = !readyCategories.has(String(f.category)) ? '旧版、归档或不可用文件'
    : ext !== 'zip' || (oldExt && oldExt !== 'zip') ? '仅支持可核实的 ZIP 包'
    : !title || !version || f.version !== version ? '文件名或版本无法确认'
    : !bytes || bytes > maxPackageBytes ? '未提供准确字节数或超过 512 MiB'
    : !verified.has(String(f.scannedV2)) ? 'Nexus 尚未确认文件扫描状态'
    : f.manager !== 1 ? '此文件未开放管理器下载' : ''
  const name = title.replace(/[\\/:*?"<>|]/g, '_').replace(/\.zip$/i, '') + '-nexus-' + file + '.zip'
  const asset: Asset = { source: 'Nexus', repository: domain, repositoryId: mod, assetId: file, bytes, version, name, expected: null }
  return { asset, reason, title: title || '文件 ' + file, candidate: !reason && (f.category === 'MAIN' || f.category === 'UPDATE') }
}

async function filesFor(request: Request, lookup: Lookup, signal: AbortSignal) {
  const data = await publicInfo(request, signal, detailsQuery, { modId: lookup.modId })
  const mod = modInfo(data.mod, lookup.modId)
  if (!Array.isArray(data.modFiles)) throw new DownloadError('Nexus 没有返回可核验的文件清单。')
  const seen = new Set<string>()
  const files = data.modFiles.map(value => fileInfo(value, mod.id)).filter(({ asset }) => {
    if (seen.has(asset.assetId)) throw new DownloadError('Nexus 文件号重复，请重新检索。')
    seen.add(asset.assetId)
    return !lookup.fileId || asset.assetId === lookup.fileId
  })
  if (lookup.fileId && !files.length) throw new DownloadError('指定的 Nexus 文件已不可用。')
  return { mod, files }
}

function rememberGrant(id: string, grant: Grant, account: string) {
  for (const [key, value] of grants) if (expired(value.expires)) grants.delete(key)
  grants.delete(id)
  if (grants.size >= 32) grants.delete(grants.keys().next().value!)
  grants.set(id, { key: grant.key, expires: grant.expires, account })
}

export async function findNexusDownloads(value: string, request: Request, apiKey?: string, expected?: DownloadEntry, sessionTag?: string): Promise<Result[]> {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f]/.test(value)) throw new DownloadError('Nexus 查询无效。')
  const input = value.trim()
  const lookup = parse(input)
  if (expected && (!lookup?.grant || expected.source !== 'Nexus' || !expected.nexusDownload ||
      expected.repositoryId !== lookup.modId || expected.assetId !== lookup.fileId)) {
    throw new DownloadError('NXM 与所选项目号或文件号不同，请复制所选文件的授权链接。')
  }
  const signal = AbortSignal.timeout(20_000)
  const token = generation
  if (!lookup) {
    const page = official + 'games/' + domain + '/mods?keyword=' + encodeURIComponent(input)
    const filters = { gameId: [{ op: 'EQUALS', value: String(gameId) }], op: 'AND',
      ...(input ? { nameStemmed: [{ op: 'MATCHES', value: input }] } : {}) }
    try {
      const data = await publicInfo(request, signal, searchQuery, { filters })
      const entries = row(data.mods).nodes
      if (Array.isArray(entries) && entries.length) return entries.slice(0, 15).map(value => {
        const mod = modInfo(value)
        return { item: { ...item(mod.title, mod.summary || '查看公开文件清单', modPage(mod.id)), version: mod.version, query: mod.id } }
      })
    } catch { /* The official public search remains usable without API access. */ }
    return [{ item: item('Nexus Mods · Project Zomboid', '未取得公开结果，请到官网搜索。', page) }]
  }

  if (lookup.grant && !apiKey) throw new DownloadError('使用 NXM 授权前请先连接 Nexus 账号。')
  const { modId, fileId, grant } = lookup
  let details: Awaited<ReturnType<typeof filesFor>>
  try { details = await filesFor(request, lookup, signal) }
  catch (error) {
    if (grant) throw error
    return [{ item: item('Nexus Mods · ' + modId, '未能核验公开资料，请到官网查看。', modPage(modId, fileId)) }]
  }
  const { mod, files } = details
  if (!files.length) return [{ item: item(mod.title, '没有公开文件。', modPage(modId)) }]
  assertCurrent(token)
  const account = apiKey ? await accountFor(request, apiKey, signal) : null
  assertCurrent(token)
  const tag = account && apiKey ? accountTag(account, apiKey) : undefined
  if (sessionTag && sessionTag !== tag) throw new NexusAccountRejected()
  if (grant && grant.user !== account?.user) throw new DownloadError('NXM 与当前账号不一致，请用同一个 Nexus 账号确认下载。')
  if (grant && expired(grant.expires)) throw new DownloadError('NXM 授权已过期，请重新到官网确认下载。')
  return files.sort((a, b) => Number(!!a.reason) - Number(!!b.reason)).map(({ asset, title, reason, candidate }) => {
    if (grant && reason) throw new DownloadError('无法使用此 NXM。' + reason + '。')
    if (expected && (expected.title !== mod.title + ' · ' + title || expected.bytes !== asset.bytes || expected.version !== asset.version)) {
      throw new DownloadError('文件名称、大小或版本已变化，请重新检索并核对文件。')
    }
    const id = account && apiKey ? grantId(asset, apiKey) : ''
    if (grant && id && tag) rememberGrant(id, grant, tag)
    const current = activeGrant(id)
    const allowed = !reason && (account?.access === 'premium' || !!current && current.account === tag)
    const hint = reason || (allowed ? '仅计算本地 SHA-256，暂停后从头下载'
      : account ? '请在官网确认管理器下载，再导入 NXM 授权' : '可连接 Nexus 账号，或在官网下载后导入')
    const entry = item(mod.title + ' · ' + title, hint, modPage(modId, asset.assetId) + (account && !reason ? '&nmm=1' : ''))
    entry.version = asset.version
    entry.repositoryId = modId
    entry.assetId = asset.assetId
    entry.candidate = candidate
    if (!reason) {
      entry.nexusDownload = !account ? 'connect' : account.access === 'premium' ? 'premium' : allowed ? 'granted' : 'confirm'
      if (entry.nexusDownload === 'granted') entry.nexusExpiresAt = current?.expires
    }
    if (asset.bytes) entry.bytes = asset.bytes
    if (!allowed) return { item: entry }
    entry.canDownload = true
    return { item: entry, asset }
  })
}

function mirror(value: unknown, base?: URL): URL | undefined {
  if (typeof value !== 'string' || /[\x00-\x20\\]/.test(value) || value.length > 8192) return
  let url: URL
  try { url = new URL(value, base) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !(/^[a-z0-9-]+\.nexus-cdn\.com$/.test(url.hostname) ||
        /^(?:(?:premium-|supporter-)?files|fs-[a-z0-9-]+)\.nexusmods\.com$/.test(url.hostname))) return
  return url
}

async function binary(request: Request, url: URL, signal: AbortSignal, bytes: number, token: number): Promise<Response> {
  for (let hop = 0; hop <= 4; hop++) {
    assertCurrent(token)
    signal.throwIfAborted()
    const response = await send(request, url.href, { signal, headers })
    if (response.status === 200 && response.body) {
      const length = response.headers.get('content-length')
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (generation !== token || (length !== null && positive(length) !== String(bytes)) ||
          (type && !['application/zip', 'application/x-zip-compressed', 'application/octet-stream', 'binary/octet-stream'].includes(type))) {
        await response.body.cancel().catch(() => undefined)
        throw new DownloadError('Nexus 授权、文件类型或响应大小与预期不一致。')
      }
      // Do not forward the transport URL, headers or cookies to other layers.
      return new Response(response.body, { headers: length ? { 'content-length': length } : {} })
    }
    await response.body?.cancel().catch(() => undefined)
    if ([408, 500, 502, 503, 504].includes(response.status)) {
      throw new Unavailable('Nexus 镜像暂时不可用，请稍后重试。')
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const next = mirror(response.headers.get('location'), url)
    if (!next) break
    url = next
  }
  throw new DownloadError('Nexus 下载地址已过期或超出受支持的官方镜像范围。')
}

export async function openNexusAsset(request: Request, asset: Asset, signal: AbortSignal, offset: number, apiKey?: string,
  noteAccess?: (access: Account['access']) => void, sessionTag?: string): Promise<Response> {
  if (!apiKey || asset.source !== 'Nexus' || asset.repository !== domain || typeof asset.repositoryId !== 'string' ||
      typeof asset.assetId !== 'string' || !positive(asset.repositoryId) || !positive(asset.assetId) || offset !== 0 || asset.expected !== null) {
    throw new DownloadError('Nexus 任务来源或授权无效，请重新检索并从头下载。')
  }
  const token = generation
  const account = await accountFor(request, apiKey, signal)
  assertCurrent(token)
  if (sessionTag && accountTag(account, apiKey) !== sessionTag) throw new NexusAccountRejected()
  noteAccess?.(account.access)
  const id = grantId(asset, apiKey)
  const grant = activeGrant(id)
  if (account.access !== 'premium' && grant?.account !== accountTag(account, apiKey)) {
    throw new DownloadError('请在官网重新确认下载并导入 NXM 授权。')
  }
  const { files } = await filesFor(request, { modId: asset.repositoryId, fileId: asset.assetId }, signal)
  const current = files[0]
  if (current.reason || current.asset.name !== asset.name || current.asset.version !== asset.version || current.asset.bytes !== asset.bytes) {
    throw new DownloadError('Nexus 文件状态、名称、版本或大小已经变化，请重新检索。')
  }
  assertCurrent(token)
  let endpoint = '/v1/games/' + domain + '/mods/' + asset.repositoryId + '/files/' + asset.assetId + '/download_link.json'
  if (account.access !== 'premium') {
    if (!grant || activeGrant(id) !== grant) throw new DownloadError('NXM 授权已变化或过期。')
    endpoint += '?' + new URLSearchParams({ key: grant.key, expires: String(grant.expires) })
  }
  const links = await json(request, endpoint, signal, { apiKey }).catch(error => {
    if (error instanceof AuthorizationRejected && grants.get(id) === grant) grants.delete(id)
    throw error
  })
  // Only try another official mirror before handing any response body to
  // the writer. Refused grants, redirects off the allowlist, bad metadata,
  // throttling and cancellations must never cause automatic retries.
  const tried = new Set<string>()
  let unavailable: Unavailable | undefined
  if (Array.isArray(links)) for (const candidate of links) {
    const url = mirror(row(candidate).URI)
    if (!url || tried.has(url.href)) continue
    assertCurrent(token)
    signal.throwIfAborted()
    tried.add(url.href)
    try { return await binary(request, url, signal, asset.bytes, token) }
    catch (error) {
      if (!(error instanceof Unavailable)) throw error
      unavailable = error
      if (tried.size === 3) break
    }
  }
  if (unavailable) throw unavailable
  throw new DownloadError('Nexus 没有返回受支持的官方镜像，请从官网手动下载。')
}
