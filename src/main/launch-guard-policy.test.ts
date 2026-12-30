import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { LaunchGuardFinding, LaunchGuardReport, ScanStatus } from '../shared/launch-guard'
import type { CompatibilityContext, CompatibilityIssue, IntegrityFinding } from '../shared/types'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectGuardFindings, createGuard, defaultListWarning } from './launch-guard-policy'
import { assertScanActive, assertScanDrained, bindScanProgress, isScanDraining, mapScanReads, scanCounts, scanProgress, trackScanDrain } from './scan-activity'

const context: CompatibilityContext = {
  kind: 'save', path: 'fixture', name: 'save', modIds: ['Addon'], workshopIds: [], missingModIds: [], missingWorkshopIds: []
}
const issue: CompatibilityIssue = {
  id: '1', severity: 'blocker', confidence: 'confirmed', appliesToScope: true, category: 'dependency',
  title: '依赖缺失', summary: '缺少前置项', action: '安装依赖', evidence: [], impact: '', rule: '', modIds: ['Addon', 'Lib']
}
const damaged: IntegrityFinding = { ...issue, category: 'game', title: '文件损坏' }
const finding: LaunchGuardFinding = { ...issue, severity: 'unknown' }
test('42.23 warns only about an enabled, uninitialised default list and never writes the marker', async t => {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-cache-check-'))
  t.after(async () => { await fs.rm(cache, { recursive: true, force: true }) })
  const mods = path.join(cache, 'mods')
  const file = path.join(mods, 'default.txt')
  await fs.mkdir(mods)
  await fs.writeFile(file, 'VERSION = 1,\nmods\n{\n}\nmaps\n{\n}\n')
  assert.equal(await defaultListWarning(cache, '42.23.0'), undefined)
  const text = 'VERSION = 1,\nmods\n{\n\tmod = \\Oak49,\n}\nmaps\n{\n}\n'
  await fs.writeFile(file, text)
  assert.equal(await defaultListWarning(cache, '41.78.16'), undefined)
  assert.equal((await defaultListWarning(cache, '42.23.0'))?.severity, 'warning')
  assert.deepEqual(await fs.readdir(mods), ['default.txt'])
  assert.equal(await fs.readFile(file, 'utf8'), text)
  await fs.writeFile(path.join(mods, 'reset-mods-42_00.txt'), 'test')
  assert.equal(await defaultListWarning(cache, '42.23.0'), undefined)
})

test('warns only for the selected Crossed save with an actual no-sound switch', () => {
  const check = (modIds: string[], args: string[], kind: 'save' | 'server' = 'save') =>
    collectGuardFindings({ findings: [] }, { analysisContext: { ...context, kind, modIds }, issues: [] }, [], args)
  const args = ['-debug', '-NOSOUND']
  assert.equal(check(['Crossed'], args)[0].severity, 'warning')
  assert.deepEqual(check(['Crossed'], args)[0].modIds, ['Crossed'])
  assert.deepEqual(args, ['-debug', '-NOSOUND'])
  assert.deepEqual(check(['CrossedCN'], args), [])
  assert.deepEqual(check(['Crossed'], args, 'server'), [])
  assert.deepEqual(check(['Crossed'], ['-Dother=-nosound']), [])
})

const setup = (prepare?: (assertCurrent: () => void) => Promise<void>, beforeScan?: (order: number) => Promise<void>) => {
  const report: Omit<LaunchGuardReport, 'token' | 'canLaunch' | 'requiresAcknowledgement'> = {
    checkedAt: '', source: 'Frozen', sourceLabel: '', scopeLabel: '', version: '', buildId: '',
    context, contexts: [context], checkedFiles: 1, installedMods: 2, findings: [],
    repair: null, integrityPath: null, compatibilityPath: null
  }
  const notices: (ScanStatus | null)[] = []
  const state = { dispatched: 0, repaired: 0, fingerprint: 'fixture', scans: [] as Array<string | undefined> }
  const api = createGuard(async contextPath => {
    state.scans.push(contextPath)
    if (beforeScan) await beforeScan(state.scans.length)
    return { target: contextPath, fingerprint: state.fingerprint, report, prepare }
  }, async current => {
    state.dispatched++
    return { action: 'Launch', ok: true, message: '', output: current.target ?? '', finishedAt: '' }
  }, async (_current, token) => {
    state.repaired++
    return { ok: true, message: '', operationId: token, backupPath: null }
  }, value => notices.push(value))
  return { api, report, state, notices }
}

