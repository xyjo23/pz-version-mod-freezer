// Renderer-only smoke. This window has no preload. Vite and the preview API
// use isolated data, and the session rejects requests outside the local server.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import { exerciseNexus } from './nexus-download-fixture.mjs'

const output = mkdtempSync(path.join(tmpdir(), 'vault-download-queue-'))
app.setPath('userData', mkdtempSync(path.join(output, 'profile-')))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
let server

function installMocks() {
  const task = (id, status, source = 'GitHub', more = {}) => ({
    id, name: 'Riverside-' + id + '.zip', status, source, version: 'v3',
    repository: 'QA/Riverside', repositoryId: '770', assetId: id,
    received: 0, total: 67108864, sha256: null, createdAt: '2026-01-01T00:00:00Z',
    error: status === 'failed' ? '模拟传输中断' : null, ...more
  })
  const rows = [
    task('10', 'downloading'), task('11', 'failed'), task('12', 'failed'),
    task('13', 'paused'), task('14', 'failed', 'Nexus', { repository: 'projectzomboid' }),
    task('15', 'failed', 'Local', { repository: undefined, repositoryId: undefined, assetId: undefined }),
    task('16', 'completed', 'GitHub', { received: 67108864, sha256: 'A'.repeat(64) }),
    task('17', 'failed', 'GitHub', { name: 'Town.zip', repository: 'QA/Town', repositoryId: '780' })
  ]
  const projects = Array.from({ length: 22 }, (_, i) => ({
    id: 'row-' + i, workshopId: String(10000 + i), source: 'Steam', title: '示例工坊项目 ' + (i + 1),
    detail: '本机工坊样本', page: '', canDownload: false,
    workshopManifest: i === 21 ? undefined : String(20000 + i), workshopInstalledTime: 1750000000,
    workshopState: i === 21 ? 'details-only' : i === 0 ? 'needs-update' : 'installed'
  }))
  const qa = window.qa = { controls: [], scans: [], checks: [], details: [], unexpected: [], rows, failOnce: true }
  const api = window.vault.downloads
  for (const name of ['open', 'start', 'importZip', 'nexusLink', 'workshopBrowse', 'workshopRefresh']) {
    api[name] = async () => { qa.unexpected.push(name); throw Error('unexpected action') }
  }
  api.list = async () => {
    if (rows[0].status === 'downloading') rows[0].received += 131072
    return structuredClone(rows)
  }
  api.control = async (id, command) => {
    qa.controls.push([id, command])
    const row = rows.find(item => item.id === id)
    if (!row || row.status !== 'failed' || command !== 'retry' || row.source !== 'GitHub') throw Error('unexpected retry')
    row.status = 'queued'
    row.error = null
    return { ...row }
  }
  api.workshop = async all => { qa.scans.push(all); return structuredClone(projects) }
  qa.protection = []
  window.vault.updateSafety = async id => {
    if (id !== 'row-0') throw Error('unknown project')
    return { workshopId: '10000', manifest: '20000', latest: '20005', modIds: ['Lib'],
      incomplete: ['未登记的版本'], versions: [{ target: 'QA-A', name: '测试版', version: '42', reasons: ['间接引用 Lib'] }] }
  }
  window.vault.worlds.list = async () => ({ worlds: [
    { key: 'a', revision: 'r', target: 'QA-A', mode: 'Sandbox', name: '副本', versionName: '测试版', modCount: 2 },
    { key: 'b', revision: 'r', target: 'QA-B', mode: 'Sandbox', name: '其他世界', versionName: '测试版', modCount: 1 }
  ], warnings: [] })
  window.vault.worldSnapshots.list = async () => ({ records: [
    { id: 'saved', label: '旧环境', createdAt: '2025-09-01T00:00:00Z', modIds: ['Lib', 'Old'] }
  ], warnings: [] })
  window.vault.worldSnapshots.preview = async request => {
    qa.protection.push(request)
    return { ...request, token: request.action + '-qa', version: '42', sourcePath: '副本', targetPath: '新目录',
      modIds: ['Lib', 'New'], warnings: [], changes: [], files: 4, bytes: 10240, available: 2000000 }
  }
  window.vault.worldSnapshots.apply = async token => {
    qa.protection.push(token)
    return { message: '已完成模拟', path: '新目录', snapshotId: token === 'capture-qa' ? 'next' : undefined }
  }
  api.workshopUpdates = async ids => {
    qa.checks.push([...ids])
    if (qa.failOnce && ids.includes('row-20')) { qa.failOnce = false; throw Error('offline') }
    if (qa.hold) await new Promise(resolve => { qa.release = resolve })
    return ids.map(entryId => ({
      entryId, status: entryId === 'row-1' || entryId === 'row-20' ? 'changed' : 'same',
      reason: '模拟公开版本对比', updated: 1750200000
    }))
  }
  api.search = async (platform, id) => {
    qa.details.push([platform, id])
    return projects.filter(item => item.workshopId === id)
  }
  qa.set = (label, value) => {
    const control = document.querySelector('[aria-label="' + label + '"]')
    const input = control.tagName === 'INPUT'
    const prototype = input ? HTMLInputElement.prototype : HTMLSelectElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, value)
    control.dispatchEvent(new Event(input ? 'input' : 'change', { bubbles: true }))
  }
}

