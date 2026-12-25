import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ZipFile } from 'yazl'

import { maxPackageBytes } from './mod-download-error'
import { clearNexusAuthorizations, findNexusDownloads, nexusAccess, openNexusAsset } from './mod-download-nexus'
import { createModDownloads } from './mod-download-service'
import type { Asset, Request } from './mod-download-sources'
import { withPackage } from './mod-package-archive'

const key = 'fixture-only-api-key'
const user = '40299317'
const secret = /fixture-only-api-key|private-nxm|signed-mirror|40299317|nxm:\/\/|private-email/
const page = 'https://www.nexusmods.com/projectzomboid/mods/77?tab=files'
const mirror = 'https://files.nexus-cdn.com/a.zip?token=signed-mirror'
const expires = Math.floor(Date.now() / 1000) + 3600
const nxm = 'nxm://projectzomboid/mods/77/files/100?key=private-nxm%2B%2F%3D&expires=' + expires + '&user_id=' + user
const zip = Buffer.from('PK\x03\x04synthetic bytes')
const game = { id: 583, domainName: 'projectzomboid' }
const mod = { modId: 77, gameId: 583, game, status: 'published', name: 'Fixture', version: '2.5', summary: 'Sample' }
const file = {
  modId: 77, fileId: 100, game, category: 'MAIN', name: 'Fixture pack', version: '2.1', manager: 1,
  detectedFileExtension: 'zip', scannedV2: 'VERIFIED', sizeInBytes: String(zip.length), uri: 'xx/xx/xx/opaque-identifier'
}
const json = (data: unknown) => new Response(JSON.stringify(data))
const signal = () => AbortSignal.timeout(2_000)
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

function upstream(premium = true) {
  const calls: Array<{ url: URL; init: RequestInit }> = []
  const state = {
    files: [file] as unknown[], mod: { ...mod }, premium, user,
    link: () => json([{ URI: mirror }]),
    binary: () => new Response(zip, { headers: { 'content-length': String(zip.length), 'x-mirror-url': mirror } })
  }
  const request: Request = async (uri, init) => {
    const url = new URL(uri)
    calls.push({ url, init })
    if (url.pathname === '/v2/graphql') {
      const { query } = JSON.parse(String(init.body))
      return query.includes('modFiles(') ? json({ data: { mod: state.mod, modFiles: state.files } }) : json({ data: { mods: { nodes: [state.mod] } } })
    }
    if (url.pathname === '/v1/users/validate.json') return json({ user_id: Number(state.user), is_premium: state.premium, email: 'private-email', key })
    if (url.pathname === '/v1/games/projectzomboid/mods/77/files/100/download_link.json') return state.link()
    return state.binary()
  }
  const load = (asset: Asset, offset = 0) => openNexusAsset(request, asset, signal(), offset, key)
  return { calls, state, request, load }
}

test.beforeEach(clearNexusAuthorizations)
test.afterEach(clearNexusAuthorizations)

test('公开检索和清单无需账号，查询绑定正确游戏，离线仍可打开官方入口', async () => {
  const { request, calls } = upstream()
  assert.equal(await nexusAccess(request), 'unconfigured')
  assert.equal(calls.length, 0)
  const [found] = await findNexusDownloads('fixture', request, key)
  assert.equal(found.item.query, '77')
  assert.equal(found.item.page, page)
  const query = JSON.parse(String(calls[0].init.body))
  assert.deepEqual(query.variables.filters.gameId, [{ value: '583', op: 'EQUALS' }])
  const [record] = await findNexusDownloads('https://nexusmods.com/games/projectzomboid/mods/77?tab=files&file_id=100&token=discard', request)
  assert.equal(record.item.canDownload, false)
  assert.equal(record.item.nexusDownload, 'connect')
  assert.equal(record.item.page, page + '&file_id=100')
  assert.equal(record.item.version, file.version)
  assert.equal(record.item.bytes, zip.length)
  assert(calls.every(c => c.url.href === 'https://api.nexusmods.com/v2/graphql' && c.init.method === 'POST' &&
    !new Headers(c.init.headers).has('apikey') && c.init.credentials === 'omit' && c.init.redirect === 'manual'))
  const [offline] = await findNexusDownloads('77', async () => { throw new Error(mirror) })
  assert.equal(offline.item.page, page)
  assert(!offline.asset)
  assert.doesNotMatch(JSON.stringify(offline), secret)
})