function scanClock(t: TestContext) {
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  return (ms: number, runTimers = true) => {
    elapsed += ms
    if (runTimers) t.mock.timers.tick(ms)
  }
}

test('持续推进的文件核对可超过 120 秒，登录等待不计入检查时间', async t => {
  const advance = scanClock(t)
  const { api, state } = setup(async () => advance(180_000), async () => {
    for (let i = 0; i < 5; i++) {
      advance(100_000)
      await Promise.resolve()
      scanProgress('integrity')
      assertScanActive()
    }
  })
  const review = await api.inspect(context.path)
  assert((await api.launch(review.token, true)).ok)
  assert.equal(state.dispatched, 1)
  advance(300_000)
  assert(!isScanDraining())
})

test('目录卡住后拒绝预览，恢复读取前拦截重试，迟到的读取失败不会覆盖下一轮', async t => {
  const advance = scanClock(t)
  let resume!: () => void
  const stuck = new Promise<void>(resolve => { resume = resolve })
  let touch!: ReturnType<typeof bindScanProgress>
  let aborted = false
  const { api, state } = setup(undefined, async order => {
    if (order !== 1) return
    touch = bindScanProgress()
    await stuck
    try { assertScanActive() } catch (error) { aborted = true; throw error }
  })
  const initial = api.inspect()
  advance(80_000)
  touch('directory')
  advance(119_999)
  assert(!isScanDraining())
  scanProgress('review') // unrelated activity must not refresh the deadline
  advance(1)
  await assert.rejects(initial, /目录枚举.*120 秒/)
  assert.throws(assertScanDrained, /上次启动检查/)
  await assert.rejects(api.inspect(), /上次启动检查/)
  assert.equal(state.scans.length, 1)
  resume()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert(aborted)
  touch('catalog')
  assertScanDrained()
  assert((await api.inspect()).canLaunch)
  assert.equal(state.scans.length, 2)
})

test('确认后兼容性检查超时，旧令牌失效，迟到的成功不派发游戏', async t => {
  const advance = scanClock(t)
  let finish!: () => void
  const { api, state } = setup(undefined, async order => {
    if (order !== 2) return
    scanProgress('compatibility')
    await new Promise<void>(resolve => { finish = resolve })
  })
  const preview = await api.inspect()
  const pending = api.launch(preview.token, true)
  advance(120_000)
  await assert.rejects(pending, /兼容性分析.*120 秒/)
  await assert.rejects(api.launch(preview.token, true), /失效/)
  assert(isScanDraining())
  finish()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert(!isScanDraining())
  assert.equal(state.dispatched, 0)
  await api.launch((await api.inspect()).token, true)
  assert.equal(state.dispatched, 1)
})

test('事件循环迟到时，过期进度及过期检查结果都不能通过', async t => {
  const advance = scanClock(t)
  const { api } = setup(undefined, async order => {
    scanProgress('manifest')
    advance(120_001, false)
    if (order === 1) scanProgress('review')
  })
  await assert.rejects(api.inspect(), /基线清单.*120 秒/)
  await assert.rejects(api.inspect(), /基线清单.*120 秒/)
  assert(!isScanDraining())
})

test('检查失败后等待工作线程关闭，非启动守卫任务不占用锁', async () => {
  let stop!: () => void
  const stopped = new Promise<void>(resolve => { stop = resolve })
  trackScanDrain(stopped)
  assertScanDrained()
  const { api } = setup(undefined, async order => {
    if (order > 1) return
    trackScanDrain(stopped)
    throw new Error('工作线程超时')
  })
  await assert.rejects(api.inspect(), /工作线程超时/)
  await assert.rejects(api.inspect(), /上次启动检查/)
  stop()
  await stopped
  assertScanDrained()
  assert((await api.inspect()).canLaunch)
})

test('线程尚未关闭时不签发令牌，超时后直到线程和检查都退出才解除占用', async t => {
  const advance = scanClock(t)
  let stop!: () => void
  const stopped = new Promise<void>(resolve => { stop = resolve })
  const { api } = setup(undefined, async () => trackScanDrain(stopped))
  const pending = api.inspect()
  await new Promise<void>(resolve => setImmediate(resolve))
  advance(120_001)
  await assert.rejects(pending, /120 秒/)
  assert(isScanDraining())
  stop()
  await new Promise<void>(resolve => setImmediate(resolve))
  assertScanDrained()
})

