import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import type { DownloadApi, DownloadStatus } from '../shared/mod-download'
import { createModDownloads } from './mod-download-service'
import { maxPackageBytes, type Request } from './mod-download-sources'
import { workshopState } from './mod-download-workshop'

const zip = Buffer.from('PK\x03\x04synthetic download fixture, not an installable archive')
const digest = createHash('sha256').update(zip).digest('hex')
const slug = 'dev/demo'
const item = { id: 11, name: 'Demo.zip', size: zip.length, state: 'uploaded', digest: 'sha256:' + digest }
const repo = { id: 13, full_name: slug, private: false }
const json = (object: unknown) => new Response(JSON.stringify(object))
const none: Request = async () => { throw new Error('Fixture has no network') }

function upstream(binary: Request, candidate: unknown = item): Request {
  return async (url, init) => {
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'manual')
    const path = new URL(url).pathname
    if (path === '/search/repositories') return json({ items: [repo, { ...repo, private: true }] })
    if (path === '/repos/dev/demo') return json(repo)
    if (path === '/repos/dev/demo/releases/latest' || path === '/repos/dev/demo/releases/tags/v1') {
      return json({ draft: false, tag_name: 'v1', assets: [candidate, { ...item, name: 'Unsafe.exe' }] })
    }
    return binary(url, init)
  }
}

async function fixture(t: TestContext, request: Request = none) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-download-'))
  t.after(async () => {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()))
    assert.ok(path.basename(tmp).startsWith('pz-mod-download-'))
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = path.join(tmp, 'profile')
  const source = path.join(tmp, 'Local.zip')
  const opened: string[] = []
  const options = {
    root, request,
    openExternal: async (url: string) => { opened.push(url) },
    steam: async () => ({ steamPath: null, workshopPath: null }),
    pickZip: async () => source
  }
  const manager = createModDownloads(options)
  const folder = (id: string) => path.join(root, 'mod-downloads', id)
  const start = async () => {
    const [entry] = await manager.api.search('GitHub', slug)
    return manager.api.start(entry.id)
  }
  return { ...manager, tmp, source, opened, options, start, folder }
}

async function waitFor(api: DownloadApi, id: string, status: DownloadStatus, received?: number) {
  let last
  for (let i = 0; i < 300; i++) {
    last = (await api.list()).find(row => row.id === id)
    if (last?.status === status && (received === undefined || last.received === received)) return last
    await delay(10)
  }
  throw new Error('Expected ' + status + ', observed ' + JSON.stringify(last))
}

const partial: Request = async (_, { signal }) => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(zip.subarray(0, 7))
    signal!.addEventListener('abort', () => controller.error(signal!.reason), { once: true })
  }
}))

test('本地 ZIP 导入仅复制到任务目录，重启后再次核验内容，拦截被换包的任务', async (t) => {
  const { api, options, source, folder, tmp } = await fixture(t)
  await fs.writeFile(source, zip)
  const task = await api.importZip()
  assert.equal(task?.status, 'completed')
  assert.equal(task.sha256, digest.toUpperCase())
  const manager = createModDownloads(options)
  const completed = await manager.packageFor(task.id)
  assert.equal(completed.path, path.join(folder(task.id), 'package.zip'))
  assert.deepEqual(await fs.readFile(source), zip)
  const stored = await fs.readFile(path.join(folder(task.id), 'task.json'), 'utf8')
  assert.ok(!stored.includes(path.basename(tmp)))
  await fs.writeFile(completed.path, Buffer.concat([zip.subarray(0, -1), Buffer.from('!')]))
  await assert.rejects(manager.packageFor(task.id), /SHA-256/)
  await assert.rejects(manager.packageFor('../../outside'), /找不到/)
  await assert.rejects(api.control(task.id, 'cancel'), /本地包/)
  assert.equal(await createModDownloads({ ...options, pickZip: async () => null }).api.importZip(), null)
})

test('拒绝非 ZIP 内容、空文件、超限文件和指向外部位置的下载根目录', async (t) => {
  const { api, source, options, tmp } = await fixture(t)
  await fs.writeFile(source, 'not a package')
  await assert.rejects(api.importZip(), /ZIP/)
  await fs.truncate(source, 0)
  await assert.rejects(api.importZip(), /512 MiB/)
  const remote = await fixture(t, upstream(none, { ...item, size: maxPackageBytes + 1 }))
  const [invalid] = await remote.api.search('GitHub', slug)
  assert.equal(invalid.canDownload, false)
  await assert.rejects(remote.api.start(invalid.id), /官方页面/)
  const redirected = path.join(tmp, 'redirected')
  await fs.symlink(options.root, redirected, 'junction')
  await assert.rejects(createModDownloads({ ...options, root: redirected }).api.list(), /链接|联接/)
  await fs.unlink(redirected)
})

