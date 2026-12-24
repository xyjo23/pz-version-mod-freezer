import assert from 'node:assert/strict'
import test from 'node:test'

import type { LaunchGuardFinding, LaunchGuardReport } from '../shared/launch-guard'
import type { CompatibilityContext, CompatibilityIssue, IntegrityFinding } from '../shared/types'
import { collectGuardFindings, createGuard } from './launch-guard-policy'

const context: CompatibilityContext = {
  kind: 'save', path: 'fixture', name: 'save', modIds: ['Addon'], workshopIds: [], missingModIds: [], missingWorkshopIds: []
}
const issue: CompatibilityIssue = {
  id: '1', severity: 'blocker', confidence: 'confirmed', appliesToScope: true, category: 'dependency',
  title: '依赖缺失', summary: '缺少前置项', action: '安装依赖', evidence: [], impact: '', rule: '', modIds: ['Addon', 'Lib']
}
const damaged: IntegrityFinding = { ...issue, category: 'game', title: '文件损坏' }
const finding: LaunchGuardFinding = { ...issue, severity: 'unknown' }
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

const setup = (prepare?: (assertCurrent: () => void) => Promise<void>) => {
  const report: Omit<LaunchGuardReport, 'token' | 'canLaunch' | 'requiresAcknowledgement'> = {
    checkedAt: '', source: 'Frozen', sourceLabel: '', scopeLabel: '', version: '', buildId: '',
    context, contexts: [context], checkedFiles: 1, installedMods: 2, findings: [],
    repair: null, integrityPath: null, compatibilityPath: null
  }
  const state = { dispatched: 0, repaired: 0, fingerprint: 'fixture', scans: [] as Array<string | undefined> }
  const api = createGuard(async contextPath => {
    state.scans.push(contextPath)
    return { target: contextPath, fingerprint: state.fingerprint, report, prepare }
  }, async current => {
    state.dispatched++
    return { action: 'Launch', ok: true, message: '', output: current.target ?? '', finishedAt: '' }
  }, async (_current, token) => {
    state.repaired++
    return { ok: true, message: '', operationId: token, backupPath: null }
  })
  return { api, report, state }
}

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
