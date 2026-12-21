import assert from 'node:assert/strict'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { WorkshopBrowseOptions } from '../shared/mod-download'
import { createModDownloads } from './mod-download-service'
import type { Request } from './mod-download-sources'
import { browseWorkshop, workshopCover, workshopMetadata } from './workshop-browse'

const options: WorkshopBrowseOptions = { query: '武器 & 战术', category: 'Weapons', build: 'Build 42', page: 2, sort: 'lastupdated' }
const cdn = 'https://images.steamusercontent.com/ugc/123/' + 'A'.repeat(40) + '/'
const row = {
  publishedfileid: '18446744073709551615', consumer_appid: 108600, title: '\u202e Test \n',
  creator: '76561191234', preview_url: cdn + '?token=hidden', tags: [{ tag: 'Build 42' }, { tag: 'Weapons' }],
  short_description: '[b]介绍[/b][img]https://example.invalid/img[/img] https://example.invalid/private',
  subscriptions: 1024, time_updated: 1740000000, file_url: 'https://example.invalid/file', file_type: 0, banned: false
}
function html(data: Record<string, unknown> = {}) {
  const queryData = JSON.stringify({ queries: [
    { queryKey: ['other'], state: { data: { results: [{ ...row, title: 'incorrect' }] } } },
    { queryKey: ['workshop_browse'], state: { data: {
      eresult: 1, current_page: 2, total_count: 73, total_pages: 5,
      creator_player_link_details: [{ public_data: { steamid: row.creator, persona_name: '作者', profile_url: 'hidden' } }],
      results: [row], ...data
    } } }
  ] })
  const payload = JSON.stringify({ renderContext: { queryData }, UserConfig: { private: 'hidden' } })
  return '<script nonce="abc" id="valve-ssr-data" type="application/json">' + payload + '</script>'
}
const offline: Request = async () => { throw new Error('private network error') }
async function fixture(t: TestContext, workshopRequest: Request) {
  const root = await mkdtemp(path.join(tmpdir(), 'pzvault-workshop-'))
  t.after(() => rmdir(root))
  const opened: string[] = []
  let scans = 0
  const service = createModDownloads({
    root, request: offline, workshopRequest, pickZip: async () => null,
    openExternal: async url => { opened.push(url) },
    steam: async () => { scans++; return { steamPath: null, workshopPath: null } }
  })
  return { ...service, opened, scans: () => scans }
}

test('匿名浏览保留 Steam 排序、筛选和页码，仅返回本游戏去重的公开项目，主进程绑定详情地址', async t => {
  const calls: [string, RequestInit][] = []
  const { api, lookupWorkshopId, scans, opened } = await fixture(t, async (url, init) => {
    calls.push([url, init])
    return new Response(html({ results: [
      row, row, { ...row, publishedfileid: '2', consumer_appid: 730 }, { ...row, publishedfileid: '3', banned: true },
      { ...row, publishedfileid: '4', visibility: 2 }, { ...row, publishedfileid: '5', file_type: 2 },
      { ...row, publishedfileid: '18446744073709551616' }, { ...row, publishedfileid: '7', consumer_appid: null }
    ] }))
  })
  const page = await api.workshopBrowse(options)
  assert.equal(scans(), 0)
  assert.equal(opened.length, 0)
  assert.equal(calls.length, 1)
  const [[url, init]] = calls
  assert.equal(url, page.official.page)
  const parsed = new URL(url)
  assert.equal(parsed.origin + parsed.pathname, 'https://steamcommunity.com/workshop/browse/')
  assert.equal(parsed.searchParams.get('appid'), '108600')
  assert.equal(parsed.searchParams.get('searchtext'), options.query)
  assert.equal(parsed.searchParams.get('browsesort'), 'lastupdated')
  assert.equal(parsed.searchParams.get('p'), '2')
  assert.equal(parsed.searchParams.has('days'), false)
  assert.deepEqual(parsed.searchParams.getAll('requiredtags[]'), ['Build 42', 'Weapons'])
  assert.equal(init.credentials, 'omit')
  assert.equal(init.redirect, 'error')
  assert.equal(init.method, 'GET')
  assert.deepEqual([page.page, page.pages, page.total, page.items.length], [2, 5, 73, 1])
  const [entry] = page.items
  assert.equal(entry.title, 'Test')
  assert.equal(entry.workshopVerified, false)
  assert.equal(entry.workshopSubscription, 'unknown')
  assert.equal(entry.canDownload, false)
  assert.equal(lookupWorkshopId(entry.id), row.publishedfileid)
  assert.equal(lookupWorkshopId(page.official.id), undefined)
  assert.deepEqual(entry.workshopPreview, {
    author: '作者', cover: true, summary: '介绍', tags: ['Build 42', 'Weapons'], subscribers: 1024, updated: 1740000000
  })
  assert.doesNotMatch(JSON.stringify(page), /hidden|private|example\.invalid|76561191234|steamusercontent/)
  await assert.rejects(api.start(entry.id), /官方/)
  await assert.rejects(api.open(entry.page), /失效/)
  await assert.rejects(api.workshopCover(cdn), /失效/)
  entry.page = 'https://example.invalid/'
  await api.open(entry.id)
  assert.deepEqual(opened, ['steam://openurl/https://steamcommunity.com/sharedfiles/filedetails/?id=' + row.publishedfileid])
  const updated = await api.workshopRefresh(entry.id)
  assert.equal(scans(), 1)
  assert.equal(calls.length, 1)
  assert.equal(updated.title, entry.title)
  assert.deepEqual(updated.workshopPreview, entry.workshopPreview)
})

