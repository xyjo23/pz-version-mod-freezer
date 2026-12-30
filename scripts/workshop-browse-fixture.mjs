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
    assert.equal(await js("Array.from(document.querySelectorAll('.dl-browser,.dl-workshop-list,.dl-result,.dl-req-panel,.dl-req-item')).every(e=>e.scrollWidth <= e.clientWidth + 1)"), true)
  }
  await win.loadURL(url + '?view=downloads')
  await until("!!document.querySelector('[data-download=workshop-filters]')")
  await js(`(() => {
    const vault = window.vault.downloads
    window.record = { browse: [], open: [], details: [], covers: [], requirements: [], refresh: [] }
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
    vault.cancelWorkshopBrowse = async id => { window.cancelled = id }
    vault.workshopBrowse = async (request, id) => {
      if (request.query === 'hanging') {
        window.browseId = id
        return new Promise(resolve => { window.finish = () => resolve({ page: 1, items: [entry('1')], official: entry('0') }) })
      }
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
    vault.workshopRefresh = async id => {
      window.record.refresh.push(id)
      if (window.localFailure) throw Error('isolated fixture')
      return { ...entry(id.slice(-3)), id, workshopState: window.localState ?? 'installed' }
    }
    vault.workshopRequired = async id => {
      window.record.requirements.push(id)
      if (window.noRequirements) return { warning: '模拟公开页暂不可用', items: [] }
      if (id === 'checked-400') return { items: [] }
      if (id === 'checked-300') return { items: [
        { workshopId: '200', title: '来源项目', state: 'unknown' },
        { workshopId: '400', title: '共用库', state: 'needs-update' }
      ] }
      return { items: [
        { workshopId: '300', title: '装备框架', state: 'installed' },
        { workshopId: '400', title: '共用库', state: 'unknown' },
        { workshopId: '500', title: '仅展示名称', state: 'details-only' }
      ] }
    }
    vault.search = async (source, id) => {
      window.record.details.push([source, id])
      return [{ ...entry(id), id: 'checked-' + id, title: '已核对项目 ' + id, workshopVerified: id !== '500', workshopState: 'installed' }]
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
  assert.deepEqual(await js('window.record.requirements'), [])
  assert.equal(await js("document.querySelector('[data-download=workshop-next]').disabled"), true)
  await click('workshop-required')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('本机已安装')")
  const follow = async id => {
    const button = 'document.querySelector(' + JSON.stringify('[data-required-id="' + id + '"]:enabled') + ')'
    await until('!!' + button)
    await js(button + '.click()')
  }
  await follow('500')
  await until("document.querySelector('.dl-req [role=alert]')?.innerText.includes('无法核对')")
  await follow('300')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('循环引用')")
  assert.equal(await js('document.querySelector(\'[data-required-id="200"]\').disabled'), true)
  assert.deepEqual(await js('window.record.requirements'), ['checked-200', 'checked-300'])
  await js("document.querySelector('.dl-req-item').scrollIntoView({block: 'center'})")
  await capture('workshop-required-cycle')
  await follow('400')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('未列出必需项目')")
  assert.deepEqual(await js('window.record.refresh'), [])
  await js("window.localState = 'needs-update'")
  await click('required-retry')
  await until("document.querySelector('.dl-req-current')?.innerText.includes('已安装 · 待更新')")
  assert.equal(await js("document.querySelector('.dl-req-current b').innerText"), '已核对项目 400')
  await click('required-back')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('循环引用')")
  await js("window.noRequirements = true; window.localState = 'not-found'")
  await click('required-retry')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('暂不可用')")
  assert.equal(await js("document.querySelector('.dl-req-current').innerText.includes('本机未找到')"), true)
  await click('required-open')
  assert.deepEqual(await js('window.record.open'), ['checked-300'])
  await js('window.noRequirements = false; window.record.open = []; window.localFailure = true')
  await click('required-retry')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('循环引用')")
  assert.equal(await js("document.querySelector('.dl-req-current').innerText.includes('安装未知')"), true)
  await js("window.localFailure = false; window.localState = 'needs-update'")
  await click('required-retry')
  await until("document.querySelector('.dl-req-current')?.innerText.includes('已安装 · 待更新')")
  await click('required-back')
  await until("document.querySelector('[data-required-id=\"300\"]')?.innerText.includes('已安装 · 待更新')")
  await js('window.localState = null')
  await click('required-retry')
  await until("document.querySelector('[data-required-id=\"300\"]')?.innerText.includes('本机已安装')")
  assert.deepEqual(await js('window.record.refresh'), ['checked-400', 'checked-300', 'checked-300', 'checked-300'])
  assert.deepEqual(await js('window.record.requirements'), ['checked-200', 'checked-300', 'checked-400', 'checked-400',
    'checked-300', 'checked-300', 'checked-300', 'checked-200'])
  await click('required-back')
  await until("!document.querySelector('[data-download=required-panel]')")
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
  await click('workshop-required')
  await until("document.querySelector('[data-download=required-panel]')?.innerText.includes('必需项目')")
  await js("document.querySelector('.dl-req-panel').scrollIntoView({block: 'start'})")
  await capture('workshop-required-compact')
  await js("window.query('hanging')")
  await click('search')
  await click('workshop-cancel')
  await until("window.browseId && window.cancelled === window.browseId && !!document.querySelector('[data-download=search]:enabled')")
  await js("window.query('offline')")
  await click('search')
  await until("document.querySelector('.dl-workshop-nav')?.innerText.includes('模拟网络异常')")
  await js("window.finish()")
  await wait(100)
  assert.ok(await js("document.querySelector('.dl-workshop-nav')?.innerText.includes('模拟网络异常')"))
  await click('workshop-official')
  assert.deepEqual(await js('window.record.open'), ['checked-200', 'official'])
  await js("window.query('')")
  await click('workshop')
  await until("!!document.querySelector('[data-download=migrate-workshop]')")
  await js("window.query('123')")
  await click('search')
  await until("document.querySelector('.dl-result b')?.innerText.includes('已核对项目 123')")
  assert.deepEqual(await js('window.record.details'), ['200', '500', '300', '400', '123'].map(id => ['Steam', id]))
  assert.equal(await js('window.record.browse.length'), 3)
  assert.deepEqual(blocked, [])
  console.log('WORKSHOP_RENDERER_PASS', output)
}
run().then(() => 0, err => { console.error(err); return 1 }).then(async code => {
  await server?.close()
  app.exit(code)
})
