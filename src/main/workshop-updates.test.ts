import assert from 'node:assert/strict'
import test from 'node:test'
import type { DownloadEntry } from '../shared/mod-download'
import { checkWorkshopUpdates } from './workshop-updates'

const local = (id: string): DownloadEntry => ({
  source: 'Steam', id, title: 'local-only', page: '', detail: '', canDownload: false, workshopState: 'installed',
  workshopManifest: '18446744073709551013', workshopId: id.slice(1), workshopInstalledTime: 1670000000
})
const item = (publishedfileid: string, extra = {}) =>
  ({ publishedfileid, consumer_app_id: 108600, result: 1, time_updated: 1750000000, ...extra })
const payload = (...publishedfiledetails: unknown[]) => Response.json({ response: { result: 1, publishedfiledetails } })

test('工坊按号配对，64 位清单只比较相等，时间仅作弱提示，不向 Steam 发送本机身份', async () => {
  const rows = await checkWorkshopUpdates(['e1', 'e2', 'e3', 'e4'], local, async (url, init) => {
    assert.equal(url, 'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual([...new URLSearchParams(String(init?.body)).entries()], [
      ['itemcount', '4'], ['publishedfileids[0]', '1'], ['publishedfileids[1]', '2'],
      ['publishedfileids[2]', '3'], ['publishedfileids[3]', '4']
    ])
    return payload(item('2', { hcontent_file: '18446744073709551012' }), item('3'),
      item('1', { hcontent_file: '18446744073709551013' }), item('4', { time_updated: 1650000000 }))
  })
  assert.deepEqual(rows.map(r => r.status), ['same', 'changed', 'changed', 'unknown'])
  assert.match(rows[2].reason, /说明/)
})

test('错误归属、隐藏、重复返回、缺失条目和异常响应不会报告为最新', async () => {
  const rows = await checkWorkshopUpdates(['e1','e2','e3','e4','e5'], local, async () => payload(
    item('1'), item('1'), item('2', { consumer_app_id: 10 }), item('3', { visibility: 2 }), item('7')))
  assert.ok(rows.every(row => row.status === 'unknown'))
  for (const status of [429, 500]) {
    await assert.rejects(checkWorkshopUpdates(['e1'], local, async () => new Response('private', { status })), /公开核对暂不可用/)
  }
  await assert.rejects(checkWorkshopUpdates(['e1'], local, async () => { throw Error('secret') }), /公开核对暂不可用/)
})

test('工坊批次限制、重复项目、未安装项目和非工坊任务在联网前拒绝', async () => {
  let calls = 0
  const request = async () => { calls++; return payload() }
  for (const ids of [[], ['e1','e1'], ['e0'], Array.from({ length: 21 }, (_, i) => 'e' + (i + 1))]) {
    await assert.rejects(checkWorkshopUpdates(ids, local, request))
  }
  await assert.rejects(checkWorkshopUpdates(['e1'], id => ({ ...local(id), source: 'GitHub' }), request))
  await assert.rejects(checkWorkshopUpdates(['e1'], id => ({ ...local(id), workshopState: 'unknown' }), request))
  assert.equal(calls, 0)
})