test('公开仓库检索、指定 Release 和下载链接只列出对应的 ZIP，可打开官方页面', async (t) => {
  const { api, opened } = await fixture(t, upstream(none))
  const search = await api.search('GitHub', 'Demo')
  assert.equal(search.length, 1)
  assert.equal(search[0].query, slug)
  assert.equal(search[0].canDownload, false)
  for (const query of [slug, 'https://github.com/dev/demo/releases/latest', 'https://github.com/dev/demo/releases/tag/v1',
    'https://github.com/dev/demo/releases/download/v1/Demo.zip', 'https://github.com/dev/demo/releases/latest/download/Demo.zip']) {
    const choices = await api.search('GitHub', query)
    assert.equal(choices.length, 1)
    assert.equal(choices[0].title, 'Demo.zip')
    assert.equal(choices[0].canDownload, true)
    assert.equal(choices[0].version, 'v1')
    await api.open(choices[0].id)
    assert.equal(opened.at(-1), 'https://github.com/dev/demo/releases/tag/v1')
  }
  assert.equal((await api.search('GitHub', 'https://github.com/dev/demo/releases/download/v1/unknown.zip'))[0].canDownload, false)
})

test('GitHub 附件使用不可变 ID、手动 HTTPS 重定向，临时签名不写入历史', async (t) => {
  const url = 'https://release-assets.githubusercontent.com/data?sig=temporary-secret'
  const seen: string[] = []
  const { start, api, folder, packageFor } = await fixture(t, upstream(async (request, init) => {
    seen.push(request)
    assert.equal(new Headers(init.headers).get('Accept'), 'application/octet-stream')
    return request === url ? new Response(zip) : new Response(null, { status: 302, headers: { location: url } })
  }))
  const task = await start()
  const finished = await waitFor(api, task.id, 'completed')
  assert.equal(finished.repositoryId, String(repo.id))
  assert.equal(finished.assetId, String(item.id))
  assert.deepEqual(seen, ['https://api.github.com/repos/dev/demo/releases/assets/11', url])
  assert.equal((await packageFor(task.id)).task.sha256, digest.toUpperCase())
  const text = await fs.readFile(path.join(folder(task.id), 'task.json'), 'utf8')
  assert.ok(!text.includes('temporary-secret'))
})

test('暂停和重启后由用户续传，检查范围和摘要，不自动发起网络请求', async (t) => {
  const { start, api, options } = await fixture(t, upstream(partial))
  const task = await start()
  await waitFor(api, task.id, 'downloading', 7)
  assert.equal((await api.control(task.id, 'pause')).status, 'paused')
  let requests = 0
  const restarted = createModDownloads({ ...options, request: upstream(async (_, init) => {
    requests++
    assert.equal(new Headers(init.headers).get('range'), 'bytes=7-')
    return new Response(zip.subarray(7), { status: 206, headers: { 'content-range': 'bytes 7-' + (zip.length - 1) + '/' + zip.length } })
  }) })
  assert.equal((await restarted.api.list())[0].received, 7)
  assert.equal(requests, 0)
  await restarted.api.control(task.id, 'resume')
  const done = await waitFor(restarted.api, task.id, 'completed')
  assert.equal(requests, 1)
  assert.equal(done.sha256, digest.toUpperCase())
})

test('不支持 Range 时从头下载，不拼接两个完整响应', async (t) => {
  let count = 0
  const { start, api } = await fixture(t, upstream(async (url, init) => {
    if (++count === 1) return partial(url, init)
    return new Response(zip)
  }))
  const task = await start()
  await waitFor(api, task.id, 'downloading', 7)
  await api.control(task.id, 'pause')
  await api.control(task.id, 'resume')
  assert.equal((await waitFor(api, task.id, 'completed')).received, zip.length)
})

test('重复点击共用活动任务，取消只清理该任务暂存文件', async (t) => {
  const { start, api, folder, packageFor } = await fixture(t, upstream(partial))
  const task = await start()
  assert.equal((await start()).id, task.id)
  await waitFor(api, task.id, 'downloading', 7)
  assert.equal((await api.control(task.id, 'cancel')).status, 'cancelled')
  assert.deepEqual(await fs.readdir(folder(task.id)), ['task.json'])
  await assert.rejects(api.control(task.id, 'resume'), /任务状态/)
  await assert.rejects(packageFor(task.id), /先完成/)
})

