// Renderer-only test. No preload, main-process bridge, game files or network services.
import assert from 'node:assert/strict'
import { mkdtempSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import react from '@vitejs/plugin-react'
import { app, BrowserWindow } from 'electron'
import { createServer } from 'vite'

const workspace = mkdtempSync(path.join(os.tmpdir(), 'pz-runtime-ui-'))
app.setPath('userData', workspace)
const output = process.env.PZ_RUNTIME_UI_OUTPUT
const root = path.resolve(import.meta.dirname, '../src/renderer')

// Vary only the in-memory preview data before React reads its initial state.
function fixture() {
  const mode = new URLSearchParams(location.search).get('fixture')
  const api = window.vault
  const snapshot = api.getSnapshot
  const versions = api.listVersions
  const guard = api.guard.inspect
  const commands = window.runtimeCommands = []
  localStorage.setItem('pz-quick-start', 'true')
  api.guard.inspect = async () => ({ ...await guard(), requiresAcknowledgement: false, findings: [] })
  for (const [owner, key] of [[api.guard, 'launch'], [api.gameRepair, 'apply'], [api.agents, 'install'],
    [api.zombieBuddy, 'apply'], [api, 'executeMigration'], [api, 'analyzeIntegrity'], [api, 'analyzeCompatibility']]) {
    owner[key] = async () => { commands.push(key); throw new Error('Unexpected action in preview: ' + key) }
  }
  if (mode === 'first') {
    api.getSnapshot = async () => ({ ...await snapshot(), activeSource: 'Steam', managerRoot: null, config: null })
    api.listVersions = async () => []
  }
  if (mode === 'steam') api.getSnapshot = async () => ({ ...await snapshot(), activeSource: 'Steam' })
  if (mode === 'thin' || mode === 'dedup' || mode === 'external') {
    api.listVersions = async () => (await versions()).map(version => !version.isActive ? version : {
      ...version, origin: mode === 'external' ? 'External' : 'Managed',
      storageMode: mode === 'thin' ? 'ThinReference' : mode === 'dedup' ? 'Deduplicated' : 'FullCopy'
    })
  }
}

async function main() {
  const server = await createServer({
    configFile: false, root, cacheDir: path.join(workspace, 'vite'), logLevel: 'error',
    plugins: [{
      name: 'runtime-preview-fixture', enforce: 'pre',
      transform(source, id) {
        if (!id.endsWith('/src/main.tsx')) return
        return source.replace('installBrowserPreviewApi()', 'installBrowserPreviewApi(); (' + fixture.toString() + ')()')
      }
    }, react()],
    // This fixture loads a fixed renderer tree. Never watch the project or
    // start a hot-reload connection to other development windows.
    server: { host: '127.0.0.1', port: 0, watch: null, hmr: false }
  })
  await server.listen()
  const url = server.resolvedUrls.local[0]
  await app.whenReady()
  const win = new BrowserWindow({
    width: 1240, height: 840, frame: false, show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, partition: 'runtime-preview', backgroundThrottling: false }
  })
  const web = win.webContents
  web.session.webRequest.onBeforeRequest((req, callback) => {
    callback({ cancel: ![url, 'data:'].some(prefix => req.url.startsWith(prefix)) })
  })
  const js = code => web.executeJavaScript(code)
  const selector = value => 'document.querySelector(' + JSON.stringify(value) + ')'
  async function until(expression) {
    for (let i = 0; i < 150; i++) {
      if (await js('Boolean(' + expression + ')')) return
      await wait(80)
    }
    throw new Error('Timed out waiting for ' + expression + '\n' + await js('document.body.innerText.slice(-900)'))
  }
  const ready = value => until(selector(value))
  const click = async value => {
    await ready(value + ':enabled')
    await js(selector(value) + '.click()')
    await wait(50)
  }
  const visit = async mode => {
    await win.loadURL(url + '?view=console&fixture=' + mode)
    await ready('[data-guide=toggle]')
  }
  const verify = async (name, panel) => {
    await ready(panel)
    await js("document.getAnimations().forEach(a => { if (Number.isFinite(a.effect.getComputedTiming().endTime)) a.finish() })")
    const overflow = await js('((el) => el.scrollWidth - el.clientWidth)(' + selector(panel) + ')')
    assert.ok(overflow <= 1, name + ' overflow: ' + overflow)
    assert.deepEqual(await js('window.runtimeCommands'), [])
    if (!output) return
    await fs.mkdir(output, { recursive: true })
    await js(selector(panel) + ".scrollIntoView({block:'start',behavior:'instant'})")
    await js('document.fonts.ready.then(() => true)')
    web.invalidate()
    await win.capturePage()
    await wait(200)
    await fs.writeFile(path.join(output, name + '.png'), (await win.capturePage()).toPNG())
  }
  try {
    await visit('first')
    await ready('[data-guide=toggle][aria-expanded=true]')
    await ready('[data-guide-action=choose]')
    await verify('first', '[data-workspace=runtime-guide]')
    await click('[data-guide-action=setup]')
    await ready('.help-modal-backdrop')

    await visit('full')
    await click('[data-guide=toggle][aria-expanded=false]')
    await click('[data-guide-action=guard]')
    await ready('[data-guard-launch]:enabled')
    assert.deepEqual(await js('window.runtimeCommands'), [], 'guide must not auto-launch even with quick start enabled')
    await click('[data-nav=zombiebuddy]')
    await ready('[data-zb=install]')
    await verify('components', '[data-workspace=runtime-components]')
    await click('[data-runtime-tab=agents]')
    await ready('[data-agent=pick]')
    await verify('extensions', '[data-workspace=agents]')
    await click('[data-runtime-tab=memory]')
    await ready('[data-runtime=initial]')
    await js("(() => { const el=document.querySelector('[data-runtime=initial]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'8193'); el.dispatchEvent(new Event('input',{bubbles:true})) })()")
    await ready('[data-runtime=save]:disabled')
    await ready('[data-workspace=runtime-memory] [role=alert]')
    await click('[data-runtime=recommend]')
    await click('[data-runtime=save]')
    await until(selector('[data-runtime=current]') + "?.textContent.includes('-Xmx8192m')")
    await verify('memory', '[data-workspace=runtime-memory]')
    await click('[data-runtime=reset]')
    await ready('[data-runtime-tab=agents]:disabled')
    await click('[data-runtime=confirm]')
    await until(selector('[data-runtime=current]') + "?.textContent.includes('游戏默认值')")
    await click('[data-runtime=restore]')
    await click('[data-runtime=confirm]')
    await click('[data-nav=maintenance]')
    await click('[data-utility=memory]')
    await until(selector('[data-runtime=current]') + "?.textContent.includes('-Xmx8192m')")
    win.setContentSize(980, 640)
    await js("document.documentElement.dataset.theme='light'")
    await verify('compact-memory', '[data-workspace=runtime-memory]')
    await click('[data-utility=targeted]')
    await verify('targeted', '[data-workspace=runtime-targeted]')
    await click('[data-guide-action=repair]')
    await ready('[data-game-repair=panel]')
    await click('[data-utility=targeted]')
    await click('[data-guide-action=compatibility]')
    await ready('.analysis-result-workspace.compatibility')
    await click('[data-utility=targeted]')
    await click('[data-guide-action=sessions]')
    await verify('sessions', '[data-workspace=sessions]')
    for (const [mode, action, panel] of [
      ['thin', 'thin', '[data-library=thin]'], ['dedup', 'dedup', '[data-library=dedup]'],
      ['external', 'versions', '.version-grid'], ['steam', 'integrity', '.analysis-result-workspace.integrity']
    ]) {
      await visit(mode)
      await click('[data-guide=maintenance]')
      await ready('[data-workspace=runtime-targeted]')
      assert.equal(await js(selector('[data-guide-action=repair]') + '===null'), true)
      await click('[data-guide-action=' + action + ']')
      await verify(mode, panel)
    }
    console.log('RUNTIME_UI_OK', JSON.stringify({ output, cases: ['first', 'full', 'thin', 'dedup', 'external', 'steam'] }))
  } finally {
    win.destroy()
    await server.close()
  }
}

const deadline = setTimeout(() => { console.error('Runtime UI smoke timed out'); app.exit(2) }, 90_000)
main().then(() => { clearTimeout(deadline); app.quit() }, error => { console.error(error); app.exit(1) })