test('无效来源、错误游戏和过期 NXM 不产生网络请求', async () => {
  const { request, calls } = upstream()
  for (const query of [page.replace('projectzomboid', 'othergame'), page.replace('https:', 'http:'), page.replace('www.', 'test@www.'),
    page.replace('.com/', '.com.invalid/'), nxm.replace('projectzomboid', 'othergame'), nxm.replace(String(expires), '1'), nxm + '&key=abc',
    'https://www.nexusmods.com/projectzomboid/mods/5?file_id=no', '9007199254740993', 'fake://example']) {
    await assert.rejects(findNexusDownloads(query, request, key))
  }
  await assert.rejects(findNexusDownloads(nxm, request))
  assert.equal(calls.length, 0)
})

test('错项目、重复文件、下架、非 ZIP 或不允许管理器的文件均不能开始下载', async () => {
  const { request, state } = upstream()
  const blocked = async () => {
    const rows = await findNexusDownloads('77', request, key)
    assert(rows.length && rows.every(r => !r.item.canDownload && !r.asset))
  }
  state.mod = { ...mod, status: 'hidden' }
  await blocked()
  state.mod = { ...mod, gameId: 123 }
  await blocked()
  state.mod = mod
  state.files = [file, file]
  await blocked()
  for (const change of [{ game: { ...game, id: 999 } }, { modId: 89 }, { category: 'ARCHIVED' },
    { manager: 0 }, { sizeInBytes: 0 }, { sizeInBytes: maxPackageBytes + 1 }, { sizeInBytes: null },
    { detectedFileExtension: 'rar' }, { detectedFileExtension: null }, { scannedV2: 'QUARANTINED' }]) {
    state.files = [{ ...file, ...change }]
    await blocked()
  }
  state.files = [{ ...file, detectedFileExtension: null, uri: 'Legacy.zip' }]
  assert((await findNexusDownloads('77', request, key))[0].asset)
})

test('普通账号须有匹配用户、项目与文件的官网签名，断开后失效', async () => {
  const { request, calls, state, load } = upstream(false)
  assert.equal(await nexusAccess(request, key), 'standard')
  const [ordinary] = await findNexusDownloads('77', request, key)
  assert(!ordinary.asset && ordinary.item.page.endsWith('&file_id=100&nmm=1'))
  assert.equal(ordinary.item.nexusDownload, 'confirm')
  await assert.rejects(findNexusDownloads(nxm.replace(user, '51'), request, key), /账号/)
  await assert.rejects(findNexusDownloads(nxm.replace('files/100', 'files/101'), request, key))
  const [granted] = await findNexusDownloads(nxm, request, key)
  assert(granted.asset && granted.item.canDownload)
  assert.equal(granted.item.nexusDownload, 'granted')
  assert.equal(granted.item.nexusExpiresAt, expires)
  assert.doesNotMatch(JSON.stringify(granted), secret)
  state.files.push({ ...file, fileId: 101 })
  const both = await findNexusDownloads('77', request, key)
  assert(!both[1].asset)
  const response = await load(granted.asset)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), zip)
  const signed = calls.find(c => c.url.pathname.endsWith('download_link.json'))!
  assert.equal(signed.url.searchParams.get('key'), 'private-nxm+/=')
  assert.equal(signed.url.searchParams.get('expires'), String(expires))
  assert.equal(signed.url.searchParams.size, 2)
  assert(!response.url && !response.headers.get('x-mirror-url'))
  state.files = [{ ...file, version: '2.2' }]
  assert(!(await findNexusDownloads('77', request, key))[0].asset)
  state.files = [file]
  state.user = '51'
  assert(!(await findNexusDownloads('77', request, key))[0].asset)
  await assert.rejects(load(granted.asset), /授权/)
  state.user = user
  clearNexusAuthorizations()
  await assert.rejects(load(granted.asset), /授权/)
  assert.equal(calls.filter(c => c.url.pathname.endsWith('download_link.json')).length, 1)
})

test('Premium 逐次复核账号与文件，签名地址及 API key 不外发给镜像', async () => {
  const { request, calls, state, load } = upstream()
  assert.equal(await nexusAccess(request, key), 'premium')
  const [found] = await findNexusDownloads('77', request, key)
  assert(found.asset)
  assert.equal(found.item.nexusDownload, 'premium')
  assert.equal(found.item.nexusExpiresAt, undefined)
  await assert.rejects(load(found.asset, 1))
  await assert.rejects(load({ ...found.asset, repository: 'othergame' }))
  for (const change of [{ version: '2.2' }, { name: 'Replacement' }, { fileId: 102 }, { sizeInBytes: zip.length + 1 }]) {
    state.files = [{ ...file, ...change }]
    await assert.rejects(load(found.asset))
  }
  state.files = [file]
  state.premium = false
  await assert.rejects(load(found.asset))
  assert(!calls.some(c => c.url.pathname.endsWith('download_link.json')))
  state.premium = true
  let hops = 0
  state.binary = () => ++hops === 1 ? redirect('https://premium-files.nexus-cdn.com/data') : new Response(zip)
  await (await load(found.asset)).arrayBuffer()
  assert.equal(hops, 2)
  for (const { url, init } of calls) {
    const authenticated = url.origin === 'https://api.nexusmods.com' && url.pathname.startsWith('/v1/')
    assert.equal(new Headers(init.headers).get('apikey'), authenticated ? key : null)
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    if (authenticated) assert.equal(url.search, '')
  }
})