test('同一发行附件重启后复用已复核的 ZIP，同名同大小内容篡改时保留旧文件并重新下载', async t => {
  let transfers = 0
  const { start, api, options, folder } = await fixture(t, upstream(async () => {
    transfers++
    return new Response(zip)
  }))
  const first = await waitFor(api, (await start()).id, 'completed')
  const reopened = createModDownloads(options).api
  const [entry] = await reopened.search('GitHub', slug)
  assert.deepEqual(await reopened.start(entry.id), first)
  assert.equal(transfers, 1)
  const old = path.join(folder(first.id), 'package.zip')
  const tampered = Buffer.concat([zip.subarray(0, -1), Buffer.from('!')])
  await fs.writeFile(old, tampered)
  const repeat = await reopened.start(entry.id)
  assert.notEqual(repeat.id, first.id)
  await waitFor(reopened, repeat.id, 'completed')
  assert.equal(transfers, 2)
  assert.deepEqual(await fs.readFile(old), tampered)
  assert.match((await waitFor(reopened, first.id, 'failed')).error!, /复检失败/)
  await assert.rejects(reopened.control(first.id, 'retry'), /已就绪/)
  assert.equal(transfers, 2)
})

test('没有上游摘要时不复用已完成的任务，活动任务的元数据发生变化时提示复核', async t => {
  let transfers = 0
  const { start, api } = await fixture(t, upstream(async () => {
    transfers++
    return new Response(zip)
  }, { ...item, digest: null }))
  const first = await waitFor(api, (await start()).id, 'completed')
  const second = await waitFor(api, (await start()).id, 'completed')
  assert.notEqual(first.id, second.id)
  assert.equal(transfers, 2)
  const changing = { ...item }
  const active = await fixture(t, upstream(partial, changing))
  const task = await active.start()
  await waitFor(active.api, task.id, 'downloading', 7)
  changing.size++
  await assert.rejects(active.start(), /附件.*变化/)
  assert.equal((await active.api.control(task.id, 'cancel')).status, 'cancelled')
})

test('重新选择同一失败发行附件只重新排队一次，保留可验证的下载片段', async t => {
  let transfers = 0
  const { start, api } = await fixture(t, upstream(async (_, init) => {
    if (++transfers === 1) return new Response(zip.subarray(0, 7))
    assert.equal(new Headers(init.headers).get('Range'), 'bytes=7-')
    return new Response(zip.subarray(7), { status: 206,
      headers: { 'content-range': 'bytes 7-' + (zip.length - 1) + '/' + zip.length } })
  }))
  const first = await waitFor(api, (await start()).id, 'failed', 7)
  const [a, b] = await Promise.all([start(), start()])
  assert.equal(a.id, first.id)
  assert.equal(a.id, b.id)
  assert.equal((await waitFor(api, a.id, 'completed')).sha256, digest.toUpperCase())
  assert.equal((await api.list()).length, 1)
  assert.equal(transfers, 2)
})

test('重启发现下载文件长度改变，重试在独立目录恢复，不覆盖旧文件', async t => {
  const { start, api, folder, options } = await fixture(t, upstream(async () => new Response(zip)))
  const task = await waitFor(api, (await start()).id, 'completed')
  const file = path.join(folder(task.id), 'package.zip')
  await fs.writeFile(file, 'preserve')
  const reboot = createModDownloads(options).api
  const next = await reboot.control(task.id, 'retry')
  assert.notEqual(task.id, next.id)
  assert.equal((await waitFor(reboot, next.id, 'completed')).sha256, digest.toUpperCase())
  assert.equal(await fs.readFile(file, 'utf8'), 'preserve')
})