test('只显示当前范围的风险，阻断优先，库存冲突不推定为实际冲突', () => {
  const issues: CompatibilityIssue[] = [
    { ...issue, severity: 'unknown' }, { ...issue, severity: 'warning' }, issue,
    { ...issue, appliesToScope: false }, { ...issue, severity: 'pass' }
  ]
  const scoped = collectGuardFindings({ findings: [] }, { analysisContext: context, issues })
  assert.deepEqual(scoped.map(item => item.severity), ['blocker', 'warning', 'unknown'])
  assert.deepEqual(scoped[0].modIds, ['Addon', 'Lib'])
  const inventory = collectGuardFindings({ findings: [damaged] }, { analysisContext: null, issues: [issue] })
  assert.deepEqual(inventory.map(item => item.severity), ['blocker', 'unknown'])
  assert.equal(inventory[0].category, 'game')
})

test('警告和待验证项可明确确认，阻断项不可强行继续', async () => {
  for (const severity of ['warning', 'unknown', 'blocker'] as const) {
    const { api, state, report } = setup()
    report.findings = [{ ...finding, severity }]
    const review = await api.inspect()
    assert.equal(review.canLaunch, severity !== 'blocker')
    await assert.rejects(api.launch(review.token, false))
    await assert.rejects(api.launch(review.token, true), /失效/)
    const retry = await api.inspect()
    if (severity === 'blocker') {
      await assert.rejects(api.launch(retry.token, true), /阻断/)
      assert.equal(state.dispatched, 0)
    } else {
      assert(retry.requiresAcknowledgement)
      assert((await api.launch(retry.token, true)).ok)
      assert.equal(state.dispatched, 1)
    }
  }
})

test('令牌仅可消费一次，重复请求不能在复检期间并发启动', async () => {
  const { api, state } = setup()
  const review = await api.inspect(context.path)
  const launch = api.launch(review.token, false)
  await assert.rejects(api.launch(review.token, false), /失效/)
  assert.equal((await launch).output, context.path)
  assert.deepEqual(state.scans, [context.path, context.path])
  assert.equal(state.dispatched, 1)
})

test('启动准备只在冻结版确认后执行，登录期间变化必须由新检查拦截', async () => {
  let calls = 0
  const { api, report, state } = setup(async () => { calls++; state.fingerprint = 'updated-during-login' })
  report.findings = [finding]
  await assert.rejects(api.launch((await api.inspect()).token, false), /核对/)
  report.findings = [{ ...finding, severity: 'blocker' }]
  await assert.rejects(api.launch((await api.inspect()).token, true), /阻断/)
  report.findings = []
  assert.equal(calls, 0)
  const before = state.scans.length
  const accepted = await api.inspect()
  await assert.rejects(api.launch(accepted.token, true), /变化/)
  await assert.rejects(api.launch(accepted.token, true), /失效/)
  assert.equal(state.scans.length - before, 2)
  assert.equal(calls, 1)
  assert.equal(state.dispatched, 0)
  report.source = 'Steam'
  await api.launch((await api.inspect()).token, true)
  assert.equal(calls, 1)
  assert.equal(state.dispatched, 1)
})

test('等待登录时改选版本或取消登录，已消费的令牌不能启动游戏', async () => {
  for (const beforeStart of [true, false]) {
    let start = false
    const { api, state } = setup(async assertCurrent => {
      await api.inspect('another')
      if (beforeStart) { assertCurrent(); start = true }
    })
    const review = await api.inspect()
    await assert.rejects(api.launch(review.token, true), /切换/)
    assert.equal(start, false)
    assert.equal(state.dispatched, 0)
    assert.equal(state.scans.length, 2)
  }
  const { api, state } = setup(async () => { throw new Error('取消登录') })
  const review = await api.inspect()
  await assert.rejects(api.launch(review.token, true), /取消登录/)
  await assert.rejects(api.launch(review.token, true), /失效/)
  assert.equal(state.dispatched, 0)
})