test('不跟随 API 重定向，拒绝非官方镜像、非预期格式、尺寸变化和敏感异常信息', async () => {
  const { request, calls, state, load } = upstream()
  const [found] = await findNexusDownloads('77', request, key)
  assert(found.asset)
  state.link = () => redirect('https://test.invalid/')
  await assert.rejects(load(found.asset))
  state.link = () => json([{ URI: 'https://test.invalid/' }])
  await assert.rejects(load(found.asset))
  state.link = () => json([{ URI: mirror }])
  for (const url of ['http://files.nexus-cdn.com/', 'https://files.nexus-cdn.com.invalid/', 'https://api.nexusmods.com/',
    'https://token@files.nexus-cdn.com/', 'https://files.nexus-cdn.com:8000/', 'https://127.0.0.1/']) {
    state.binary = () => redirect(url)
    await assert.rejects(load(found.asset))
    assert(!calls.some(c => c.url.href === url))
  }
  state.binary = () => new Response(zip, { headers: { 'content-length': '2' } })
  await assert.rejects(load(found.asset))
  state.binary = () => new Response('<html>fake zip</html>')
  await assert.rejects(load(found.asset))
  state.binary = () => { throw new Error(key + mirror) }
  await assert.rejects(load(found.asset), error => !secret.test(String(error)))
  await assert.rejects(nexusAccess(async () => new Response(key), key), error => !secret.test(String(error)))
})

test('仅在收到文件流之前自动切换官方备用镜像，去重并最多尝试三个地址', async () => {
  const { request, state, load, calls } = upstream()
  const [file] = await findNexusDownloads('77', request, key)
  const mirrors = [mirror, mirror, 'https://evil.invalid/', ...['b', 'c', 'd'].map(id => 'https://' + id + '.nexus-cdn.com/x.zip')]
  state.link = () => json(mirrors.map(URI => ({ URI })))
  let count = 0
  state.binary = () => {
    count++
    if (count === 1) throw new Error('private-nxm')
    if (count === 2) return new Response(null, { status: 503 })
    return new Response(zip)
  }
  assert.deepEqual(Buffer.from(await (await load(file.asset!)).arrayBuffer()), zip)
  assert.equal(count, 3)
  const cdn = calls.filter(c => c.url.hostname !== 'api.nexusmods.com')
  assert.deepEqual(cdn.map(c => c.url.hostname), ['files.nexus-cdn.com', 'b.nexus-cdn.com', 'c.nexus-cdn.com'])
  assert.ok(cdn.every(c => !new Headers(c.init.headers).has('apikey')))
  count = 0
  state.binary = () => { count++; return new Response(null, { status: 502 }) }
  await assert.rejects(load(file.asset!), /镜像暂时不可用/)
  assert.equal(count, 3)
})

test('镜像拒绝授权、限流、越界跳转、响应无效和主动取消均停止尝试', async () => {
  const { request, state } = upstream()
  const [file] = await findNexusDownloads('77', request, key)
  state.link = () => json([{ URI: mirror }, { URI: 'https://b.nexus-cdn.com/other' }])
  const controller = new AbortController()
  for (const response of [
    () => new Response(null, { status: 403 }), () => new Response(null, { status: 429 }),
    () => redirect('https://example.invalid/'), () => new Response(zip, { headers: { 'content-length': '1' } }),
    () => { controller.abort(); throw new Error('unexpected') }
  ]) {
    let count = 0
    state.binary = () => { count++; return response() }
    await assert.rejects(openNexusAsset(request, file.asset!, controller.signal, 0, key))
    assert.equal(count, 1)
  }
})