test('已暂停的替代任务阻止从旧失败记录重复下载，未授权的 Nexus 任务保持原状', async t => {
  const { start, api, folder, options } = await fixture(t, upstream(async () => new Response(zip)))
  const task = await waitFor(api, (await start()).id, 'completed')
  await fs.writeFile(path.join(folder(task.id), 'package.zip'), 'preserve')
  const reboot = createModDownloads({ ...options, request: upstream(partial) }).api
  const next = await reboot.control(task.id, 'retry')
  await waitFor(reboot, next.id, 'downloading', 7)
  await reboot.control(next.id, 'pause')
  await assert.rejects(reboot.control(task.id, 'retry'), /已暂停/)
  assert.equal((await reboot.list()).length, 2)
  const meta = path.join(folder(next.id), 'task.json')
  const saved = JSON.parse(await fs.readFile(meta, 'utf8'))
  await fs.writeFile(meta, JSON.stringify({ task: { ...saved.task, source: 'Nexus', repository: 'projectzomboid' }, expected: null }))
  const disconnected = createModDownloads({ ...options, request: none }).api
  await assert.rejects(disconnected.control(next.id, 'resume'), /先连接 Nexus/)
  assert.equal((await waitFor(disconnected, next.id, 'paused')).received, 7)
})

test('无上游摘要时放弃旧片段，禁止跨响应拼接', async (t) => {
  let count = 0
  const { start, api } = await fixture(t, upstream(async (url, init) => {
    if (++count === 1) return partial(url, init)
    assert.equal(new Headers(init.headers).get('range'), null)
    return new Response(zip)
  }, { ...item, digest: null }))
  const task = await start()
  await waitFor(api, task.id, 'downloading', 7)
  await api.control(task.id, 'pause')
  await api.control(task.id, 'resume')
  assert.equal((await waitFor(api, task.id, 'completed')).sha256, digest.toUpperCase())
  assert.equal(count, 2)
})

test('下载队列串行运行，取消当前任务后下一项继续并完成校验', async (t) => {
  const get = upstream(async (url, init) => url.endsWith('/11') ? partial(url, init) : new Response(zip))
  const { api } = await fixture(t, async (url, init) => {
    if (url.endsWith('/releases/latest')) return json({
      draft: false, tag_name: 'v1', assets: [item, { ...item, id: 12, name: 'Two.zip' }]
    })
    return get(url, init)
  })
  const [first, second] = await api.search('GitHub', slug)
  const running = await api.start(first.id)
  await waitFor(api, running.id, 'downloading', 7)
  const queued = await api.start(second.id)
  assert.equal(queued.status, 'queued')
  assert.equal((await api.control(running.id, 'cancel')).status, 'cancelled')
  assert.equal((await waitFor(api, queued.id, 'completed')).sha256, digest.toUpperCase())
})

