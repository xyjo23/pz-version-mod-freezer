// Run inside preservation-packaged-smoke with --session-loads. Seed only
// the disposable userData history, then exercise the ASAR's actual history
// loader, IPC, preload and renderer. No launcher or game action is requested.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export async function exerciseSessionLoads({ js, click, until, capture, root, user, write }) {
  assert.equal(user, path.join(root, 'electron'))
  assert.equal(fs.realpathSync(user), user)
  const directory = path.join(user, 'game-sessions')
  assert.deepEqual(await js('window.vault.sessions()'), [])
  fs.mkdirSync(directory, { recursive: true })
  assert.equal(fs.realpathSync(directory), directory)
  assert.deepEqual(fs.readdirSync(directory), [])

  const stamp = Date.parse('2026-12-20T08:00:00Z')
  const scope = createHash('sha256').update('synthetic/session-loads').digest('hex')
  const modIds = Array.from({ length: 246 }, (_, i) => 'QA_Mod_' + (i + 1))
  const records = new Map()
  function store(index, fields) {
    const time = stamp + index * 3600000
    const session = {
      id: time + '-' + randomUUID(), source: 'Frozen', version: '42.23.0', buildId: '27379912',
      context: 'save', modIds, startedAt: new Date(time).toISOString(), updatedAt: new Date(time + 600000).toISOString(),
      endedAt: new Date(time + 600000).toISOString(), pid: 4000 + index, exitCode: 0, status: 'normal',
      suggestion: '请对照启动前检查清单。', menuSeen: true, worldSeen: false,
      evidence: [], limitations: [], comparison: null, ...fields
    }
    const filename = path.join(directory, session.id + '.json')
    const data = JSON.stringify({ schemaVersion: 1, scope, session })
    write(filename, data)
    records.set(filename, data)
    return session
  }
  const legacy = store(1, { summary: '旧版会话记录', worldSeen: true })
  const unknown = store(2, {
    summary: '未确认进入目标世界', continueBlockedExternal: true, vram: null,
    sourceCounts: { local: 245, external: 1, unknown: 0, total: 246 },
    luaSources: { workshop: { mods: [], unlistedLines: 0 }, cache: { mods: [], unlistedLines: 0 } },
    loads: [{ seconds: null, mods: 3, order: 'unknown', entered: false, saveSeen: false, target: 'different' }]
  })
  const recent = store(3, {
    summary: '同一会话两次载入', worldSeen: true, continueRequested: true,
    sourceCounts: { local: 246, external: 0, unknown: 0, total: 246 },
    worldSourceCounts: { local: 239, external: 6, unknown: 1, total: 246 },
    luaSources: { workshop: { mods: modIds.slice(0, 6), unlistedLines: 1 }, cache: { mods: [modIds[6]], unlistedLines: 0 } },
    storageWarnings: { total: 58, unmatched: 2, omitted: 0,
      mods: [{ modId: modIds[0], count: 49, selected: true }, { modId: '[QA] Sample+Addon', count: 7, selected: false }] },
    vram: { totalMiB: 4096, usedMiB: 3260, peakMiB: 3914, samples: 40, sampledAt: new Date(stamp).toISOString() },
    loads: [
      { seconds: 162.5, mods: 246, order: 'matched', entered: true, saveSeen: true, target: 'matched' },
      { seconds: 25, mods: 245, order: 'different', entered: true, saveSeen: false, target: 'matched' }
    ]
  })
  // A malformed newer record must not hide the remaining history.
  store(4, { summary: '无效载入数据', loads: [{ ...recent.loads[0], mods: -1 }] })
  const history = await js('window.vault.sessions()')
  assert.deepEqual(history.map(item => item.id), [recent.id, unknown.id, legacy.id])
  assert.deepEqual(history[0].loads, recent.loads)
  assert.deepEqual(history[0].luaSources, recent.luaSources)
  assert.deepEqual(history[0].worldSourceCounts, recent.worldSourceCounts)
  assert.deepEqual(history[1].loads, unknown.loads)
  assert.equal(history[2].loads, undefined)

  const panel = '[data-workspace=sessions]'
  const verifyRows = async expected => {
    await until("document.querySelectorAll('[data-session-load]').length === " + expected.length)
    const rows = await js("Array.from(document.querySelectorAll('[data-session-load]'), row => Array.from(row.children, item => item.textContent.trim()))")
    assert.deepEqual(rows, expected)
    assert.ok(await js("!document.querySelector('[data-workspace=sessions] [role=alert]')"))
    assert.ok(await js("Array.from(document.querySelectorAll('[data-session-load]')).every(row => row.scrollWidth <= row.clientWidth + 1)"))
  }
  await click('[data-nav=sessions]')
  await until("document.querySelectorAll('.la-history aside button').length === 3")
  const twoLoads = [
    ['载入 1', '162.5 秒', '已入场', '有保存日志', '所选世界', 'MOD 246 项 · 顺序一致'],
    ['载入 2', '25 秒', '已入场', '保存未确认', '所选世界', 'MOD 245 项 · 与清单不同']
  ]
  await verifyRows(twoLoads)
  assert.match(await js("document.querySelector('[data-vram=tight]').textContent"), /最低余量 182 MiB.*40 次采样/)
  assert.match(await js("document.querySelector('[data-session-loads] small').textContent"), /保存日志仅说明开始写入.*重载确认/)
  assert.match(await js("document.querySelector('[data-session-verification] summary').textContent"), /入场 1 次.*重载待确认/)
  const checklistSelector = panel + ' .la-history article:first-child > details:has(> code)'
  assert.match(await js("document.querySelector('" + checklistSelector + " > summary').textContent"), /存档清单.*246 个 MOD/)
  await capture('sessions-two-loads')
  assert.match(await js("document.querySelector('[data-source-counts=菜单]').textContent"), /共 246 项.*本版缓存 246.*外部 0/)
  assert.match(await js("document.querySelector('[data-source-counts=入场]').textContent"), /首次入场采样.*本版缓存 239.*外部 6.*未知 1/)
  assert.match(await js("document.querySelector('[data-mod-sources]').textContent"), /发现工坊脚本调用.*无法证明/)
  assert.ok(await js("!document.querySelector('[data-source-stop]')"))
  await click('[data-lua-sources] summary')
  await until("!!document.querySelector('[data-lua-sources][open]')")
  assert.match(await js("document.querySelector('[data-lua-sources]').textContent"), /工坊 6 个 ID.*本版缓存 1 个 ID.*另有 1 行/)
  assert.deepEqual(await js("Array.from(document.querySelectorAll('[data-lua-sources] code'), c => c.textContent)"),
    [modIds.slice(0, 6).join(' · '), modIds[6]])
  await js("document.querySelector('[data-mod-sources]').scrollIntoView({ block: 'center' })")
  await capture('sessions-mod-sources')
  await click('[data-lua-sources] summary')
  await click('[data-storage-warnings] summary')
  await until("!!document.querySelector('[data-storage-warnings][open]')")
  assert.match(await js("document.querySelector('[data-storage-warnings]').textContent"), /58 行.*2 个 ID.*2 行无法唯一匹配/)
  assert.deepEqual(await js("Array.from(document.querySelectorAll('.la-storage-list li'), row => Array.from(row.children, cell => cell.textContent))"),
    [[modIds[0] + '请核对版本要求', '清单内 #1', '49 行'], ['[QA] Sample+Addon空格、符号', '仅库存', '7 行']])
  assert.match(await js("document.querySelector('[data-storage-review]').textContent"), /已见保存日志，尚未确认按同一清单再次入场/)
  await click('[data-storage-warnings] input')
  await until("document.querySelectorAll('.la-storage-list li').length === 1")
  await click('[data-storage-warnings] input')
  await until("document.querySelectorAll('.la-storage-list li').length === 2")
  await js("document.querySelector('[data-storage-warnings]').scrollIntoView({ block: 'center' })")
  await capture('sessions-storage-warnings')
  await click('[data-field-open]')
  await until("document.querySelector('[data-field-progress]')?.textContent.includes('已观察 0 /')")
  const step = '[data-review-step=reference]'
  await click(step + ' summary')
  await js('(() => {const row = document.querySelector("[data-review-step=reference]");' +
    'const input = row.querySelector("input"), select = row.querySelector("select");' +
    'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"合成核查记录");' +
    'input.dispatchEvent(new Event("input",{bubbles:true}));select.value="issue";' +
    'select.dispatchEvent(new Event("change",{bubbles:true}))})()')
  await click(step + ' [data-field-note]')
  await until("document.querySelector('[data-field-progress]')?.textContent.includes('已观察 1 /')")
  await click('[data-field-tab=motion]')
  await until("!!document.querySelector('[data-review-step=other]')")
  await click('[data-field-tab=settings]')
  await until("!!document.querySelector('[data-field-storage]')")
  assert.equal(await js("document.querySelector('[data-field-id]').value"), modIds[0])
  await js("document.querySelector('[data-field-review]').scrollIntoView({block:'center'})")
  await capture('sessions-field-review')
  await js("document.querySelector('.la-history').scrollIntoView({ block: 'start' })")
  await click(checklistSelector + ' > summary')
  assert.equal(await js("document.querySelector('" + checklistSelector + "[open] > code').textContent"), modIds.join(' → '))
  await click(panel + ' aside button:nth-of-type(2)')
  await until("!!document.querySelector('[data-vram=unknown]')")
  assert.match(await js("document.querySelector('[data-source-stop]').textContent"), /已停止自动继续/)
  assert.ok(await js("!document.querySelector('[data-source-counts=入场]')"))
  assert.match(await js("document.querySelector('[data-mod-sources]').textContent"), /未观察到可识别来源.*无法证明/)
  assert.ok(await js("!document.querySelector('[data-storage-warnings]')"))
  await verifyRows([['载入 1', '耗时未确认', '入场未确认', '保存未确认', '其他世界', 'MOD 3 项 · 顺序未核对']])
  assert.match(await js("document.querySelector('.la-history article').textContent"), /进入世界 · 未确认/)
  await capture('sessions-unconfirmed')
  await click(panel + ' aside button:nth-of-type(3)')
  await until("document.querySelector('.la-history article h2')?.textContent === '旧版会话记录'")
  await verifyRows([])
  assert.ok(await js("!document.querySelector('[data-mod-sources]')"))
  assert.ok(await js("!document.querySelector('[data-session-loads]')"))
  assert.ok(await js("!document.querySelector('[data-vram]')"))
  assert.match(await js("document.querySelector('.la-history article').textContent"), /进入世界 · 有日志证据/)
  await capture('sessions-legacy')
  await click(panel + ' aside button:first-of-type')
  await verifyRows(twoLoads)
  await click('[data-field-open]')
  await until("document.querySelector('[data-review-step=reference]')?.textContent.includes('合成核查记录')")
  for (const [filename, contents] of records) assert.equal(fs.readFileSync(filename, 'utf8'), contents)
  assert.equal(fs.readdirSync(directory).length, records.size)
  return { loads: 2, orderMismatch: true, saveWarning: true, modSources: true, fieldReview: true, unconfirmed: true, legacy: true, malformedSkipped: true }
}