async function run() {
  server = await createServer({
    configFile: false, plugins: [react()], root: path.resolve(import.meta.dirname, '../src/renderer'),
    cacheDir: path.join(output, 'vite'), server: { host: '127.0.0.1', port: 0, watch: null, hmr: false }, logLevel: 'error'
  })
  await server.listen()
  await app.whenReady()
  const url = server.resolvedUrls.local[0]
  const win = new BrowserWindow({
    width: 1440, height: 900, frame: false, show: false,
    webPreferences: { partition: 'queue-preview', backgroundThrottling: false, sandbox: true, nodeIntegration: false }
  })
  const blocked = []
  win.webContents.session.webRequest.onBeforeRequest((request, callback) => {
    const cancel = !request.url.startsWith(url) && !request.url.startsWith(url.replace('http:', 'ws:')) && !request.url.startsWith('data:')
    if (cancel) blocked.push(new URL(request.url).origin)
    callback({ cancel })
  })
  win.webContents.setWindowOpenHandler(() => { blocked.push('new-window'); return { action: 'deny' } })
  const js = code => win.webContents.executeJavaScript(code)
  const until = async predicate => {
    const start = Date.now()
    while (!await js(predicate)) {
      if (Date.now() - start > 15000) throw Error('Timeout ' + predicate + '\n' + await js('document.body.innerText.slice(0,1800)'))
      await wait(50)
    }
  }
  const one = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const count = (selector, n) => until('document.querySelectorAll(' + JSON.stringify(selector) + ').length === ' + n)
  const click = async selector => {
    await until('!!' + one(selector) + ' && !' + one(selector) + '.disabled')
    await js(one(selector) + '.click()')
  }
  const press = id => click('[data-download="' + id + '"]')
  const capture = async (selector, label) => {
    await js(one(selector) + '.scrollIntoView({ block: "start", behavior: "instant" })')
    await wait(350)
    await win.capturePage()
    await wait(60)
    writeFileSync(path.join(output, label + '.png'), (await win.capturePage()).toPNG())
    assert.equal(await js("Array.from(document.querySelectorAll('.dl-queue-filter, [data-queue-id], .ws-updates, [data-update-state], .dl-nexus, .dl-nexus-steps, .dl-nexus-file')).every(e => e.scrollWidth <= e.clientWidth + 1)"), true)
  }

  await win.loadURL(url + '?view=downloads')
  await until("!!document.querySelector('[data-download=queue-filters]')")
  await js('(' + installMocks.toString() + ')()')
  await press('refresh-queue')
  await count('[data-queue-id]', 8)
  await until("document.querySelector('[data-download=rate]')?.textContent.includes('约剩')")
  await capture('[data-download=queue-filters]', 'queue-active')
  await js("qa.rows[0].status = 'paused'")
  await count('[data-download=rate]', 0)
  await js("qa.set('筛选下载任务', 'riverside V3')")
  await count('[data-queue-id]', 7)
  await js("qa.set('任务状态', 'failed')")
  await count('[data-queue-id]', 4)
  await js("qa.set('任务来源', 'GitHub')")
  await count('[data-queue-id]', 2)
  await press('retry-batch')
  await count('[data-download=retry-plan] li', 2)
  await press('cancel-retry')
  await count('[data-download=retry-plan]', 0)
  assert.deepEqual(await js('qa.controls'), [])
  await press('retry-batch')
  await js("qa.rows[1].status = 'paused'")
  await press('confirm-retry')
  await until("document.querySelector('.dl-target [role=alert]')?.textContent.includes('任务已变化')")
  assert.deepEqual(await js('qa.controls'), [])
  await js("qa.rows[1].status = 'failed'")
  await press('refresh-queue')
  await press('retry-batch')
  win.setSize(980, 640)
  await capture('[data-download=queue-filters]', 'queue-retry')
  await press('confirm-retry')
  await count('[data-queue-id] .dl-status.queued', 2)
  assert.deepEqual(await js('qa.controls'), [['11', 'retry'], ['12', 'retry']])
  await press('clear-queue')
  await js("qa.set('筛选下载任务', 'aaaaaaaaaa')")
  await count('[data-queue-id]', 1)
  await count('[data-queue-id="16"] .dl-status.completed', 1)
  await press('clear-queue')
  await count('[data-queue-id]', 8)
  assert.deepEqual(await js('qa.scans'), [])
  await click('.ws-updates > summary')
  await count('[data-update-state]', 22)
  assert.deepEqual(await js('qa.scans'), [true])
  assert.deepEqual(await js('qa.checks'), [])
  await count('[data-update-state="changed"]', 1)
  await click('[data-update-protect="10000"]')
  await count('[data-protect-world] option', 1)
  await count('[data-protect-history] option', 1)
  await click('[data-protect-preview="capture"]')
  await count('[data-protect-apply]:disabled', 1)
  assert.match(await js("document.querySelector('[data-protect-plan]').textContent"), /新增 New，移除 Old/)
  await capture('[data-protect]', 'updates-safety')
  await click('[data-protect-confirm]')
  await click('[data-protect-apply]')
  await count('[data-protect-history] option', 1)
  await click('[data-protect-preview="restore"]')
  await count('[data-protect-apply]:disabled', 1)
  await click('[data-protect-confirm]')
  await click('[data-protect-apply]')
  await until('qa.protection.length === 4')
  assert.deepEqual(await js('qa.protection'), [
    { action: 'capture', ref: { key: 'a', revision: 'r' }, label: '工坊 #10000 · 更新前 · 清单 20000' },
    'capture-qa', { action: 'restore', id: 'saved', label: '工坊 #10000 · 回退副本' }, 'restore-qa'
  ])
  await click('[data-protect-close]')
  await press('updates-online')
  await count('.ws-updates [role=alert]', 1)
  const first = Array.from({ length: 20 }, (_, i) => 'row-' + i)
  assert.deepEqual(await js('qa.checks'), [first, ['row-20']])
  await count('[data-update-state="same"]', 18)
  await capture('.ws-updates', 'updates-interrupted')
  await press('updates-online')
  await count('.ws-updates [role=alert]', 0)
  await count('[data-update-state="changed"]', 3)
  assert.deepEqual(await js('qa.checks'), [first, ['row-20'], ['row-20']])
  for (const [status, length] of [['same', 18], ['unknown', 1], ['changed', 3]]) {
    await click('[data-update-filter="' + status + '"]')
    await count('[data-update-state]', length)
    await count('[data-update-state="' + status + '"]', length)
  }
  await capture('.ws-updates', 'updates-filtered')
  await press('updates-local')
  await count('[data-update-state]', 22)
  await count('[data-update-state="changed"]', 1)
  assert.deepEqual(await js('qa.scans'), [true, true])
  await js('qa.hold = true')
  await press('updates-online')
  await until('typeof qa.release === "function"')
  await press('updates-stop')
  await js('qa.release()')
  await wait(120)
  await count('[data-update-state="changed"]', 1)
  assert.deepEqual(await js('qa.checks'), [first, ['row-20'], ['row-20'], first])
  await click('[data-update-state=changed] button')
  await until("document.querySelector('.dl-result b')?.textContent.includes('示例工坊项目 1')")
  assert.deepEqual(await js('qa.details'), [['Steam', '10000']])
  assert.deepEqual(await js('qa.unexpected'), [])
  await exerciseNexus({ js, until, count, press, click, capture })
  // All account requests remain in the renderer fixture. Never open a browser,
  // read a real key, or use the system clipboard.
  await js(`(() => {
    const api = window.vault.downloads
    const state = window.accountQA = { opens: 0, checks: 0, tier: 'unconfigured', mode: 'hold' }
    api.openNexusKeys = async (...args) => { if (args.length) throw Error('unexpected parameter'); state.opens++ }
    api.nexusStatus = async () => state.tier
    api.connectNexus = async value => {
      if (value !== 'sample') throw Error('invalid fixture')
      if (state.mode === 'hold') await new Promise((_, reject) => { state.cancel = reject })
      state.tier = 'standard'
      return state.tier
    }
    api.cancelNexusCheck = async () => state.cancel(Error('已取消'))
    api.recheckNexus = async () => {
      state.checks++
      if (state.mode === 'hold') await new Promise((_, reject) => { state.cancel = reject })
      if (state.mode === 'rate') throw Error('模拟请求额度限制')
      state.tier = state.mode
      if (state.tier === 'unconfigured') throw Error('模拟授权失效')
      return state.tier
    }
  })()`)
  await click('[data-source=Nexus]')
  if (!await js("document.querySelector('.dl-nexus details').open")) await click('.dl-nexus details > summary')
  await press('nexus-keys')
  await until('accountQA.opens === 1')
  await capture('[data-download=nexus]', 'nexus-personal-key')
  await js("document.querySelector('.dl-nexus input').value='sample'")
  await press('nexus-connect')
  await count('[data-download=nexus-cancel-check]', 1)
  assert.equal(await js("document.querySelector('.dl-nexus input').value"), '')
  await press('nexus-cancel-check')
  await count('[data-download=nexus-cancel-check]', 0)
  assert.equal(await js('accountQA.tier'), 'unconfigured')
  await js("accountQA.mode = 'standard'; document.querySelector('.dl-nexus input').value='sample'")
  await press('nexus-connect')
  await count('[data-download=nexus-review]', 1)
  await js("accountQA.mode = 'hold'")
  await press('nexus-review')
  await press('nexus-cancel-check')
  await count('[data-download=nexus-cancel-check]', 0)
  assert.equal(await js('accountQA.tier'), 'standard')
  await js("accountQA.mode = 'rate'")
  await press('nexus-review')
  await until("document.querySelector('.dl-target [role=alert]')?.textContent.includes('额度')")
  await count('[data-download=nexus-review]', 1)
  await js("accountQA.mode = 'premium'")
  await press('nexus-review')
  await until("document.querySelector('.dl-nexus').textContent.includes('Nexus Premium')")
  await capture('[data-download=nexus]', 'nexus-personal-refresh')
  await js("accountQA.mode = 'standard'")
  await press('nexus-review')
  await until("document.querySelector('.dl-nexus').textContent.includes('普通账号')")
  await js("accountQA.mode = 'unconfigured'")
  await press('nexus-review')
  await count('[data-download=nexus-review]', 0)
  assert.equal(await js('accountQA.checks'), 5)
  console.log('NEXUS_PERSONAL_ACCOUNT_RENDERER_PASS')
  assert.deepEqual(blocked, [])
  console.log('DOWNLOAD_QUEUE_UPDATES_RENDERER_PASS', output)
}

run().then(() => 0, err => { console.error(err); return 1 }).then(async code => {
  await server?.close()
  app.exit(code)
})
