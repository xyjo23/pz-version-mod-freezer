import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import type { IncrementalTarget } from '../shared/incremental'
import { sha } from './incremental-files'
import { applyIncremental, previewIncremental, rollbackIncremental } from './incremental-service'
import type { Request } from './mod-download-sources'
import { installedWorkshop, steamEntries } from './mod-download-steam'
import { clientSignal } from './mod-download-steam-client'
import { createModDownloads } from './mod-download-service'
import { workshopActivities } from './mod-download-workshop-activity'
import { resolveWorkshopSource, workshopState } from './mod-download-workshop'

const offline: Request = async () => { throw new Error('fixture offline') }
const empty = async () => ({ steamPath: null, workshopPath: null })
const sample = {
  result: 1, publishedfileid: '123', consumer_app_id: 108600, title: 'Demo', visibility: 0,
  creator: 'private-account', description: 'untrusted description', file_url: 'https://example.invalid/'
}
const response = (row: unknown) => Response.json({ response: { result: 1, publishedfiledetails: [row] } })
const acf = (installed: string, details: string) =>
  '"AppWorkshop" { "appid" "108600" "WorkshopItemsInstalled" { ' + installed + ' } "WorkshopItemDetails" { ' + details + ' } }'
const record = (id: string, manifest = '17', extra = '') =>
  '"' + id + '" { "manifest" "' + manifest + '" ' + extra + ' } '

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-steam-'))
  t.after(async () => {
    assert.ok(path.basename(root).startsWith('vault-steam-'))
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const steamPath = path.join(root, 'primary')
  const secondary = path.join(root, 'another')
  const areas = [steamPath, secondary].map(folder => path.join(folder, 'steamapps', 'workshop'))
  const manifest = (index: number) => path.join(areas[index], 'appworkshop_108600.acf')
  const mods = (index: number, id: string) => path.join(areas[index], 'content', '108600', id, 'mods')
  const metadata = async (index: number, id: string, variant: string, data: string) => {
    const folder = path.join(mods(index, id), variant)
    await fs.mkdir(folder, { recursive: true })
    await fs.writeFile(path.join(folder, 'mod.info'), data)
  }
  await Promise.all(areas.map(area => fs.mkdir(area, { recursive: true })))
  const vdf = '"LibraryFolders" { "0" { "path" ' + JSON.stringify(steamPath) + ' } "1" { "path" ' + JSON.stringify(secondary) + ' } }'
  await fs.writeFile(path.join(steamPath, 'steamapps', 'libraryfolders.vdf'), vdf)
  const locate = async () => ({ steamPath, workshopPath: path.join(areas[0], 'content', '108600') })
  return { root, manifest, mods, metadata, locate }
}

test('扫描工坊只读本机，显式批量联网核对仅允许已有句柄，不接受任意项目号', async t => {
  const { root, manifest, metadata, locate } = await fixture(t)
  await fs.writeFile(manifest(0), acf(record('123', '17', '"timeupdated" "1710000000"'), record('123')))
  await metadata(0, '123', 'A/42', 'id=New')
  let calls = 0
  const { api } = createModDownloads({
    root, steam: locate, pickZip: async () => null, openExternal: async () => assert.fail('不能打开 Steam'),
    request: async () => { calls++; return response({ ...sample, hcontent_file: '19' }) }
  })
  const [entry] = await api.workshop(true)
  assert.equal(entry.workshopInstalledTime, 1710000000)
  await assert.rejects(api.workshopUpdates(['123']), /失效/)
  assert.equal(calls, 0)
  const [result] = await api.workshopUpdates([entry.id])
  assert.equal(result.status, 'changed')
  assert.equal(calls, 1)
})

test('跟踪只读本机，订阅、到齐、退订和清理可分别发生，拒绝非项目和外部伪造的句柄', async t => {
  const { root, manifest, metadata, locate } = await fixture(t)
  const { steamPath } = await locate()
  const log = path.join(steamPath, 'logs', 'workshop_log.txt')
  await fs.mkdir(path.dirname(log))
  let requests = 0
  const opened: string[] = []
  const { api } = createModDownloads({
    root, steam: locate, pickZip: async () => null, openExternal: async url => { opened.push(url) },
    request: async () => { requests++; return response(sample) }
  })
  await fs.writeFile(manifest(0), acf('', ''))
  const [entry] = await api.search('Steam', '123')
  const [browse] = await api.search('Steam', '关键词')
  await assert.rejects(api.workshopRefresh(browse.id), /跟踪/)
  await assert.rejects(api.workshopRefresh('123'), /失效/)
  assert.equal(entry.workshopState, 'not-found')
  await api.open(entry.id)
  assert.deepEqual(opened, ['steam://openurl/https://steamcommunity.com/sharedfiles/filedetails/?id=123'])
  const refresh = () => api.workshopRefresh(entry.id)
  await fs.writeFile(log, '[2026-01-01 10:00:00] [AppID 108600] Subscribed to item 123 @ private details\r\n')
  await fs.writeFile(manifest(0), acf('', record('123')))
  const pending = await refresh()
  assert.equal(pending.workshopState, 'details-only')
  assert.equal(pending.workshopActivity?.kind, 'subscribe')
  await fs.writeFile(manifest(0), acf(record('123'), record('123')))
  await metadata(0, '123', 'A/42', 'id=New')
  const complete = await refresh()
  assert.equal(complete.id, entry.id)
  assert.equal(complete.title, 'Demo')
  assert.equal(complete.workshopVerified, true)
  assert.equal(complete.workshopState, 'installed')
  assert.deepEqual(complete.modIds, ['New'])
  await fs.appendFile(log, '[2026-01-01 10:02:00] [AppID 108600] Unsubscribed from item 123\n')
  const leftover = await refresh()
  assert.equal(leftover.workshopState, 'installed')
  assert.deepEqual(leftover.workshopActivity, { at: '2026-01-01 10:02:00', kind: 'unsubscribe' })
  assert.equal(leftover.workshopSubscription, 'unknown')
  assert.doesNotMatch(JSON.stringify(complete), /private|steamapps|workshop_log/)
  await fs.writeFile(manifest(0), acf('', ''))
  assert.equal((await refresh()).workshopState, 'not-found')
  assert.equal(requests, 1)
  assert.equal(opened.length, 1)
})

test('提供完整的已识别 Mod ID 供依赖匹配与订阅影响检查，不受界面摘要条数限制', async t => {
  const { root, manifest, metadata, locate } = await fixture(t)
  await fs.writeFile(manifest(0), acf(record('123'), record('123')))
  const ids = Array.from({ length: 15 }, (_, index) => 'Module' + index)
  for (const id of ids) await metadata(0, '123', id + '/42', 'id=' + id)
  const { api, lookupWorkshopModIds } = createModDownloads({
    root, steam: locate, request: offline, openExternal: async () => assert.fail('no launch'), pickZip: async () => null
  })
  const [entry] = await api.workshop()
  assert.deepEqual(new Set(entry.modIds), new Set(ids))
  assert.deepEqual(new Set(lookupWorkshopModIds(entry.id)), new Set(ids))
  assert.deepEqual(new Set((await api.workshopRefresh(entry.id)).modIds), new Set(ids))
})

test('工坊事件过滤错误游戏、无效日期、半行、截断行、异常项目号和链接，按完整日志的最后事件显示', async t => {
  const { root } = await fixture(t)
  const logs = path.join(root, 'logs')
  const file = path.join(logs, 'workshop_log.txt')
  await fs.mkdir(logs)
  const prefix = '[2026-01-01 10:00:00] [AppID 108600] '
  await fs.writeFile(file, [
    'x'.repeat(2 * 1024 * 1024) + prefix + 'Subscribed to item 999',
    prefix.replace('108600', '999') + 'Subscribed to item 12',
    prefix.replace('01-01', '02-30') + 'Subscribed to item 13',
    prefix + 'Subscribed to item 18446744073709551616',
    prefix + 'Detected workshop change : added subscribed item 123',
    prefix + 'Detected workshop change : removing unsubscribed item 124',
    prefix + 'Unsubscribed from item 123'
  ].join('\n'))
  const events = await workshopActivities(root)
  assert.deepEqual(Array.from(events.keys()), ['123', '124'])
  assert.equal(events.get('123')?.kind, 'subscribe')
  assert.equal(events.get('124')?.kind, 'unsubscribe')
  await fs.link(file, path.join(logs, 'link.txt'))
  assert.equal((await workshopActivities(root)).size, 0)
  await fs.unlink(file)
  assert.equal((await workshopActivities(root)).size, 0)
})

test('本机用户匹配限单库且登录信号一致，未登录、重复或账号切换均撤销标记', async t => {
  const { manifest, locate } = await fixture(t)
  const data = acf('', record('123', '17', '"subscribedby" "87654321"'))
  await fs.writeFile(manifest(1), data)
  const list = async (expected: string, client: 'assigned' | 'unassigned' = 'assigned') => {
    const [row] = await installedWorkshop(async () => ({ ...await locate(), client, matchesSubscriber: v => v === expected }), true)
    assert.doesNotMatch(JSON.stringify(row), /87654321/)
    assert.equal(row.item.workshopSubscription, 'unknown')
    return row.item.workshopSubscriberMatched
  }
  assert.equal(await list('87654321'), true)
  assert.equal(await list('87654321', 'unassigned'), undefined)
  assert.equal(await list('123'), undefined)
  await fs.writeFile(manifest(0), data)
  assert.equal(await list('87654321'), undefined)
})

test('仅把指定工坊号提交给公开详情接口，检查游戏归属，不泄露链接参数或远端描述', async () => {
  let sent: { url: string; init: RequestInit } | undefined
  const request: Request = async (url, init) => {
    sent = { url, init }
    return response({ ...sample, title: '\u202eDemo\n' })
  }
  const [{ item, asset }] = await steamEntries('https://steamcommunity.com/workshop/filedetails/?id=123&token=private', request, empty)
  assert.equal(sent?.url, 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/')
  assert.equal(sent.init.method, 'POST')
  assert.equal(sent.init.credentials, 'omit')
  assert.equal(sent.init.redirect, 'error')
  assert.equal(sent.init.body, 'itemcount=1&publishedfileids%5B0%5D=123')
  assert.equal(new Headers(sent.init.headers).has('authorization'), false)
  assert.equal(item.page, 'https://steamcommunity.com/sharedfiles/filedetails/?id=123')
  assert.equal(item.title, 'Demo')
  assert.equal(item.workshopId, '123')
  assert.equal(item.workshopVerified, true)
  assert.equal(item.workshopState, 'unknown')
  assert.equal(item.canDownload, false)
  assert.equal(asset, undefined)
  assert.doesNotMatch(JSON.stringify(item), /private|untrusted|example\.invalid/)
})

test('拒绝伪造地址、重复参数、无效 uint64 与第三方协议，拒绝前不扫描本机或访问网络', async () => {
  let calls = 0
  const request = async () => { calls++; return response(sample) }
  const locate = async () => { calls++; return empty() }
  for (const query of ['0', '001', '18446744073709551616', 'steam://run/108600', 'http://steamcommunity.com/workshop/filedetails/?id=123',
    'https://steamcommunity.com.evil.test/sharedfiles/filedetails/?id=123', 'https://steamcommunity.com/sharedfiles/filedetails/?id=1&id=2',
    'https://who:secret@steamcommunity.com/workshop/filedetails/?id=123', 'https://steamcommunity.com:4112/sharedfiles/filedetails/?id=123',
    'https://steamcommunity.com/sharedfiles/filedetails/?id=NaN', 'a\nb']) {
    await assert.rejects(steamEntries(query, request, locate))
  }
  assert.equal(calls, 0)
})

test('拒绝其他游戏和返回号漂移，保留 uint64 项目号精度', async () => {
  await assert.rejects(steamEntries('123', async () => response({ ...sample, consumer_app_id: 730 }), empty), /108600/)
  await assert.rejects(steamEntries('456', async () => response(sample), empty), /项目号/)
  const id = '18446744073709551615'
  const [row] = await steamEntries(id, async () => response({ ...sample, publishedfileid: id }), empty)
  assert.equal(row.item.workshopId, id)
  assert.equal(row.item.workshopVerified, true)
})

test('本机多库清单与根、common、版本目录合并去重，不将详情线索或空目录计作安装', async t => {
  const { root, manifest, locate, metadata, mods } = await fixture(t)
  const primary = acf(record('90'), record('90') + record('123') + record('124'))
  const secondary = acf(record('123') + record('456'), record('123', '17', '"subscribedby" "private-account"') +
    record('456', '17', '"latest_manifest" "19"'))
  await fs.writeFile(manifest(0), primary)
  await fs.writeFile(manifest(1), secondary)
  await fs.mkdir(path.join(mods(0, '90'), 'Empty'), { recursive: true })
  await metadata(1, '123', 'A', 'id=Legacy')
  await metadata(1, '123', 'A/common', 'name=示例\nid=Demo')
  await metadata(1, '123', 'A/42.21', '\uFEFFid=\\Demo')
  await metadata(1, '123', 'A/media', 'id=NotAValidLayer')
  await metadata(1, '456', 'Other/42', 'id=New')
  const rows = await installedWorkshop(locate)
  assert.deepEqual(rows.map(row => row.item.workshopId), ['123', '456'])
  assert.deepEqual(rows[0].item.modIds, ['Legacy', 'Demo'])
  assert.equal(rows[0].item.workshopState, 'installed')
  assert.equal(rows[1].item.workshopState, 'needs-update')
  await assert.rejects(resolveWorkshopSource('456', locate), /版本变化/)
  assert.ok(rows.every(({ item }) => !item.canDownload && !item.workshopVerified))
  assert.ok(!JSON.stringify(rows).includes(path.basename(root)))
  assert.doesNotMatch(JSON.stringify(rows), /private-account|NotAValidLayer/)
  assert.equal(await workshopState(await locate(), '124'), 'details-only')
  assert.equal(await workshopState(await locate(), '90'), 'unknown')
  assert.equal(await workshopState(await locate(), '888'), 'not-found')
  assert.equal(await fs.readFile(manifest(0), 'utf8'), primary)
  assert.equal(await fs.readFile(manifest(1), 'utf8'), secondary)
})

test('客户端用户标记与进程须匹配，清单变化不能证明账号订阅或正在下载', async t => {
  const { manifest, locate, metadata } = await fixture(t)
  const raw = 'pid REG_DWORD 0x10\r\nActiveUser REG_DWORD 0x1ffffff'
  assert.equal(clientSignal([], raw), 'not-running')
  assert.equal(clientSignal([16], raw), 'assigned')
  assert.equal(clientSignal([16], raw.replace('0x1ffffff', '0')), 'unassigned')
  for (const record of [raw + '\n' + raw, raw.replace('0x10', '17'), '', raw.replace('ActiveUser', 'other')]) {
    assert.equal(clientSignal([16], record), 'unknown')
  }
  const scan = async () => installedWorkshop(async () => ({ ...await locate(), client: clientSignal([16], raw) }), true)
  await fs.writeFile(manifest(0), acf('', record('123')))
  const [{ item }] = await scan()
  assert.equal(item.workshopSubscription, 'unknown')
  assert.equal(item.workshopState, 'details-only')
  assert.equal(item.workshopClient, 'assigned')
  assert.doesNotMatch(JSON.stringify(item), /1ffffff|ActiveUser/)
  assert.deepEqual(await installedWorkshop(locate), [])
  await metadata(0, '123', 'A/42', 'id=Demo\n')
  await fs.writeFile(manifest(0), acf(record('123'), record('123')))
  assert.equal((await scan())[0].item.workshopState, 'installed')
  await fs.writeFile(manifest(0), acf(record('123'), record('123', '19')))
  const [changed] = await scan()
  assert.equal(changed.item.workshopState, 'needs-update')
  assert.equal(changed.item.workshopManifest, '17')
  assert.equal(changed.item.workshopLatest, '19')
  assert.equal(changed.item.workshopSubscription, 'unknown')
  await fs.writeFile(manifest(0), acf('', ''))
  assert.deepEqual(await scan(), [])
})

test('关键词只检索本机 MOD 名称和 ID，公开搜索交由用户打开，复查能反映磁盘变化', async t => {
  const { manifest, locate, metadata, mods } = await fixture(t)
  await fs.writeFile(manifest(0), acf(record('123'), record('123')))
  await metadata(0, '123', 'A/42', 'id=Demo\nname=样例 & Test')
  let calls = 0
  for (const query of ['dEmO', '样例 & Test']) {
    const rows = await steamEntries(query, async () => { calls++; return response(sample) }, locate)
    assert.equal(rows[0].item.page, 'https://steamcommunity.com/workshop/browse/?appid=108600&searchtext=' + encodeURIComponent(query))
    assert.equal(rows[1].item.workshopId, '123')
  }
  assert.equal(calls, 0)
  await fs.unlink(path.join(mods(0, '123'), 'A', '42', 'mod.info'))
  assert.deepEqual(await installedWorkshop(locate), [])
  assert.equal((await steamEntries('123', offline, locate))[0].item.workshopState, 'unknown')
})

test('离线、错误码、非公开、重定向和超限响应保留本机线索，不冒充已通过官方校验', async t => {
  const { manifest, locate, metadata } = await fixture(t)
  await fs.writeFile(manifest(0), acf(record('123'), record('123')))
  await metadata(0, '123', 'A/42', 'id=LocalId')
  const requests: Request[] = [offline, async () => response({ ...sample, result: 9 }),
    async () => response({ ...sample, visibility: 2 }), async () => new Response('not-json'),
    async () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/private' } }),
    async () => new Response(' '.repeat(1024 * 1024) + JSON.stringify({ response: { publishedfiledetails: [sample] } }))]
  for (const request of requests) {
    const [{ item }] = await steamEntries('123', request, locate)
    assert.equal(item.workshopVerified, false)
    assert.equal(item.workshopState, 'installed')
    assert.deepEqual(item.modIds, ['LocalId'])
    assert.equal(item.title, 'LocalId')
    assert.match(item.detail, /未能核实/)
    assert.match(item.detail, /订阅状态请在 Steam 确认/)
  }
})

test('多库实际副本冲突、目录联接、错误 App ID 或破损清单都不误报安装', async t => {
  const { manifest, locate, metadata, mods } = await fixture(t)
  const content = acf(record('123'), record('123'))
  for (const i of [0, 1]) {
    await fs.writeFile(manifest(i), content)
    await metadata(i, '123', 'A', 'id=Demo' + i)
  }
  assert.deepEqual(await installedWorkshop(locate), [])
  const state = async () => workshopState(await locate(), '123')
  assert.equal(await state(), 'unknown')
  await assert.rejects(resolveWorkshopSource('123', locate), /唯一安装目录/)
  await fs.writeFile(manifest(0), content.replace('108600', '730'))
  await fs.writeFile(manifest(1), content.slice(0, -2))
  assert.equal(await state(), 'unknown')
  await fs.writeFile(manifest(1), content)
  await fs.rename(mods(1, '123'), mods(1, '123') + '-moved')
  await fs.symlink(mods(0, '123'), mods(1, '123'), 'junction')
  assert.equal(await state(), 'unknown')
  await assert.rejects(resolveWorkshopSource('123', locate), /唯一安装目录/)
  await fs.unlink(mods(1, '123'))
})

test('跨库定位只接受已确认的项目，拒绝路径输入、缺失清单、仅下载线索及伪造目录', async t => {
  const { manifest, metadata, locate } = await fixture(t)
  let scans = 0
  for (const value of ['../123', '123/../../another', 'C:\\private', '', 'Workshop:123', '123?query']) {
    await assert.rejects(resolveWorkshopSource(value, async () => { scans++; return locate() }), /项目号/)
  }
  assert.equal(scans, 0)
  await metadata(1, '123', 'Demo/42', 'id=Demo')
  await assert.rejects(resolveWorkshopSource('123', locate), /唯一安装目录/)
  await fs.writeFile(manifest(1), acf('', record('123')))
  await assert.rejects(resolveWorkshopSource('123', locate), /唯一安装目录/)
  await fs.writeFile(manifest(1), acf(record('124'), record('124')))
  await assert.rejects(resolveWorkshopSource('123', locate), /唯一安装目录/)
  await assert.rejects(resolveWorkshopSource('124', locate), /唯一安装目录/)
})

test('定向跨库预览只列指定工坊项目及阻断项，确认前不写入，核对项目号、内容与清单，保留全库迁移和撤销', async t => {
  const { root, manifest, metadata, locate, mods } = await fixture(t)
  const target = path.join(root, 'frozen', 'play')
  const active: IncrementalTarget = { managerRoot: root, config: {
    ManagerRoot: root, FreezeRoot: target, GamePath: path.join(target, 'game'),
    CachePath: path.join(target, 'cache'), ManifestPath: path.join(target, 'manifests'),
    ReportPath: path.join(target, 'reports'), BackupPath: path.join(target, 'backups'),
    Version: '42.21.0', StorageMode: 'FullCopy', BuildID: '12345'
  } }
  const destination = path.join(target, 'cache', 'mods')
  const baseline = path.join(target, 'manifests', 'mods.sha256.csv')
  const info = path.join('keep', '42', 'mod.info')
  const original = '\uFEFF"RelativePath","Length","SHA256"\r\n"' + info + '","7","' + sha('id=base') + '"\r\n'
  await fs.mkdir(active.config.GamePath, { recursive: true })
  await fs.mkdir(path.dirname(baseline), { recursive: true })
  await fs.mkdir(path.dirname(path.join(destination, info)), { recursive: true })
  await fs.writeFile(path.join(destination, info), 'id=base')
  await fs.writeFile(baseline, original)
  await metadata(1, '123', 'Demo/42', 'id=Demo')
  await metadata(1, '123', 'Existing/42', 'id=base')
  await metadata(1, '123', 'Addon/42', 'id=Addon\nrequire=External')
  await metadata(1, '124', 'Other/42', 'id=External')
  await fs.writeFile(manifest(0), acf('', record('123')))
  const setRevision = (revision: string) => {
    const records = record('123', revision) + record('124')
    return fs.writeFile(manifest(1), acf(records, records))
  }
  await setRevision('17')
  const source = await resolveWorkshopSource('123', locate)
  assert.equal(path.join(source.modsPath, '123', 'mods'), mods(1, '123'))
  const plan = await previewIncremental(active, source)
  assert.equal(plan.items.length, 3)
  assert.ok(plan.items.every(item => item.workshopId === '123'))
  assert.match(plan.items.find(item => item.modId === 'base')!.blocker!, /已有相同/)
  assert.match(plan.items.find(item => item.modId === 'Addon')!.blocker!, /依赖/)
  const full = await previewIncremental(active, { kind: 'Workshop', modsPath: source.modsPath })
  const other = full.items.find(item => item.workshopId === '124')!
  assert.ok(other)
  assert.equal(full.items.find(item => item.modId === 'Addon')?.blocker, null)
  await assert.rejects(applyIncremental(active, source, [other.id], plan.token), /不在预览中/)
  const selected = plan.items.find(item => item.modId === 'Demo')!
  assert.equal(selected.blocker, null)
  await setRevision('18')
  const latest = await resolveWorkshopSource('123', locate)
  await assert.rejects(applyIncremental(active, latest, [selected.id], plan.token), /过期/)
  assert.deepEqual(await fs.readdir(destination), ['keep'])
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
  assert.equal((await previewIncremental(active, null)).last, null)
  const refreshed = await previewIncremental(active, latest)
  const applied = await applyIncremental(active, latest, [selected.id], refreshed.token)
  assert.deepEqual(applied.names, ['WS123__Demo'])
  assert.equal(await fs.readFile(path.join(destination, 'WS123__Demo', '42', 'mod.info'), 'utf8'), 'id=Demo')
  await rollbackIncremental(active, applied.id)
  assert.deepEqual(await fs.readdir(destination), ['keep'])
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
  assert.equal(await fs.readFile(path.join(mods(1, '123'), 'Demo', '42', 'mod.info'), 'utf8'), 'id=Demo')
})