test('本机隔离 HTTP 服务验证真实 fetch 的手动重定向、暂停和 206 续传', async (t) => {
  const ranges: (string | undefined)[] = []
  const server = createServer((req, res) => {
    if (req.url !== '/data') {
      res.writeHead(302, { location: 'https://release-assets.githubusercontent.com/data' }).end()
      return
    }
    ranges.push(req.headers.range)
    if (!req.headers.range) {
      res.writeHead(200, { 'content-length': zip.length })
      res.write(zip.subarray(0, 7))
    } else {
      res.writeHead(206, { 'content-range': 'bytes 7-' + (zip.length - 1) + '/' + zip.length }).end(zip.subarray(7))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { start, api, folder } = await fixture(t, upstream(async (url, init) =>
    fetch('http://127.0.0.1:' + address.port + new URL(url).pathname, init)))
  const task = await start()
  await waitFor(api, task.id, 'downloading', 7)
  await api.control(task.id, 'pause')
  await api.control(task.id, 'resume')
  const complete = await waitFor(api, task.id, 'completed')
  assert.equal(complete.sha256, digest.toUpperCase())
  const metadata = await fs.readFile(path.join(folder(task.id), 'task.json'), 'utf8')
  assert.deepEqual(JSON.parse(metadata).task, complete)
  assert.deepEqual(ranges, [undefined, 'bytes=7-'])
})

test('仓库身份漂移不下载，恶意重定向、范围异常、哈希不符均拦截并可重试', async (t) => {
  let mode = 0
  const get = upstream(async (url, init) => {
    if (mode === 1) return new Response(null, { status: 302, headers: { location: 'https://unsafe.invalid/secret-key' } })
    if (mode === 2) return new Response(Buffer.alloc(zip.length, 0))
    if (mode === 3) return new Response(Buffer.concat([zip.subarray(0, -1), Buffer.from('!')]))
    if (mode === 4) return new Response(zip, { status: 206, headers: { 'content-range': 'bytes 10-20/21' } })
    if (mode === 5) return new Response(Buffer.concat([zip, zip]))
    if (mode === 6) return new Response(zip)
    throw new Error('unexpected download')
  })
  let calls = 0
  const { start, api } = await fixture(t, async (url, init) => {
    if (url.endsWith(slug) && ++calls === 2) return json({ ...repo, id: 999 })
    return get(url, init)
  })
  const task = await start()
  assert.match((await waitFor(api, task.id, 'failed')).error!, /身份/)
  for (const pattern of [/重定向/, /ZIP/, /SHA-256/, /断点范围/, /上限/]) {
    mode++
    await api.control(task.id, 'retry')
    const failed = await waitFor(api, task.id, 'failed')
    assert.match(failed.error!, pattern)
    assert.ok(!failed.error!.includes('secret-key'))
  }
  mode++
  await api.control(task.id, 'retry')
  assert.equal((await waitFor(api, task.id, 'completed')).sha256, digest.toUpperCase())
})

test('只允许对应平台页面，工坊交给客户端，未授权 Nexus 只打开公开页面，不订阅或写入任务', async (t) => {
  const { api, opened } = await fixture(t)
  for (const value of ['http://github.com/dev/demo', 'https://fake.invalid/x/y', 'https://h:pass@github.com/dev/demo',
    'https://github.com:771/dev/demo', 'https://github.com/dev/demo?token=test']) {
    await assert.rejects(api.search('GitHub', value))
  }
  await assert.rejects(api.search('Nexus', 'https://www.nexusmods.com/anothergame/mods/5'))
  await assert.rejects(api.search('Steam', 'steam://run/108600'))
  await assert.rejects(api.search('Steam', 'https://steamcommunity.com/sharedfiles/filedetails/?id=not-a-number'))
  await assert.rejects(api.open('https://example.invalid'))
  const [project] = await api.search('Steam', 'https://steamcommunity.com/sharedfiles/filedetails/?id=123&token=discard')
  assert.equal(project.workshopState, 'unknown')
  await api.open(project.id)
  const [nexus] = await api.search('Nexus', 'https://www.nexusmods.com/projectzomboid/mods/77')
  await api.open(nexus.id)
  assert.deepEqual(opened, ['steam://openurl/https://steamcommunity.com/sharedfiles/filedetails/?id=123',
    'https://www.nexusmods.com/projectzomboid/mods/77?tab=files'])
  assert.deepEqual(await api.list(), [])
})

test('工坊多库 ACF、仅详情、已安装、更新、损坏和缺失目录的只读判别', async (t) => {
  const { tmp } = await fixture(t)
  const steamPath = path.join(tmp, 'mock-client')
  const second = path.join(tmp, 'secondary')
  const workshop = path.join(steamPath, 'steamapps', 'workshop')
  const workshopPath = path.join(workshop, 'content', '108600')
  const other = path.join(second, 'steamapps', 'workshop')
  await fs.mkdir(workshop, { recursive: true })
  await fs.mkdir(other, { recursive: true })
  await fs.writeFile(path.join(steamPath, 'steamapps', 'libraryfolders.vdf'), '"libraryfolders" { "1" { "path" ' + JSON.stringify(second) + ' } }')
  const header = '"AppWorkshop" { "appid" "108600" "WorkshopItemsInstalled" { '
  const empty = header + '} "WorkshopItemDetails" { } }'
  await fs.writeFile(path.join(workshop, 'appworkshop_108600.acf'), empty)
  const manifest = path.join(other, 'appworkshop_108600.acf')
  const state = () => workshopState({ steamPath, workshopPath }, '456')
  const record = '"456" { "manifest" "4321" }'
  const complete = header + record + ' } "WorkshopItemDetails" { ' + record + ' }}'
  assert.equal(await state(), 'not-found')
  await fs.writeFile(manifest, header + ' } "WorkshopItemDetails" { ' + record + ' }}')
  assert.equal(await state(), 'details-only')
  await fs.writeFile(manifest, complete)
  assert.equal(await state(), 'unknown')
  await fs.mkdir(path.join(other, 'content', '108600', '456', 'mods', 'Demo'), { recursive: true })
  assert.equal(await state(), 'unknown')
  await fs.writeFile(path.join(other, 'content', '108600', '456', 'mods', 'Demo', 'mod.info'), 'id=Demo')
  assert.equal(await state(), 'installed')
  assert.equal(await fs.readFile(manifest, 'utf8'), complete)
  await fs.writeFile(manifest, complete.replace('4321', '4320'))
  assert.equal(await state(), 'needs-update')
  await fs.writeFile(manifest, header)
  assert.equal(await state(), 'unknown')
})
