// Run after pnpm build. Only the offline fixture profile, versions and session
// below are used. No desktop input or interaction with a real game is needed.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { app, dialog, ipcMain } from 'electron'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-access-'))
const user = path.join(root, 'profile')
const manager = path.join(root, 'library')
const target = path.join(manager, 'frozen', 'vault-00')
const diagnostic = path.join(root, 'diagnostic.txt')
const report = { root }
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
}
write(path.join(user, 'launcher-settings.json'), { managerRoot: manager, activeSource: 'Frozen', activeVersionRoot: target })
const id = Date.now() + '-' + randomUUID()
const now = new Date().toISOString()
const secret = 'DO_NOT_EXPORT'
write(path.join(user, 'game-sessions', id + '.json'), {
  scope: 'a'.repeat(64), schemaVersion: 1,
  session: {
    id, source: 'Frozen', version: '42.23.0', buildId: '123456', context: 'installed', modIds: [secret],
    startedAt: now, updatedAt: now, endedAt: now, pid: null, exitCode: 0, status: 'normal',
    summary: secret, suggestion: target, menuSeen: true, worldSeen: true, limitations: [secret], comparison: null,
    evidence: [{ kind: 'lua', message: target + secret, modId: secret, count: 3 }]
  }
})
for (let i = 0; i < 91; i++) {
  const name = 'vault-' + String(i).padStart(2, '0')
  const folder = path.join(manager, 'frozen', name)
  write(path.join(folder, 'metadata', 'freeze.json'), {
    ManagerRoot: manager, FreezeRoot: folder, GamePath: path.join(folder, 'game'), CachePath: path.join(folder, 'cache'),
    Version: '42.23.0', BuildID: '123456', StorageMode: 'FullCopy', DisplayName: name, Created: now,
    ...(i === 90 && { ShareInstallStatus: 'Quarantined' })
  })
  write(path.join(folder, 'cache', 'version.txt'), '42.23.0')
  write(path.join(folder, 'game', 'fixture.txt'), name)
}
write(path.join(target, 'cache', 'Saves', 'Sandbox', 'Test', 'players.db'), 'fixture')
write(path.join(manager, 'frozen', 'vault-02', 'reports', 'mod-repair', 'pending.json'), {})
write(path.join(manager, 'frozen', 'vault-03', 'metadata', 'dedup-pending.json'), {})
function fingerprint() {
  const hash = createHash('sha256')
  for (const name of fs.readdirSync(manager, { recursive: true }).sort()) {
    const file = path.join(manager, name)
    hash.update(name)
    if (fs.lstatSync(file).isFile()) hash.update(fs.readFileSync(file))
  }
  return hash.digest('hex')
}
const before = fingerprint()
app.setPath('userData', user)
app.setPath('sessionData', user)
delete process.env.ELECTRON_RENDERER_URL

