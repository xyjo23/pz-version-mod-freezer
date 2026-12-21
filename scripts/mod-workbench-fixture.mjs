// Standalone renderer only. No preload, filesystem-backed game data or network services.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

const project = path.resolve(import.meta.dirname, '..')
const output = path.join(project, '.qa', 'mod-workbench')
mkdirSync(output, { recursive: true })
app.setPath('userData', mkdtempSync(path.join(output, 'user-')))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
let server
async function run() {
  server = await createServer({
    configFile: false,
    root: path.join(project, 'src', 'renderer'),
    cacheDir: path.join(output, 'vite'),
    plugins: [react()],
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false }, logLevel: 'error'
  })
  await server.listen()
  await app.whenReady()
  const win = new BrowserWindow({
    width: 1440, height: 900, frame: false, show: false,
    webPreferences: { partition: 'mod-workbench-preview', backgroundThrottling: false }
  })
  const url = server.resolvedUrls.local[0]
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith(url) && !details.url.startsWith('data:') })
  })
  const js = code => win.webContents.executeJavaScript(code)
  const until = async predicate => {
    const start = Date.now()
    while (!(await js(predicate))) {
      if (Date.now() - start > 15000) throw new Error('Timed out waiting for ' + predicate + '\n' + await js('document.body.innerText.slice(0,1600)'))
      await wait(40)
    }
  }
  const click = async selector => {
    const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await until(el + ' && !' + el + '.disabled')
    await js(el + '.click()')
  }
  const capture = async name => {
    await js(`document.getAnimations().forEach(animation => {
      if (animation.effect?.getTiming().iterations !== Infinity) animation.finish()
    })`)
    await wait(200)
    await win.capturePage()
    await wait(90)
    const image = await win.capturePage()
    writeFileSync(path.join(output, name + '.png'), image.toPNG())
  }
  await win.loadURL(url + '?view=mods')
  await until("document.querySelector('.mod-center-row')")
  await js(`(async () => {
    const vault = window.vault
    const center = await vault.loadModCenter()
    if (center.catalogDigest !== 'F'.repeat(64)) throw new Error('Expected renderer sample')
    window.calls = []
    window.localScans = []
    vault.downloads.workshop = async includeIncomplete => {
      window.localScans.push(includeIncomplete)
      return [
        { id: 'one', workshopId: '10010', modIds: ['Missing.Library'], title: 'Candidate' },
        { id: 'two', workshopId: '10020', modIds: ['Missing.Library.Alt'], title: 'Unrelated' }
      ]
    }
    vault.applyModLoadout = async (...args) => {
      window.calls.push(args)
      return { ok: true, message: '模拟应用成功' }
    }
    for (const [modId, name, incompatible] of [
        ['bicycle', '自行车扩展', ['CommonSense']], ['rain', 'Rain Collector', []],
        ['window', 'Window Repair', []], ['wood', 'Forest Trails', []]
    ]) {
      const sample = structuredClone(center.mods[2])
      Object.assign(sample, { name, modId, catalogId: modId })
      Object.assign(sample.dependencies, { require: [], missingRequired: [], incompatible })
      center.mods.push(sample)
    }
    for (const [name, catalogId, required] of [['Country Roads', 'roads-a', 'wood'], ['Country Roads II', 'roads-b', 'rain']]) {
      const sample = structuredClone(center.mods[2])
      Object.assign(sample, { name, modId: 'Roads', catalogId, rootPath: 'sample/' + catalogId })
      sample.flags.duplicateModId = true
      Object.assign(sample.dependencies, { require: [required], missingRequired: [] })
      center.mods.push(sample)
    }
  })()`)
  await click('.mod-loadout-bar .primary')
  await until("document.querySelector('.mw-toolbar .repair')")
  await click('.mw-toolbar .repair')
  const order = () => js("[...document.querySelectorAll('[data-world-order] li')].map(el=>el.dataset.modId)")
  assert.deepEqual(await order(), ['modoptions', 'CommonSense'])
  await click('[aria-label="启用 自行车扩展"]')
  await click('.mw-toolbar .blocked')
  await until("document.querySelector('[data-issue=conflict]')")
  await capture('conflict-dark')
  await click('[aria-label="撤销上一步"]')
  await until("document.querySelector('.mw-toolbar .clear')")
  await click('[aria-label="重做"]')
  await until("document.querySelector('[data-issue=conflict]')")
  await click('[aria-label="停用 bicycle"]')
  await click('[aria-label="启用 Country Roads"]')
  await until("document.querySelector('[data-issue=dependency]')?.innerText.includes('wood')")
  await click('.mw-sources input:not(:checked)')
  await until("document.querySelector('[data-issue=dependency]')?.innerText.includes('rain')")
  assert.equal(await js("!!document.querySelector('[data-issue=duplicate]')"), true)
  await capture('duplicate')
  // The renderer's deliberately permissive preview cannot authorize an ambiguous source.
  await click('.mod-loadout-bar .primary')
  await until("document.querySelector('.profile-message.error')?.innerText.includes('重复来源')")
  assert.equal(await js("!!document.querySelector('.migration-execute:enabled')"), false)
  await click('[aria-label="停用 Roads"]')
  await click('[aria-label="启用 幸存者工具扩展"]')
  await until("document.querySelector('[data-issue=missing]')?.innerText.includes('10010')")
  assert.equal(await js("document.querySelector('[data-issue=missing]').innerText.includes('10020')"), false)
  assert.deepEqual(await js('window.localScans'), [false])
  await capture('missing')
  await click('[data-issue=missing] .mw-remedies > button:first-child')
  await until("document.querySelector('.dl-form input')?.value === 'Missing.Library'")
  await click('[data-nav=mods]')
  await until("document.querySelector('.mod-loadout-bar .primary')?.innerText.includes('继续')")
  await click('.mod-loadout-bar .primary')
  assert.deepEqual(await order(), ['modoptions', 'CommonSense', 'SurvivorTools'])
  await click('[aria-label="停用 SurvivorTools"]')
  await click('.mod-loadout-bar .primary')
  await until("document.querySelector('.mod-loadout-preview .mw-diff tbody')?.children.length === 2")
  await capture('diff')
  assert.deepEqual(await js('window.calls'), [])
  await js(`(() => {
    const rows = document.querySelectorAll('[data-world-order] li')
    const dataTransfer = new DataTransfer()
    for (const [i, type] of [[1,'dragstart'],[0,'dragover'],[0,'drop'],[1,'dragend']])
      rows[i].dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer}))
  })()`)
  await until("!document.querySelector('.mod-loadout-preview')")
  assert.deepEqual(await order(), ['CommonSense', 'modoptions'])
  win.setSize(980, 680)
  await js("document.documentElement.dataset.theme='light'")
  await wait(300)
  await capture('narrow-light')
  assert.equal(await js("document.querySelector('.mod-workbench').scrollWidth > document.querySelector('.mod-workbench').clientWidth"), false)
  await click('.mw-toolbar .repair')
  await click('.mod-loadout-bar .primary')
  await click('.mod-loadout-preview .migration-execute')
  await until("document.querySelector('.profile-message.success')")
  const calls = await js('window.calls')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][1], ['modoptions','CommonSense'])
  assert.equal(calls[0][2], '8'.repeat(64))
  assert.equal(await js("Object.keys(localStorage).some(key=>key.startsWith('vault.mods.draft.'))"), false)
  console.log('MOD_WORKBENCH_PREVIEW_PASS', output)
}
run().then(async () => { await server.close(); app.exit(0) }, async error => {
  console.error(error)
  await server?.close()
  app.exit(1)
})