test('仅按指定工坊号核实公开详情，说明去掉外链，封面只接受 Steam 缩略图并限制类型与大小', async t => {
  const requests: string[] = []
  let details = 0
  const { api } = await fixture(t, async (url, init) => {
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    if (init.method !== 'POST') {
      requests.push(url)
      return new Response(new Uint8Array([255, 216, 255, 0]), { headers: { 'Content-Type': 'image/jpeg' } })
    }
    details++
    assert.equal(new URL(url).hostname, 'api.steampowered.com')
    assert.equal(init.body, 'itemcount=1&publishedfileids%5B0%5D=123')
    return Response.json({ response: { result: 1, publishedfiledetails: [{
      ...row, result: 1, consumer_app_id: 108600, publishedfileid: '123', short_description: undefined,
      description: '[h1]说明[/h1] [url=https://example.invalid/]正文[/url]'
    }] } })
  })
  const [entry] = await api.search('Steam', 'https://steamcommunity.com/sharedfiles/filedetails/?id=123&token=hidden')
  assert.equal(entry.workshopVerified, true)
  assert.equal(details, 1)
  assert.equal(entry.workshopPreview?.summary, '说明 正文')
  assert.equal(requests.length, 0)
  assert.equal(await api.workshopCover(entry.id), 'data:image/jpeg;base64,/9j/AA==')
  assert.deepEqual(requests, [cdn + '?imw=256&imh=256&ima=fit&impolicy=Letterbox'])
  for (const preview_url of ['http://images.steamusercontent.com/ugc/123', cdn.replace('.com/', '.com.invalid/'),
    cdn.replace('https://', 'https://user@'), cdn.replace('ugc', 'files'), cdn + '../', 'data:image/png;base64,fake']) {
    assert.equal(workshopMetadata({ preview_url }).preview.cover, false)
  }
  for (const r of [
    new Response('<svg />', { headers: { 'Content-Type': 'image/svg+xml' } }),
    new Response('<svg />', { headers: { 'Content-Type': 'image/jpeg' } }),
    new Response(new Uint8Array(1024 * 1024 + 1), { headers: { 'Content-Type': 'image/png' } })
  ]) assert.equal(await workshopCover(async () => r, { item: entry, metadata: workshopMetadata(row) }), null)
})

test('工坊关键词不接收凭据链接、工坊号或伪造筛选，拒绝前不联网', async () => {
  let calls = 0
  for (const invalid of [
    null, {}, { ...options, query: 'nxm://projectzomboid/mods/1?key=private' }, { ...options, query: '123' },
    { ...options, query: 'https://steamcommunity.com/sharedfiles/filedetails/?id=42&token=private' },
    { ...options, category: '__proto__' }, { ...options, sort: 'friends' }, { ...options, build: 'Build 42&days=90' },
    { ...options, page: -1 }, { ...options, page: 1.2 }, { ...options, page: 1001 }, { ...options, query: 'q'.repeat(161) }
  ]) await assert.rejects(browseWorkshop(invalid as WorkshopBrowseOptions, async () => { calls++; return new Response('') }), /筛选/)
  assert.equal(calls, 0)
})

test('空结果与网络异常分开处理，超限、错页、限流、异站和格式变化均保留固定的官方入口', async t => {
  const empty = await browseWorkshop({ ...options, sort: 'trend', query: '', page: 1 }, async url => {
    const params = new URL(url).searchParams
    assert.equal(params.get('days'), '7')
    assert.equal(params.has('searchtext'), false)
    return new Response(html({ current_page: 1, total_pages: 0, total_count: 0, results: [] }))
  })
  assert.equal(empty.warning, undefined)
  assert.equal(empty.total, 0)
  const { api, opened } = await fixture(t, offline)
  const page = await api.workshopBrowse(options)
  assert.match(page.warning!, /无法读取/)
  assert.doesNotMatch(JSON.stringify(page), /private/)
  assert.equal(opened.length, 0)
  await api.open(page.official.id)
  assert.deepEqual(opened, ['steam://openurl/' + page.official.page])
  for (const response of [
    new Response('blocked', { status: 429 }), new Response('<script>throw new Error()</script>'),
    new Response(html({ current_page: 1 })), new Response(html({ eresult: 2 })), new Response(html({ results: [{ ...row, consumer_appid: 730 }] })),
    new Response(html() + ' '.repeat(3 * 1024 * 1024)), Response.redirect('https://example.invalid/')
  ]) {
    const result = await browseWorkshop(options, async () => response)
    assert.equal(result.items.length, 0)
    assert.ok(result.warning)
    assert.equal(result.total, undefined)
  }
})