test('普通账号逐文件确认、授权过期与被拒、重新授权复用任务、下载后校验并读取 ZIP', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-nexus-guided-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert(path.basename(root).startsWith('pz-nexus-guided-'))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const archive = new ZipFile()
  const info = 'id=Fixture\nname=Fixture\n'
  archive.addBuffer(Buffer.from(info), 'Fixture/mod.info')
  archive.end()
  const bytes = await buffer(archive.outputStream)
  const { request, calls, state } = upstream(false)
  const release = { ...file, sizeInBytes: String(bytes.length) }
  state.files = [release]
  state.binary = () => new Response(new Uint8Array(bytes))
  let clipboard = '', reads = 0
  const opened: string[] = []
  const { api, packageFor } = createModDownloads({
    root, request, readNxm: () => { reads++; return clipboard },
    steam: async () => ({ steamPath: null, workshopPath: null }),
    pickZip: async () => null, openExternal: async url => { opened.push(url) }
  })
  assert.equal(await api.connectNexus(key), 'standard')
  const [entry] = await api.search('Nexus', '77')
  await api.open(entry.id)
  assert.deepEqual(opened, [page + '&file_id=100&nmm=1'])
  await assert.rejects(api.nexusLink('unknown'))
  assert.equal(reads, 0)
  const before = calls.length
  for (const [input, reason] of [
    [page, /普通网页/], [nxm.replace('files/100', 'files/101'), /文件号/],
    [nxm.replace('mods/77', 'mods/78'), /项目号/], [nxm.replace(String(expires), '1'), /过期/]
  ] as const) {
    clipboard = input
    await assert.rejects(api.nexusLink(entry.id), reason)
  }
  assert.equal(reads, 4)
  assert.equal(calls.length, before)
  clipboard = nxm.replace(user, '51')
  await assert.rejects(api.nexusLink(entry.id), /账号/)
  clipboard = nxm
  state.files = [{ ...release, version: '2.2' }]
  await assert.rejects(api.nexusLink(entry.id), /变化/)
  assert.equal((await api.search('Nexus', '77'))[0].canDownload, false)
  state.files = [{ ...release, manager: 0 }]
  await assert.rejects(api.nexusLink(entry.id), /无法使用/)
  state.files = [release]
  const [authorized] = await api.nexusLink(entry.id)
  assert.equal(authorized.nexusExpiresAt, expires)
  const now = t.mock.method(Date, 'now', () => (expires + 1) * 1000)
  try { await assert.rejects(api.start(authorized.id), /没有有效/) }
  finally { now.mock.restore() }
  assert.deepEqual(await api.list(), [])

  const [second] = await api.nexusLink(entry.id)
  state.link = () => new Response(mirror, { status: 403 })
  const task = await api.start(second.id)
  for (let i = 0; i < 200 && (await api.list())[0].status !== 'failed'; i++) await delay(10)
  const [failed] = await api.list()
  assert.equal(failed.status, 'failed')
  assert.match(failed.error!, /授权/)
  await assert.rejects(api.control(task.id, 'retry'), /没有有效/)
  assert.equal((await api.search('Nexus', '77'))[0].nexusDownload, 'confirm')
  state.link = () => json([{ URI: mirror }])
  clipboard = nxm.replace('private-nxm', 'private-nxm-new')
  const [fresh] = await api.nexusLink(entry.id)
  assert.equal((await api.start(fresh.id)).id, task.id)
  for (let i = 0; i < 200 && (await api.list())[0].status !== 'completed'; i++) await delay(10)
  const cached = await packageFor(task.id)
  assert.equal((await api.list()).length, 1)
  assert.doesNotMatch(JSON.stringify([fresh, failed, cached.task]), secret)
  await withPackage(root, cached.path, cached.task.sha256!, async directory => {
    assert.equal(await fs.readFile(path.join(directory, 'mod-0', 'mod.info'), 'utf8'), info)
  })
})

test('下载管理器仅保存公开任务身份，重启前后都不保留签名或账号资料', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-nexus-fixture-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert(path.basename(root).startsWith('pz-nexus-fixture-'))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const { request } = upstream(false)
  const options = { root, request, readNxm: () => nxm, steam: async () => ({ steamPath: null, workshopPath: null }),
    pickZip: async () => null, openExternal: async () => assert.fail('unexpected external action') }
  const { api } = createModDownloads(options)
  assert.equal(await api.connectNexus(key), 'standard')
  await assert.rejects(api.search('Nexus', nxm))
  const [entry] = await api.nexusLink()
  const task = await api.start(entry.id)
  for (let i = 0; i < 200 && (await api.list())[0].status !== 'completed'; i++) await delay(10)
  assert.equal((await api.list())[0].status, 'completed')
  await api.disconnectNexus()
  await assert.rejects(api.start(entry.id))
  const reboot = createModDownloads(options)
  assert.equal(await reboot.api.nexusStatus(), 'unconfigured')
  const [saved] = await reboot.api.list()
  assert.equal(saved.id, task.id)
  assert.equal(saved.source, 'Nexus')
  assert.equal(saved.status, 'completed')
  assert.doesNotMatch(JSON.stringify([saved, task, entry]), secret)
  const directory = path.join(root, 'mod-downloads', task.id)
  for (const name of await fs.readdir(directory)) assert.doesNotMatch(await fs.readFile(path.join(directory, name), 'utf8'), secret)
})
