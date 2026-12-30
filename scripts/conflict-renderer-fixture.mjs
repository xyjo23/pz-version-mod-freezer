// Standalone renderer fixture. No production entrypoint, preload, IPC or game files.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const output = mkdtempSync(path.join(tmpdir(), 'vault-conflict-'))
const profile = mkdtempSync(path.join(output, 'profile-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.commandLine.appendSwitch('disable-background-networking')
const scale = process.argv.includes('--scale')
if (scale) for (const flag of ['disable-renderer-backgrounding', 'disable-background-timer-throttling', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(flag)
let server

// This entire function runs in the sandbox. The only "applied" state is a new
// React prop in memory, and every preview and confirmation is recorded.
function mount(createElement, createRoot, ModWorkbench, scale) {
  const mod = (id, require = [], map = 0) => ({
    name: id, modId: id, catalogId: id, source: 'Local', workshopId: null, rootPath: 'synthetic/' + id,
    version: { selected: '42', variants: ['42'], minimum: null, maximum: null, resolutionIssue: null },
    dependencies: { require, incompatible: [], loadBefore: [], loadAfter: [] },
    content: { contentDigest: 'fixture-' + id, kindCounts: { map }, jars: 0, nativeBinaries: 0 }, flags: {}
  })
  const mods = [mod('Core'), mod('Engine', ['Core']), mod('Island', ['Core'], 4), mod('Camera', ['Engine']),
    mod('Dogs'), mod('Vehicles'), mod('Weapons'), mod('ZombieBuddy')]
  if (scale) for (let i = 0; i < 232; i++) {
    mods.push(mod('Test' + i, i % 4 === 0 ? ['Core'] : ['Engine', 'Test' + (i - i % 4)], i % 27 === 0 ? 2 : 0))
  }
  const qa = window.qa = {
    ids: mods.map(m => m.modId), copy: null, saveId: 'a'.repeat(64), checks: 0, previews: [], writes: [], errors: []
  }
  if (scale) for (let i = 0; i < 240; i++) mods.push(mod('Other' + i))
  window.addEventListener('error', e => qa.errors.push(e.message))
  window.addEventListener('unhandledrejection', e => qa.errors.push(String(e.reason)))
  const context = () => ({
    path: 'synthetic/Saves/Sandbox/Trial/mods.txt', kind: 'save', name: 'Trial', modIds: [...qa.ids],
    workshopIds: [], missingModIds: [], missingWorkshopIds: []
  })
  let ticket
  window.vault = {
    worlds: { list: async () => {
      qa.checks++
      return { worlds: [{ contextPath: context().path, mode: 'Sandbox', copy: qa.copy, saveId: qa.saveId,
        version: '42.23.0', buildId: '100', modCount: qa.ids.length }], warnings: [] }
    } },
    previewModLoadout: async (target, ids) => {
      if (target !== context().path) throw Error('Unexpected preview target')
      qa.previews.push([...ids])
      ticket = { target, ids: [...ids], token: 'preview-' + qa.previews.length }
      return { target: context(), status: 'different', requestedModIds: ids, orderedModIds: ids,
        addedModIds: ids.filter(id => !qa.ids.includes(id)), removedModIds: qa.ids.filter(id => !ids.includes(id)),
        autoAddedDependencies: [], blockers: [], warnings: [], canApply: true, previewToken: ticket.token }
    },
    applyModLoadout: async (target, ids, token) => {
      qa.writes.push([...ids])
      if (!ticket || target !== ticket.target || JSON.stringify(ids) !== JSON.stringify(ticket.ids) ||
        token !== ticket.token || qa.copy !== 'trial' || qa.saveId !== 'a'.repeat(64)) throw Error('Invalid confirmation')
      ticket = null
      qa.ids = [...ids]
      return { ok: true, message: '模拟成功' }
    }
  }
  const root = createRoot(document.getElementById('root'))
  let key = 0
  qa.render = () => root.render(createElement(ModWorkbench, {
    key: ++key, context: context(), snapshot: {
      source: 'Frozen', completeness: 'complete',
      game: { version: '42.23', buildId: '100', jarSha256: 'A'.repeat(64), status: 'verified' },
      mods: mods.map(m => ({ ...m, active: qa.ids.includes(m.modId) }))
    }, applied: async () => qa.render(), exit: () => qa.errors.push('exit'), search: () => qa.errors.push('search')
  }))
  qa.render()
}

async function run() {
  const page = '<!doctype html><html><head><meta charset="utf-8"></head><body style="overflow:auto;padding:12px">' +
    '<main id="root"></main><script type="module">' +
    'import { createElement } from "react"; import { createRoot } from "react-dom/client";' +
    'import "/src/styles.css"; import { ModWorkbench } from "/src/ModWorkbench.tsx";' +
    '(' + mount.toString() + ')(createElement, createRoot, ModWorkbench,' + scale + ')</script></body></html>'
  server = await createServer({
    configFile: false, root: path.resolve(import.meta.dirname, '../src/renderer'), cacheDir: path.join(output, 'vite'),
    plugins: [{ name: 'conflict-fixture', transformIndexHtml: { order: 'pre', handler: () => page } }, react()],
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false }, logLevel: 'error'
  })
  await server.listen()
  await app.whenReady()
  const url = server.resolvedUrls.local[0]
  const win = new BrowserWindow({
    width: scale ? 980 : 1100, height: scale ? 640 : 800, show: false, frame: false,
    webPreferences: { offscreen: scale, partition: 'conflict-fixture', sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false }
  })
  if (scale) {
    win.webContents.on('paint', () => {})
    win.webContents.setFrameRate(60)
  }
  const blocked = []
  win.webContents.session.webRequest.onBeforeRequest((request, callback) => {
    const cancel = !request.url.startsWith(url) && !request.url.startsWith(url.replace('http:', 'ws:')) && !request.url.startsWith('data:')
    if (cancel) blocked.push(request.url)
    callback({ cancel })
  })
  win.webContents.setWindowOpenHandler(() => { blocked.push('new-window'); return { action: 'deny' } })
  const js = code => win.webContents.executeJavaScript(code)
  const until = async predicate => {
    const start = Date.now()
    while (!await js(predicate)) {
      if (Date.now() - start > 15000) throw Error('Timeout ' + predicate + '\n' +
        await js('document.body.innerText.slice(0,1500) + JSON.stringify(window.qa?.errors)'))
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  }
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    await until(el(selector) + '?.getClientRects().length && !' + el(selector) + '.matches(":disabled")')
    await js(el(selector) + '.click()')
  }
  const tab = id => click('[data-conflict-tab="' + id + '"]')
  const note = value => js('(() => { const input = document.querySelector("[aria-label=排查依据]");' +
    'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,' + JSON.stringify(value) + ');' +
    'input.dispatchEvent(new Event("input", { bubbles: true })) })()')
  const open = () => click('[data-conflicts-open][aria-expanded=false]')
  const stage = () => click('[data-conflict-draft]')
  const preview = () => click('.mod-loadout-actions .primary')
  const confirm = () => click('.mod-loadout-preview .migration-execute')
  const order = () => js('[...document.querySelectorAll("[data-world-order] li")].map(el => el.dataset.modId)')
  const rejected = () => until(el('.profile-message.error') + '?.textContent.includes("试运行副本")')
  const original = ['Core', 'Engine', 'Island', 'Camera', 'Dogs', 'Vehicles', 'Weapons', 'ZombieBuddy']
  const a = ['Core', 'Engine', 'Island', 'Camera', 'Dogs', 'ZombieBuddy']
  const b = ['Core', 'Engine', 'Island', 'Vehicles', 'Weapons', 'ZombieBuddy']

  await win.loadURL(url)
  if (scale) {
    await until('document.querySelectorAll("[data-world-order] li").length === 240 && document.querySelectorAll(".mw-list article").length === 240')
    const initial = await order()
    const bench = async (name, count, action) => {
      const result = await js(`(async () => {
        const run = ${action}
        const frame = () => new Promise(requestAnimationFrame)
        const spans = []
        let last = await frame()
        for (let i = 0; i < ${count}; i++) {
          run(i)
          const next = await frame()
          spans.push(next - last)
          last = next
        }
        spans.sort((a, b) => a - b)
        return { ms: Math.round(spans.reduce((a,b) => a+b)), p95: Math.round(spans[Math.floor(spans.length * .95)]),
          over50: spans.filter(n => n > 50).length }
      })()`)
      console.log(name, count, JSON.stringify(result))
    }
    await js(`(() => {
      const rows = document.querySelectorAll('[data-world-order] li')
      const dataTransfer = new DataTransfer()
      for (const [i, type] of [[4,'dragstart'],[5,'dragover'],[5,'drop'],[4,'dragend']]) {
        rows[i].dispatchEvent(new DragEvent(type, { bubbles:true, cancelable:true, dataTransfer }))
      }
      return true
    })()`)
    await until("document.querySelector('[data-position=\"6\"]').dataset.modId === 'Dogs'")
    await click('[aria-label="撤销上一步"]')
    await until("document.querySelector('[data-position=\"5\"]').dataset.modId === 'Dogs'")
    await click('[aria-label="重做"]')
    await until("document.querySelector('[data-position=\"6\"]').dataset.modId === 'Dogs'")
    await click('[aria-label="撤销上一步"]')
    await until("document.querySelector('[data-position=\"5\"]').dataset.modId === 'Dogs'")
    await bench('sort', 40, i => document.querySelector('[data-mod-id=Dogs]').dispatchEvent(new KeyboardEvent('keydown', {
      key: i % 2 ? 'ArrowUp' : 'ArrowDown', altKey: true, bubbles: true, cancelable: true
    })))
    await until("document.activeElement?.dataset.position === '5' && document.activeElement?.dataset.modId === 'Dogs'")
    assert.deepEqual(await order(), initial)
    await bench('filter', 32, i => {
      const left = i % 4 < 2
      const input = document.querySelector(left ? '.mw-available input' : '.world-order input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, i % 2 ? '' : (left ? 'other2' : 'test2'))
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const rows = document.querySelectorAll(left ? '.mw-list article' : '.world-order li')
      const visible = [...rows].filter(row => row.getClientRects().length)
      if (visible.length !== (i % 2 ? 240 : left ? 51 : 43)) throw Error('Filtering ' + i + ': ' + visible.length)
    })
    await open()
    await tab('a')
    await stage()
    await until(el('[data-conflicts] [role=alert]') + '?.textContent.includes("试运行副本")')
    assert.deepEqual(await order(), initial)
    await js("qa.copy = 'trial'")
    await stage()
    await until('document.querySelectorAll("[data-world-order] li").length < 240')
    const trial = await order()
    assert.deepEqual(await js('qa.writes'), [])
    await preview()
    await confirm()
    await until('qa.writes.length === 1')
    assert.deepEqual(await js('qa.writes[0]'), trial)
    assert.deepEqual(await js('qa.errors'), [])
    assert.deepEqual(blocked, [])
    console.log('WORKBENCH_SCALE_PASS', initial.length, trial.length)
    return
  }
  await open()
  await until(el('[data-conflict-tab=fixed]') + '?.textContent.includes("4")')
  assert.deepEqual(await order(), original)
  await note('合组在进入城区后闪退')
  await click('[data-observe=reproduced]')
  await until(el('[data-conflict-tab=all]') + '.textContent.includes("已复现")')
  await click('[data-conflicts] details:has(.cr-list) > summary')
  await click('.cr-list label:nth-child(4) input')
  await click('.cr-list label:nth-child(7) input')
  await note('Camera 和 Weapons 同时启用时出现')
  await click('[data-conflict-mark]')
  await until(el('[data-conflicts]') + '.textContent.includes("疑似组合 · 2 项")')
  await click('[data-conflict-undo]')
  await until('!' + el('[data-conflicts]') + '.textContent.includes("疑似组合 · 2 项")')

  // An ordinary world is blocked even if the mock preview would allow it.
  await tab('a')
  await stage()
  await until(el('[data-conflicts] [role=alert]') + '?.textContent.includes("试运行副本")')
  assert.deepEqual(await order(), original)
  await js("qa.copy = 'trial'")
  await stage()
  await until('Object.keys(localStorage).some(k => k.startsWith("vault.mods.draft.") && JSON.parse(localStorage[k]).trialId === qa.saveId)')
  assert.deepEqual(await order(), a)
  assert.deepEqual(await js('qa.ids'), original)
  await js('qa.render()')
  await until(el('.mod-loadout-copy') + '?.textContent.includes("已恢复本地草稿")')
  assert.deepEqual(await order(), a)
  await js("qa.saveId = 'b'.repeat(64)")
  await preview()
  await rejected()
  assert.deepEqual(await js('qa.previews'), [])
  await js("qa.saveId = 'a'.repeat(64)")
  await preview()
  await until('!!' + el('.migration-execute'))
  await js("qa.copy = 'restore'")
  await confirm()
  await rejected()
  assert.deepEqual(await js('qa.writes'), [])
  await js("qa.copy = 'trial'")
  await preview()
  await confirm()
  await open()
  await tab('a')
  await note('A 组重走同一路线未复现')
  await click('[data-observe=clean]')
  await tab('b')
  await stage()
  await until('!!' + el('[data-conflicts] [role=status]'))
  assert.deepEqual(await order(), b)
  await preview()
  await confirm()
  await open()
  await tab('b')
  await note('B 组重走同一路线未复现')
  await click('[data-observe=clean]')
  await until(el('[data-conflicts] .cr-warning') + '?.textContent.includes("跨组组合")')
  await js(el('[data-conflicts]') + '.scrollIntoView({ block: "start" })')
  assert.equal(await js(el('[data-conflicts]') + '.scrollWidth <= ' + el('[data-conflicts]') + '.clientWidth + 1'), true)
  // Request a paint in the hidden Electron window before capturing it.
  await win.capturePage()
  await new Promise(resolve => setTimeout(resolve, 300))
  await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  writeFileSync(path.join(output, 'cross-group.png'), (await win.capturePage()).toPNG())
  await tab('base')
  await stage()
  await until('!!' + el('[data-conflicts] [role=status]'))
  assert.deepEqual(await order(), original)
  assert.deepEqual(await js('qa.ids'), b)
  assert.deepEqual(await js('qa.previews'), [a, a, b])
  assert.deepEqual(await js('qa.writes'), [a, b])
  assert.deepEqual(await js('qa.errors'), [])
  assert.deepEqual(blocked, [])
  console.log('CONFLICT_RENDERER_PASS', output)
}

run().then(() => 0, error => { console.error(error); return 1 }).then(async code => {
  await server?.close()
  app.exit(code)
})
