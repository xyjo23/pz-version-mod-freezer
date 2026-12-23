import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { app, BrowserWindow } from 'electron'
import { createServer } from 'vite'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputRoot = process.env.PZ_UI_VISUAL_OUTPUT ?? path.join(projectRoot, '.release-smoke', 'ui-visual')

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

const waitFor = async (window, predicate, label, timeout = 8000) => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeout) {
    if (await window.webContents.executeJavaScript(predicate)) return
    await wait(100)
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

const previewDriver = (window) => {
  const js = (source) => window.webContents.executeJavaScript(source)
  const ready = (selector) => waitFor(window, `!!document.querySelector(${JSON.stringify(selector)})`, selector)
  const click = async (selector) => {
    await ready(selector)
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`)
  }
  return { js, ready, click }
}

// Release checks resolve only within this in-memory fixture. No network or installer.
const checkAutomaticUpdates = async (window) => {
  const { js, ready, click } = previewDriver(window)
  const toggle = '[data-option=auto-update]'
  await ready(toggle + '[aria-checked=false]')
  await js(`(() => {
    const updates = window.vault.updates
    const state = window.updateFixture = { checks: 0, downloads: [], installs: [] }
    const release = { version: '1.0.0', available: true, ready: false, checkedAt: Date.now(),
      name: 'PZ-Vault-Portable-1.0.0-x64.exe', portable: true, sha256: 'A'.repeat(64) }
    updates.check = async () => {
      state.checks++
      if (state.checks === 1) await new Promise(resolve => { state.resolve = resolve })
      return { ...release, sha256: state.checks === 1 ? release.sha256 : 'B'.repeat(64) }
    }
    updates.download = async version => {
      state.downloads.push(version)
      return { ...release, ready: true, sha256: 'B'.repeat(64) }
    }
    updates.install = async version => { state.installs.push(version); return false }
  })()`)
  await click(toggle)
  await waitFor(window, "typeof window.updateFixture.resolve === 'function'", 'in-flight automatic check')
  await click(toggle)
  await ready(toggle + '[aria-checked=false]')
  await js('window.updateFixture.resolve()')
  await ready('[data-update=download]:enabled')
  assert.deepEqual(await js('window.updateFixture.downloads'), [])
  // Even a manual click must stop for a changed digest at the same version.
  await click('[data-update=download]')
  await waitFor(window, "window.updateFixture.checks === 2 && !!document.querySelector('[data-update=download]:enabled')", 'changed release review')
  assert.deepEqual(await js('window.updateFixture.downloads'), [])
  await click(toggle)
  await ready('[data-update=install]:enabled')
  const result = await js('(({ checks, downloads, installs }) => ({ checks, downloads, installs }))(window.updateFixture)')
  assert.deepEqual(result, { checks: 3, downloads: ['1.0.0'], installs: [] })
  await click(toggle)
  await ready(toggle + '[aria-checked=false]')
  console.log('AUTO_UPDATE_PREVIEW_PASS', JSON.stringify(result))
}

// Renderer only. Replace the browser preview guard with a recorder, never a real launch bridge.
const checkQuickStart = async (window) => {
  const { js, ready, click } = previewDriver(window)
  await ready('[data-option=quick][aria-checked=false]')
  await js(`(async () => {
    const guard = window.vault.guard
    const warning = await guard.inspect()
    if (warning.token !== 'fixture' || !warning.requiresAcknowledgement) throw new Error('Expected preview guard')
    const clean = { ...warning, requiresAcknowledgement: false, findings: [] }
    const state = window.quickFixture = { calls: [], inspections: [] }
    guard.inspect = async () => {
      const mode = state.mode
      state.inspections.push(mode)
      if (mode === 'leave') await new Promise(resolve => { state.release = resolve })
      return { ...(mode === 'warning' ? warning : clean), token: 'fixture-' + mode }
    }
    guard.launch = async (token, acknowledged) => {
      state.calls.push([token, acknowledged])
      return { ok: true, message: '模拟启动完成', output: '' }
    }
  })()`)
  const open = async (mode) => {
    await js(`window.quickFixture.mode = ${JSON.stringify(mode)}`)
    await click('.sidebar nav:first-of-type .nav-item:first-child')
    await click('.hero-actions .launch-button:enabled')
  }
  await open('default')
  await ready('[data-guard-launch]:enabled')
  assert.deepEqual(await js('window.quickFixture.calls'), [])
  await click('[aria-label=设置]')
  await click('[data-option=quick]')
  await ready('[data-option=quick][aria-checked=true]')
  await open('clean')
  await ready('[data-workspace=guard] .la-card .la-main:not([data-guard-launch])')
  const clean = [['fixture-clean', false]]
  assert.deepEqual(await js('window.quickFixture.calls'), clean)
  await open('warning')
  await ready('[data-guard-launch]:disabled')
  await click('.la-accept input')
  await ready('[data-guard-launch]:enabled')
  assert.deepEqual(await js('window.quickFixture.calls'), clean)
  await click('[data-guard-launch]')
  await ready('[data-workspace=guard] .la-card .la-main:not([data-guard-launch])')
  await open('leave')
  await waitFor(window, "typeof window.quickFixture.release === 'function'", 'pending quick inspection')
  await click('[data-nav=tasks]')
  await waitFor(window, "!document.querySelector('[data-workspace=guard]')", 'left guard')
  await js('window.quickFixture.release()')
  const { inspections, calls } = await js('({ inspections: window.quickFixture.inspections, calls: window.quickFixture.calls })')
  assert.deepEqual(inspections, ['default', 'clean', 'warning', 'leave'])
  assert.deepEqual(calls, [...clean, ['fixture-warning', true]])
  console.log('QUICK_START_PREVIEW_PASS', JSON.stringify({ inspections, calls }))
}

const finishFiniteAnimations = (window) => window.webContents.executeJavaScript(`
  document.getAnimations().forEach((animation) => {
    if (animation.effect?.getTiming().iterations !== Infinity) animation.finish()
  })
`)

const revealFinalFrame = (window) => window.webContents.executeJavaScript(`
  if (!document.querySelector('#visual-smoke-final-frame')) {
    const style = document.createElement('style')
    style.id = 'visual-smoke-final-frame'
    style.textContent = '.view-stage,.enter,.command-backdrop,.command-palette{animation:none!important;opacity:1!important;transform:none!important;filter:none!important}'
    document.head.append(style)
  }
`)

const scrollToSelector = (window, selector, offset = 18) => window.webContents.executeJavaScript(`(() => {
  const scroller = document.querySelector('.main-content')
  const target = document.querySelector(${JSON.stringify(selector)})
  if (!scroller || !target) return false
  scroller.style.scrollBehavior = 'auto'
  scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - ${offset}
  return true
})()`)

const main = async () => {
  await fs.mkdir(outputRoot, { recursive: true })
  const server = await createServer({
    configFile: false,
    root: path.join(projectRoot, 'src', 'renderer'),
    plugins: [react()],
    resolve: { alias: { '@renderer': path.join(projectRoot, 'src', 'renderer', 'src') } },
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error'
  })
  await server.listen()
  const baseUrl = server.resolvedUrls?.local?.[0]
  if (!baseUrl) throw new Error('Vite did not expose a local preview URL.')
  await app.whenReady()
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    frame: false,
    backgroundColor: '#060a08',
    webPreferences: { backgroundThrottling: false, partition: 'ui-visual-smoke' }
  })
  const captureFrame = async (name) => {
    await revealFinalFrame(window)
    await wait(250)
    await finishFiniteAnimations(window)
    await window.capturePage()
    await wait(100)
    const image = await window.capturePage()
    const destination = path.join(outputRoot, `${name}.png`)
    await fs.writeFile(destination, image.toPNG())
    return destination
  }
  const capture = async (name, query) => {
    await window.loadURL(`${baseUrl}?${query}`)
    await window.webContents.executeJavaScript('document.fonts.ready')
    await waitFor(window, "Boolean(document.querySelector('.view-stage h1'))", `${name} page content`)
    return captureFrame(name)
  }
  const captures = []
  for (const view of ['console', 'mods', 'versions', 'maintenance', 'help', 'settings', 'tasks']) captures.push(await capture(view, `view=${view}&versionView=radar`))

  captures.push(await capture('guardian', 'view=guard'))
  await waitFor(window, "!!document.querySelector('[data-guard-launch]:disabled')", 'guard warning')
  await window.webContents.executeJavaScript("document.querySelector('.la-accept input').click()")
  await waitFor(window, "!!document.querySelector('[data-guard-launch]:enabled')", 'guard acknowledgement')
  captures.push(await capture('sessions', 'view=sessions'))
  captures.push(await capture('downloads', 'view=downloads'))
  await waitFor(window, "!!document.querySelector('[data-download=preview]:enabled')", 'local package')
  await window.webContents.executeJavaScript("document.querySelector('[data-download=preview]').click()")
  await waitFor(window, "!!document.querySelector('[data-download=plan]')", 'package preview')
  captures.push(await captureFrame('package-preview'))
  window.setSize(980, 640)
  captures.push(await captureFrame('package-small'))
  await window.webContents.executeJavaScript("document.querySelector('[data-source=Nexus]').click()")
  await waitFor(window, "!!document.querySelector('[data-download=nexus] summary')", 'Nexus access settings')
  await window.webContents.executeJavaScript("document.querySelector('[data-download=nexus] summary').click()")
  await waitFor(window, "!!document.querySelector('.dl-nexus details[open] input[type=password]')", 'optional temporary credential')
  captures.push(await captureFrame('nexus-small'))
  await window.webContents.executeJavaScript("document.querySelector('[data-source=Steam]').click()")
  await waitFor(window, "!!document.querySelector('[data-download=workshop]')", 'workshop scan')
  await window.webContents.executeJavaScript("document.querySelector('[data-download=workshop]').click()")
  await waitFor(window, "!!document.querySelector('[data-download=migrate-workshop]:enabled')", 'workshop scoped import')
  captures.push(await captureFrame('steam-small'))
  await window.webContents.executeJavaScript("document.querySelector('[data-download=migrate-workshop]').click()")
  await waitFor(window, "document.querySelector('.pv-source select')?.value === 'Workshop:1234567' && document.querySelectorAll('.mod-transfer .pv-choice input').length===3 && !document.querySelector('.mod-transfer .pv-choice input:checked')", 'scoped preview only')
  captures.push(await captureFrame('steam-preview'))
  captures.push(await capture('guardian-small', 'view=guard'))
  window.setSize(1440, 900)

  await window.loadURL(`${baseUrl}?view=versions&versionView=radar`)
  await waitFor(window, "document.querySelectorAll('.radar-blip').length > 1", 'version radar points')
  await window.webContents.executeJavaScript(`(() => {
    const target = [...document.querySelectorAll('.radar-blip')].find((element) => element.getAttribute('aria-pressed') === 'false')
    if (!target) return
    target.setAttribute('data-visual-target', 'true')
    target.click()
  })()`)
  await waitFor(window, "document.querySelector('[data-visual-target=\"true\"]')?.getAttribute('aria-pressed') === 'true'", 'radar selection change')
  captures.push(await captureFrame('versions-selected'))

  await window.loadURL(`${baseUrl}?view=mods`)
  await waitFor(window, "document.querySelectorAll('.mod-center-row').length > 2", 'MOD center rows')
  await window.webContents.executeJavaScript(`(() => {
    const selected = document.querySelector('.mod-center-row.selected')
    selected?.focus()
    selected?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })()`)
  await waitFor(window, "document.querySelector('.mod-center-row[data-mod-index=\"1\"]')?.classList.contains('selected') === true", 'MOD keyboard selection')
  captures.push(await captureFrame('mods-keyboard-selection'))
  await window.webContents.executeJavaScript("document.querySelectorAll('.mod-center-summary button')[4]?.click()")
  await waitFor(window, "document.querySelectorAll('.mod-center-row').length === 1 && document.querySelectorAll('.mod-center-filters button')[4]?.classList.contains('active') === true", 'MOD binary filter')
  captures.push(await captureFrame('mods-binary-filter'))

  await window.loadURL(`${baseUrl}?view=maintenance`)
  await waitFor(window, "Boolean(document.querySelector('.migration-workflow input'))", 'migration workflow')
  await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('.migration-workflow input')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, '视觉验收迁移版本')
    input?.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await waitFor(window, "Boolean(document.querySelector('.migration-preview.ready'))", 'ready migration preview')
  await scrollToSelector(window, '.migration-preview', 180)
  captures.push(await captureFrame('migration-ready'))

  await window.webContents.executeJavaScript("document.querySelector('[data-utility=saves]').click()")
  await waitFor(window, "document.querySelectorAll('.pv-backup').length === 2", 'save history')
  captures.push(await captureFrame('save-center'))
  await window.webContents.executeJavaScript("document.querySelector('.pv-backup .warning').click()")
  await waitFor(window, "document.querySelector('[data-preview=replace] .pv-primary')?.disabled === true", 'protected in-place restore')
  await window.webContents.executeJavaScript("document.querySelector('.pv-ack input').click()")
  await waitFor(window, "document.querySelector('[data-preview=replace] .pv-primary')?.disabled === false", 'restore confirmation')
  captures.push(await captureFrame('restore-preview'))
  await window.webContents.executeJavaScript("document.querySelector('[data-utility=increment]').click()")
  await waitFor(window, "document.querySelector('.pv-source button')?.disabled === false", 'incremental source')
  await window.webContents.executeJavaScript("document.querySelector('.pv-source button').click()")
  await waitFor(window, "document.querySelectorAll('.mod-transfer .pv-choice').length === 2", 'incremental choices')
  await window.webContents.executeJavaScript("document.querySelectorAll('.pv-choice input')[1].click()")
  await waitFor(window, "document.querySelector('.mod-transfer .pv-primary')?.disabled === true && !!document.querySelector('.pv-need')", 'missing dependency')
  await window.webContents.executeJavaScript("document.querySelector('.pv-choice input').click()")
  await waitFor(window, "document.querySelector('.mod-transfer .pv-primary')?.disabled === false", 'incremental dependency included')
  captures.push(await captureFrame('increment-preview'))
  await window.setContentSize(980, 640)
  await finishFiniteAnimations(window)
  captures.push(await captureFrame('increment-compact'))

  for (const [key, selector] of [['servers', '[data-workspace=servers]'], ['shareV2', '[data-library=share]'], ['dedup', '[data-library=dedup]']]) {
    await window.webContents.executeJavaScript("document.querySelector('[data-utility=" + key + "]').click()")
    await waitFor(window, "Boolean(document.querySelector('" + selector + "'))", key)
    await scrollToSelector(window, selector, 150)
    captures.push(await captureFrame('library-' + key))
  }
  await window.setContentSize(1440, 900)

  const captureAnalysis = async (mode) => {
    await window.loadURL(`${baseUrl}?view=maintenance`)
    await waitFor(window, "Boolean(document.querySelector('.maintenance-mode-tabs'))", `${mode} analysis workspace`)
    await window.webContents.executeJavaScript("document.querySelectorAll('.maintenance-mode-tabs button')[1]?.click()")
    await waitFor(window, "document.querySelectorAll('.analysis-selector').length === 2", `${mode} analysis selectors`)
    const selectorIndex = mode === 'integrity' ? 0 : 1
    if (mode === 'compatibility') {
      const mapIssues = process.env.PZ_UI_MAP_ISSUES
        ? JSON.parse(await fs.readFile(process.env.PZ_UI_MAP_ISSUES, 'utf8'))
        : [{ id: 'map-log-duplicate-rooms', rule: 'MAP-LOG-DUPLICATE-ROOMS', severity: 'warning', confidence: 'confirmed',
            appliesToScope: false, title: '地图日志中的重复房间 ID', summary: '地图文件载入时有 1 处重复。', impact: '房间状态可能无法恢复。', action: '用副本核对对应坐标。', evidence: ['示例坐标 (100, 100, 0)'] }]
      await window.webContents.executeJavaScript(`(() => {
        const preview = window.vault.analyzeCompatibility
        window.vault.analyzeCompatibility = async () => {
          const report = await preview()
          return { ...report, issues: [...report.issues, ...${JSON.stringify(mapIssues)}] }
        }
      })()`)
    }
    await window.webContents.executeJavaScript(`document.querySelectorAll('.analysis-selector .tool-action')[${selectorIndex}]?.click()`)
    await waitFor(window, `Boolean(document.querySelector('.${mode === 'integrity' ? 'integrity-report' : 'compatibility-report'}'))`, `${mode} report`)
    await scrollToSelector(window, '.analysis-result-workspace', 18)
    return captureFrame(`analysis-${mode}`)
  }
  captures.push(await captureAnalysis('integrity'))
  captures.push(await captureAnalysis('compatibility'))
  await window.webContents.executeJavaScript("document.querySelector('.map-log-report summary')?.click()")
  await waitFor(window, "document.querySelector('.map-log-report[open] .scope-label')?.textContent === '运行日志'", 'map diagnostics')
  await scrollToSelector(window, '.map-log-report')
  await waitFor(window, "document.querySelector('.map-log-report[open]')?.getBoundingClientRect().top < 220", 'map diagnostics scroll')
  window.webContents.invalidate()
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  await wait(600)
  captures.push(await captureFrame('map-diagnostics'))
  const mapEvidenceOk = await window.webContents.executeJavaScript(`(() => {
    const section = document.querySelector('.map-log-report')
    const evidence = section.querySelector('.issue-evidence')
    evidence.querySelector('summary').click()
    return evidence.open && evidence.querySelector('code').textContent.length > 0 &&
      section.scrollWidth <= section.clientWidth + 1 &&
      !document.querySelector('.compatibility-issues')?.textContent.includes('MAP-LOG-')
  })()`)
  if (!mapEvidenceOk) throw new Error('Map diagnostics did not display independently or overflowed the report.')
  if (process.env.PZ_UI_MAP_ISSUES) {
    const items = JSON.parse(await fs.readFile(process.env.PZ_UI_MAP_ISSUES, 'utf8'))
    const sources = items.find(item => item.rule === 'MAP-LOG-CELL-SOURCES')
    if (sources) {
      const result = await window.webContents.executeJavaScript(`(() => {
        const section = document.querySelector('.map-log-report')
        return {
          heading: section.querySelector('summary').textContent,
          evidence: section.querySelector('.issue-evidence[open] code')?.textContent
        }
      })()`)
      assert.ok(result.heading.includes((items.length - 1) + ' 类异常及地块来源'))
      assert.equal(result.evidence, sources.evidence.join('\n'))
      await scrollToSelector(window, '.map-log-report .issue-evidence')
      captures.push(await captureFrame('map-cell-sources'))
    }
  }

  await window.loadURL(`${baseUrl}?view=console`)
  await window.webContents.executeJavaScript("localStorage.setItem('pz-vault-show-terminal', 'true'); location.reload()")
  await waitFor(window, "Boolean(document.querySelector('.terminal-float-button'))", 'terminal launcher')
  await window.webContents.executeJavaScript("document.querySelector('.terminal-float-button')?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))")
  await wait(250)
  const openedByHover = await window.webContents.executeJavaScript("document.querySelector('.terminal-float-button')?.getAttribute('aria-expanded') === 'true'")
  if (openedByHover) throw new Error('Terminal drawer opened from pointer hover')
  await window.webContents.executeJavaScript("document.querySelector('.terminal-float-button')?.click()")
  await waitFor(window, "document.querySelector('.terminal-float-button')?.getAttribute('aria-expanded') === 'true'", 'terminal click open')
  captures.push(await captureFrame('terminal-click-open'))
  await window.webContents.executeJavaScript("document.querySelector('.terminal-float-button')?.click()")
  await waitFor(window, "document.querySelector('.terminal-float-button')?.getAttribute('aria-expanded') === 'false'", 'terminal click close')

  await window.loadURL(`${baseUrl}?view=console`)
  await window.webContents.executeJavaScript('document.fonts.ready')
  await waitFor(window, "Boolean(document.querySelector('.view-stage h1'))", 'console page content')
  await window.webContents.executeJavaScript("document.querySelector('.command-trigger')?.click()")
  await waitFor(window, "Boolean(document.querySelector('.command-palette'))", 'command palette')
  captures.push(await captureFrame('command-palette'))
  await window.loadURL(`${baseUrl}?view=settings`)
  await checkAutomaticUpdates(window)
  await checkQuickStart(window)
  console.log(`UI_VISUAL_SMOKE=${JSON.stringify({ outputRoot, width: 1440, height: 900, captures })}`)
  window.destroy()
  await server.close()
}

void main().then(() => app.quit()).catch((error) => {
  console.error(`UI_VISUAL_SMOKE_FATAL=${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  app.exit(1)
})