// Navigation must not trigger a mutation. Stop before any unexpected IPC
// reaches a handler. Exclude real Steam detection and repair donor searches.
const permitted = new Set([
  'vault:list-mod-profiles', 'vault:get-snapshot', 'vault:list-versions', 'vault:list-sessions', 'worlds:list', 'worlds:check',
  'tasks:list', 'snapshots:list', 'overlay:configure', 'care:policy', 'care:capacity', 'care:protection',
  'care:overview', 'care:diagnostic', 'care:saveDiagnostic', 'preservation:getSaves', 'preservation:previewIncrement',
  'servers:list', 'thin:scan', 'runtime:inspect', 'rendering:inspect', 'graphics:inspect'
])
let missingWorld = false, serverReads = 0
let mockProtection, unblockOldRead
const unexpected = new Set()
const register = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (name, fn) => register(name, (event, ...args) => {
  if (name === 'care:protection' && mockProtection) return mockProtection()
  if (name === 'servers:list' && ++serverReads === 1) throw new Error('已有操作正在执行，请等待完成后重新确认。')
  if (missingWorld && name === 'worlds:list') {
    return { worlds: [], warnings: [], interrupted: [{ target, name: 'QAInterrupt', mode: 'Sandbox' }] }
  }
  if (missingWorld && name === 'preservation:getSaves') {
    return { saves: [], backups: [], warnings: [], backupRoot: manager,
      interrupted: [{ backupId: 'check-only', name: 'QAInterrupt', mode: 'Sandbox', createdAt: now }] }
  }
  if (name === 'vault:detect-steam') return { detected: false }
  if (name === 'vault:preview-migration' && args[0]?.sourceType === 'Steam') return null
  if (name === 'mod-repair:scan') return { contexts: [], issues: [], warnings: [], revision: 'offline' }
  if (!permitted.has(name)) {
    unexpected.add(name)
    throw new Error('Unexpected IPC ' + name)
  }
  return fn(event, ...args)
})
dialog.showSaveDialog = async () => ({ canceled: false, filePath: diagnostic })
let win
app.on('browser-window-created', (_, window) => {
  window.show = window.focus = window.showInactive = () => {}
  window.webContents.setBackgroundThrottling(false)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.session.webRequest.onBeforeRequest((req, callback) =>
    callback({ cancel: !/^(file|data|blob):/.test(req.url) }))
  win ??= window
})

