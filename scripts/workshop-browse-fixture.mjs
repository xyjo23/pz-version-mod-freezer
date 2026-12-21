// Renderer smoke only. No preload, no real downloads, no real game/Steam directory, no external URLs.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const output = mkdtempSync(path.join(tmpdir(), 'vault-workshop-ui-'))
app.setPath('userData', mkdtempSync(path.join(output, 'profile-')))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
let server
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
    webPreferences: { partition: 'workshop-preview', backgroundThrottling: false }
  })
  const blocked = []
  win.webContents.session.webRequest.onBeforeRequest((request, callback) => {
    const cancel = !request.url.startsWith(url) && !request.url.startsWith(url.replace('http:', 'ws:')) && !request.url.startsWith('data:')
    if (cancel) blocked.push(new URL(request.url).origin)
    callback({ cancel })
  })
  const js = code => win.webContents.executeJavaScript(code)
  const until = async predicate => {
    const start = Date.now()
    while (!await js(predicate)) {
      if (Date.now() - start > 15000) throw Error('Timeout ' + predicate + '\n' + await js('document.body.innerText.slice(0,1200)'))
      await wait(50)
    }
  }
  const click = async control => {
    const selector = 'document.querySelector(' + JSON.stringify('[data-download="' + control + '"]:enabled') + ')'
    await until('!!' + selector)
    await js(selector + '.click()')
  }
  const capture = async label => {
    await wait(400)
    await win.capturePage()
    await wait(80)
    writeFileSync(path.join(output, label + '.png'), (await win.capturePage()).toPNG())
    assert.equal(await js("Array.from(document.querySelectorAll('.dl-browser,.dl-workshop-list,.dl-result')).every(e=>e.scrollWidth <= e.clientWidth + 1)"), true)
  }
  await win.loadURL(url + '?view=downloads')
  await until("!!document.querySelector('[data-download=workshop-filters]')")
  await js(`(() => {
    const vault = window.vault.downloads
    window.record = { browse: [], open: [], details: [], covers: [] }
    window.query = (value) => {
      const input = document.querySelector('.dl-form input[type=search]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const entry = id => ({
      id: 'result-' + id, workshopId: id, title: '模拟项目 · ' + id, source: 'Steam',
      page: 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + id,
      detail: '工坊号 ' + id + ' · Steam 公开列表', canDownload: false,
      workshopPreview: {
        author: '示例作者', summary: '此处为模拟项目的说明。'.repeat(16), tags: ['Build 42', 'Map', 'Building'],
        subscribers: 46578, updated: 1750000000, cover: true
      }
    })
    vault.workshopBrowse = async request => {
      window.record.browse.push(request)
      const official = { ...entry('0'), id: 'official', workshopId: undefined }
      if (request.query === 'offline') return { items: [], official, warning: '模拟网络异常', page: 1 }
      return { items: Array.from({ length: 15 }, (_, i) => entry(String(request.page * 100 + i))),
        page: request.page, pages: 2, total: 30, official }
    }
    vault.open = async id => { window.record.open.push(id); if (window.decline) return false }
    vault.workshopCover = async id => {
      window.record.covers.push(id)
      return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    }
    vault.workshopRefresh = async id => ({ ...entry(id.slice(-3)), id, workshopState: 'installed' })
    vault.search = async (source, id) => {
      window.record.details.push([source, id])
      return [{ ...entry(id), id: 'checked-' + id, title: '已核对项目 ' + id, workshopVerified: true, workshopState: 'installed' }]
    }
    window.query('Riverside')
    for (const [index, value] of ['Build 42', 'Map', 'lastupdated'].entries()) {
      const select = document.querySelectorAll('.dl-workshop-filters select')[index]
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
  })()`)
  assert.deepEqual(await js('window.record.browse'), [])
  await click('search')
  await until("!!document.querySelector('.dl-workshop-cover img')?.naturalWidth")
  assert.deepEqual(await js('window.record.browse'), [{ query: 'Riverside', category: 'Map', sort: 'lastupdated', build: 'Build 42', page: 1 }])
  assert.equal(await js('window.record.covers.length < 15'), true)
  await capture('workshop')
  await click('workshop-next')
  await until("document.querySelector('.dl-result b')?.innerText.includes('200')")
  await click('recheck')
  await until("document.querySelector('.dl-result b')?.innerText.includes('已核对项目 200')")
  assert.equal(await js("document.querySelectorAll('.dl-result').length"), 15)
  assert.deepEqual(await js('window.record.details'), [['Steam', '200']])
  assert.equal(await js("document.querySelector('[data-download=workshop-next]').disabled"), true)
  await js("window.decline = true; document.querySelector('.dl-result .dl-actions .la-link').click()")
  await until("window.record.open.length === 1 && !!document.querySelector('[data-download=search]:enabled')")
  assert.equal(await js("!!document.querySelector('[data-download=tracking]')"), false)
  await js("window.decline = false; window.record.open = []")
  await js("document.querySelector('.dl-result .dl-actions .la-link').click()")
  await until("!!document.querySelector('[data-download=tracking]')")
  assert.deepEqual(await js('window.record.open'), ['checked-200'])
  await click('stop-tracking')
  win.setSize(980, 640)
  await capture('workshop-compact')
  await js("window.query('offline')")
  await click('search')
  await until("document.querySelector('.dl-workshop-nav')?.innerText.includes('模拟网络异常')")
  await click('workshop-official')
  assert.deepEqual(await js('window.record.open'), ['checked-200', 'official'])
  await js("window.query('')")
  await click('workshop')
  await until("!!document.querySelector('[data-download=migrate-workshop]')")
  await js("window.query('123')")
  await click('search')
  await until("document.querySelector('.dl-result b')?.innerText.includes('已核对项目 123')")
  assert.deepEqual(await js('window.record.details'), [['Steam', '200'], ['Steam', '123']])
  assert.equal(await js('window.record.browse.length'), 3)
  assert.deepEqual(blocked, [])
  console.log('WORKSHOP_RENDERER_PASS', output)
}
run().then(() => 0, err => { console.error(err); return 1 }).then(async code => {
  await server?.close()
  app.exit(code)
})
