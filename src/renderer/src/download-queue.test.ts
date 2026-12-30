import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DownloadEntry, DownloadTask } from '../../shared/mod-download'
import { watchWorkshop } from './workshop-tracker'
import { clearQueueFilter, estimatedTime, filterQueue, retryCandidates, sampleTransfer } from './download-queue'

const task = (id: string, extra: Partial<DownloadTask> = {}): DownloadTask => ({
  id, name: 'River.zip', source: 'GitHub', repository: 'Owner/Mods', repositoryId: '77', assetId: id,
  version: 'v2', sha256: null, status: 'failed', createdAt: '2026-12-01', received: 0, total: 2048, error: null, ...extra
})

test('下载队列组合筛选文件、来源、版本与摘要，状态数量按同一关键词和来源计算', () => {
  const tasks = [
    task('11'), task('12', { status: 'completed', sha256: 'A'.repeat(64) }),
    task('13', { source: 'Nexus', repository: 'projectzomboid' }),
    task('14', { source: 'Local', version: undefined, repository: undefined, name: 'Town.zip' })
  ]
  const view = filterQueue(tasks, { text: '  riVER  v2 ', source: 'GitHub', status: 'failed' })
  assert.deepEqual(view.rows.map(row => row.id), ['11'])
  assert.equal(view.counts.get('completed'), 1)
  assert.equal(view.counts.get('failed'), 1)
  const search = (text: string) => filterQueue(tasks, { ...clearQueueFilter, text }).rows.map(row => row.id)
  assert.deepEqual(search('  '), ['11', '12', '13', '14'])
  assert.deepEqual(search('owner/mods 12'), ['12'])
  assert.deepEqual(search('aaaAaAA'), ['12'])
  assert.deepEqual(search('77 13'), ['13'])
  assert.deepEqual(search('town'), ['14'])
  assert.deepEqual(search('missing'), [])
})

test('批量重试只纳入可见的 GitHub 失败项，排除同附件的重复、暂停、活动与已完成任务', () => {
  const shown = [task('11'), task('12'), task('13'), task('14'), task('15', { assetId: '11' }),
    task('16', { source: 'Nexus' }), task('17', { source: 'Local' }), task('18', { status: 'cancelled' }),
    task('19', { repositoryId: undefined }), task('20')]
  const all = [...shown, task('21'), task('22', { assetId: '12', status: 'queued' }),
    task('23', { assetId: '13', status: 'paused' }), task('24', { assetId: '14', status: 'completed' })]
  assert.deepEqual(retryCandidates(shown, all).map(t => t.id), ['11', '20'])
})

test('速度按相同传输的有效时间和字节增量计算，切换、回退、长时间无样本或暂停时清空', () => {
  const first = sampleTransfer([task('11', { status: 'downloading' })], 0)
  assert.equal(first?.rate, null)
  const next = (received: number, now: number, id = '11') =>
    sampleTransfer([task(id, { status: 'downloading', received })], now, first)
  assert.equal(next(64, 100), first)
  const moving = next(1024, 1000)
  assert.equal(moving?.rate, 1024)
  assert.equal(next(1024, 9999)?.rate, null)
  assert.equal(next(1024, 1000, '22')?.rate, null)
  assert.equal(sampleTransfer([task('11', { status: 'downloading', received: 12 })], 2000, moving)?.rate, null)
  assert.equal(sampleTransfer([task('11', { status: 'downloading', received: 1024 })], 2000, moving)?.rate, null)
  assert.equal(sampleTransfer([task('11', { status: 'paused' })], 2000, moving), undefined)
  assert.equal(estimatedTime(129, 64), '约剩 3 秒')
  assert.equal(estimatedTime(65, 1), '约剩 2 分钟')
  assert.equal(estimatedTime(3780, 1), '约剩 1 小时 3 分钟')
  assert.equal(estimatedTime(500, 0), '')
})

test('工坊跟踪 595 秒发起、660 秒才回包，600 秒独立停止，成功和错误都不得更新', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  for (const success of [true, false]) {
    const events: string[] = []
    const start = Date.now()
    const watch = watchWorkshop({
      id: 'test', until: start + 600_000,
      refresh: async id => {
        if (Date.now() - start >= 595_000) {
          await new Promise(resolve => setTimeout(resolve, 65_000))
          if (!success) throw new Error('delayed')
        }
        return { id } as DownloadEntry
      },
      update: () => events.push('update'),
      failed: () => events.push('failed'),
      expired: () => events.push('expired'),
      pending: busy => events.push(busy ? 'busy' : 'idle')
    })
    await Promise.resolve()
    assert.deepEqual(events, ['busy', 'update', 'idle'])
    t.mock.timers.tick(595_000)
    assert.equal(events.at(-1), 'busy')
    t.mock.timers.tick(5000)
    assert.equal(events.at(-1), 'expired')
    t.mock.timers.tick(60_000)
    await new Promise(resolve => setImmediate(resolve))
    await watch.check()
    assert.deepEqual(events.slice(3), ['busy', 'expired'])
    watch.dispose()
  }
})

test('切页重开同一项目后旧跟踪失效，焦点复查不并发，时钟越过截止后忽略先返回的回包', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const events: string[] = []
  const start = Date.now()
  const watchers = [1, 2].map(generation => watchWorkshop({
    id: 'test', until: start + 600_000,
    refresh: async id => {
      events.push('read' + generation)
      return { id } as DownloadEntry
    },
    update: () => events.push('update' + generation),
    failed: () => events.push('fail' + generation),
    expired: () => events.push('expire' + generation),
    pending: () => undefined
  }))
  watchers[0].dispose()
  void watchers[1].check()
  await Promise.resolve()
  const pending = watchers[1].check()
  t.mock.timers.setTime(start + 650_000)
  await pending
  assert.deepEqual(events, ['read1', 'read2', 'update2', 'read2', 'expire2'])
})