const js = code => win.webContents.executeJavaScript(code)
const node = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
async function until(condition, label = condition) {
  for (let i = 0; i < 200; ++i) {
    if (win && await js('Boolean(' + condition + ')')) return
    await wait(50)
  }
  throw Error('Timeout ' + label)
}
async function click(selector) {
  const item = node(selector)
  await until(item + '?.matches(":enabled")')
  await js(item + '.click()')
}
async function button(container, label) {
  const item = '[...document.querySelectorAll(' + JSON.stringify(container + ' button') +
    ')].find(b => b.textContent.includes(' + JSON.stringify(label) + '))'
  await until(item + '?.matches(":enabled")', label)
  await js(item + '.click()')
}
async function fill(selector, value) {
  await until(node(selector))
  await js(`(() => {
    const item = ${node(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(item), 'value').set.call(item, ${JSON.stringify(value)})
    item.dispatchEvent(new Event(item.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
}
async function key(value) {
  const code = { k: 'KeyK', Escape: 'Escape', Enter: 'Enter' }[value]
  for (const type of ['rawKeyDown', 'keyUp']) {
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type, code, key: value, modifiers: value === 'k' ? 2 : 0,
      windowsVirtualKeyCode: { k: 75, Escape: 27, Enter: 13 }[value]
    })
  }
  await wait(45)
}
async function palette(query, blocked = false) {
  await key('k')
  if (blocked) {
    assert.equal(await js('!!' + node('.command-palette')), false)
    return
  }
  await until(node('.command-palette input'))
  await js(node('.command-palette input') + '.focus()')
  await fill('.command-palette input', query)
  await until('document.querySelectorAll(".command-results button").length > 0', query)
  await key('Enter')
  await until('!' + node('.command-palette'))
}

async function quota() {
  const dbg = win.webContents.debugger
  const { identifier } = await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: "Storage.prototype.getItem=()=>{throw new DOMException('blocked','SecurityError')}"
  })
  await reload()
  await until(node('.va-warning'))
  await click('[data-welcome-skip]')
  await until('!' + node('.workspace') + '?.inert && !!' + node('.console-radar'))
  await dbg.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  const quota = await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: "Storage.prototype.setItem=()=>{throw new DOMException('quota','QuotaExceededError')}"
  })
  for (const action of ['skip', 'escape', 'complete']) {
    await reload()
    await palette('', true)
    if (action === 'escape') {
      await js(node('[data-welcome-skip]') + '.focus()')
      await key('Escape')
    } else if (action === 'complete') {
      for (const step of [1, 2, 3]) {
        await until(node('[data-welcome-step="' + step + '"]'))
        await click('[data-welcome-next]')
      }
    } else await click('[data-welcome-skip]')
    await until('!' + node('.workspace') + '.inert && !!' + node('.va-warning'))
    assert.equal(await js('localStorage.getItem("pz-vault-save-onboarding-seen")'), null)
  }
  await dbg.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: quota.identifier })
  await reload()
  await click('[data-welcome-skip]')
  await until('localStorage.getItem("pz-vault-save-onboarding-seen")==="true"')
  await reload(false)
  assert.equal(await js('!!' + node('.welcome-guide')), false)
  report.storage = ['get-denied', 'quota-skip', 'quota-escape', 'quota-complete', 'persistence']
}
async function reload(guide = true) {
  const loaded = new Promise(done => win.webContents.once('did-finish-load', done))
  win.webContents.reload()
  await loaded
  await until(node(guide ? '[data-welcome-skip]' : '.console-radar'))
}

async function versions() {
  await until('document.querySelectorAll(".console-radar .radar-blip").length === 12')
  const mini = await js(`(() => {
    const rects = [...document.querySelectorAll('.console-radar .radar-blip')].map(el => el.getBoundingClientRect())
    return rects.reduce((n, a, i) => n + rects.slice(i+1).filter(b =>
      b.x < a.right && b.y < a.bottom && b.right > a.x && b.bottom > a.y).length, 0)
  })()`)
  report.miniOverlaps = mini
  assert.equal(mini, 0)
  await click('.environment-button')
  await until(node('.drawer-backdrop.open'))
  await palette('', true)
  await key('Escape')
  await until('!' + node('.drawer-backdrop.open'))
  await click('.console-radar-visual .va-all')
  const count = 'document.querySelectorAll(".version-list-card").length'
  await until(count + ' === 61')
  await button('.va-filters', '下一页')
  await until(count + ' === 31')
  await fill('.va-filters input', 'vault-29')
  await until(count + ' === 1')
  assert.match(await js(node('.version-list-card') + '.textContent'), /vault-29/)
  await fill('.va-filters input', '')
  await fill('.va-filters select', 'unavailable')
  await until(count + ' === 2 && ' + node('.version-list-card.quarantined'))
  await fill('.va-filters select', 'all')
  await button('.va-filters', '雷达视图')
  await until('document.querySelectorAll(".version-radar .radar-blip").length===60')
  const contrast = await js(`(() => {
    const lum = color => color.match(/[\\d.]+/g).slice(0,3).map(value => {
      const x = Number(value) / 255
      return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4
    }).reduce((n, x, i) => n + [.2126,.7152,.0722][i] * x, 0)
    return [...document.querySelectorAll('.version-radar .radar-axis span')].map(el => {
      const s = getComputedStyle(el)
      if (!s.backgroundColor.startsWith('rgb(') || parseFloat(s.fontSize) < 12) return 0
      const a = lum(s.backgroundColor), b = lum(s.color)
      return (Math.max(a,b) + .05) / (Math.min(a,b) + .05)
    })
  })()`)
  assert.equal(contrast.length, 4)
  report.darkContrast = Math.min(...contrast)
  assert(report.darkContrast >= 4.5)
  report.versions = 91
  assert.equal(await js('document.querySelector(".main-content").scrollWidth <= document.querySelector(".main-content").clientWidth'), true)
}

async function navigation() {
  const routes = {
    'version-control': '版本控制', integrity: '完整性与兼容性', share: '共享包 v1', saves: '存档中心',
    increment: '增量迁移', servers: '服务器管理', shareV2: '配置共享 v2', dedup: '去重仓库',
    thin: '薄版维护', repair: '游戏补缺', 'mod-repair': 'MOD 修复', memory: '内存与显存', targeted: '定向维护', care: '中断'
  }
  for (const [route, keyword] of Object.entries(routes)) {
    await palette(keyword)
    await until(node('[data-utility="' + route + '"][aria-pressed="true"]'))
    assert.equal(await js('document.querySelectorAll("[data-utility][aria-pressed=true]").length'), 1)
    if (route === 'servers') {
      await until(node('[data-server=new]') + '?.matches(":enabled")')
      assert(serverReads >= 2 && serverReads <= 3)
      report.serverReadRecovered = true
    }
  }
  report.routes = Object.keys(routes).length
  await palette('空间')
  await until(node('[data-utility=care][aria-pressed=true]'))
  await until(node('[data-care=overview]'))
  await click('[data-care=overview]')
  await until(node('[data-care=overview-result]'))
  const overview = await js(node('[data-care=overview-result]') + '.textContent')
  assert.match(overview, /MOD 修复/)
  assert.match(overview, /去重转换/)
  report.recovery = true
  await palette('个人备份')
  await until(node('[data-personal-dialog][open]'))
  await palette('', true)
  await click('[data-personal-close]')
  await until('!' + node('[data-personal-dialog]'))
  report.personal = true
  await click('[data-nav=sessions]')
  await click('[data-diagnostic=preview]')
  await until(node('.va-summary pre'))
  const summary = await js(node('.va-summary pre') + '.textContent')
  assert(summary.includes('lua 3') && !summary.includes(secret) && !summary.includes(root) && !summary.includes(id))
  await click('[data-diagnostic=save]')
  await until(node('.va-summary [role=status]'))
  assert.equal(fs.readFileSync(diagnostic, 'utf8'), summary)
  report.diagnostics = true
}

async function run() {
  await import('../out/main/index.js')
  await until(node('[data-welcome-skip]'))
  assert.equal(win.isVisible(), false)
  win.setContentSize(980, 640)
  const dbg = win.webContents.debugger
  dbg.attach('1.3')
  await dbg.sendCommand('Page.enable')
  await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await quota()
  await until(node('.world-library .va-protection') + '?.textContent.includes("退出备份")')
  assert.match(await js(node('.world-library .va-protection') + '.textContent'), /未确认|尚未找到/)
  report.initialProtection = true
  // Model an earlier in-flight read returning after the exit notification.
  // The live game test separately verifies when the main process emits it.
  mockProtection = () => new Promise(resolve => {
    unblockOldRead = () => resolve({ enabled: true, covered: false, note: 'stale-read' })
  })
  win.webContents.send('care:sessionChanged')
  for (let i = 0; i < 100 && !unblockOldRead; i++) await wait(30)
  assert(unblockOldRead)
  mockProtection = () => ({ enabled: true, covered: true, note: 'verified' })
  win.webContents.send('care:sessionChanged')
  const protectionText = node('.world-library .va-protection') + '?.textContent'
  await until(protectionText + '.includes("上次退出时已核验")')
  unblockOldRead()
  await wait(200)
  assert.match(await js(protectionText), /上次退出时已核验/)
  report.lateProtectionDiscarded = true
  mockProtection = undefined
  await versions()
  await navigation()
  // Rendering-only counterpart to the real mid-rename test in world-library.test.ts.
  missingWorld = true
  await palette('控制台')
  await click('[data-world-interrupted] button')
  await until(node('[data-save-interrupted]') + '?.textContent.includes("QAInterrupt")')
  report.missingWorldRecovery = true
  assert.equal(before, fingerprint())
  assert.deepEqual([...unexpected], [])
  assert.equal(win.isVisible(), false)
  report.libraryUnchanged = true
  console.log('ACCESS_FIXTURE=' + JSON.stringify(report))
}
run().then(() => app.exit(0), async error => {
  console.error(error, report, [...unexpected])
  if (win && !win.isDestroyed()) console.error(await js('document.querySelector(".main-content")?.innerText.slice(0,350)').catch(() => 'unavailable'))
  app.exit(1)
})