test('复检拒绝目标变动和新阻断，切换选择废止上一轮预览', async () => {
  const { api, state, report } = setup()
  const stale = await api.inspect()
  state.fingerprint = 'different'
  await assert.rejects(api.launch(stale.token, true), /变化/)
  const superseded = await api.inspect()
  const active = await api.inspect(context.path)
  await assert.rejects(api.launch(superseded.token, true), /失效/)
  report.findings = [{ ...finding, severity: 'blocker' }]
  await assert.rejects(api.launch(active.token, true), /阻断/)
  assert.equal(state.dispatched, 0)
})

test('复检过程中切换检查对象取消原操作', async () => {
  const { api, state } = setup()
  const review = await api.inspect()
  const launch = api.launch(review.token, true)
  const replacement = api.inspect(context.path)
  await assert.rejects(launch, /变化/)
  await replacement
  assert.equal(state.dispatched, 0)
})

test('修复独立确认且只接受本次原始清单方案，完成后必须重新预览', async () => {
  const { api, state, report } = setup()
  await assert.rejects(api.repair((await api.inspect()).token), /没有/)
  report.repair = {
    previewedAt: '', status: 'different', canApply: true, target: context,
    requestedModIds: ['Addon'], orderedModIds: ['Lib', 'Addon'], workshopIds: [], autoAddedDependencies: ['Lib'],
    addedModIds: ['Lib'], removedModIds: [], orderChanged: true, workshopOrderChanged: false, blockers: [], warnings: [],
    sourceFileSha256: 'fixture', previewToken: 'first'
  }
  const old = await api.inspect()
  report.repair.previewToken = 'second'
  await assert.rejects(api.repair(old.token), /范围发生变化/)
  report.findings = [{ ...finding, severity: 'blocker' }]
  const current = await api.inspect()
  assert(!current.canLaunch)
  assert.equal((await api.repair(current.token)).operationId, 'second')
  await assert.rejects(api.launch(current.token, true), /失效/)
  assert.equal(state.dispatched, 0)
  assert.equal(state.repaired, 1)
})

test('仅可取消当前检查，复检取消时拒绝迟到结果且不能复用令牌', async () => {
  let resume!: () => void
  const pause = new Promise<void>(resolve => { resume = resolve })
  const { api, state, notices } = setup(undefined, async order => {
    scanProgress('game')
    scanCounts(10, 10)
    if (order === 2) await pause
  })
  const review = await api.inspect()
  const first = notices.at(-2)!
  assert.equal(first.checked, 10)
  assert.equal(first.label, '游戏文件校验')
  assert.equal(notices.at(-1), null)
  const launch = api.launch(review.token, true)
  const current = notices.at(-1)!
  assert.notEqual(first.id, current.id)
  assert.equal(await api.cancelScan!(first.id), false)
  assert.equal(await api.cancelScan!(current.id), true)
  await assert.rejects(launch, /已取消游戏文件校验/)
  assert.equal(await api.cancelScan!(current.id), false)
  assert.throws(assertScanDrained, /等待磁盘/)
  resume()
  await new Promise<void>(done => setImmediate(done))
  assertScanDrained()
  await assert.rejects(api.launch(review.token, true), /失效/)
  assert.equal(state.dispatched, 0)
  assert((await api.inspect()).canLaunch)
})

test('取消时同批剩余读取仍持有独占锁，后续批次停止派发', async () => {
  let releaseFirst!: () => void, releaseLast!: () => void
  const first = new Promise<void>(resolve => { releaseFirst = resolve })
  const last = new Promise<void>(resolve => { releaseLast = resolve })
  const started: number[] = []
  const { api, notices } = setup(undefined, async () => {
    await mapScanReads(Array.from({ length: 64 }, (_, i) => i), async i => {
      started.push(i)
      if (i === 0) await first
      if (i === 1) await last
      assertScanActive()
    })
  })
  const inspect = api.inspect()
  assert.equal(await api.cancelScan!(notices.at(-1)!.id), true)
  await assert.rejects(inspect, /已取消/)
  releaseFirst()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.throws(assertScanDrained, /等待磁盘/)
  releaseLast()
  await new Promise<void>(resolve => setImmediate(resolve))
  assertScanDrained()
  assert.equal(started.length, 16)
  assert.deepEqual(await mapScanReads([3, 1, 2], async n => n * 2), [6, 2, 4])
})
