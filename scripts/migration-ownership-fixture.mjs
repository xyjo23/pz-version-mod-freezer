// Run after pnpm build. Hold the main-process response after B is on disk,
// while React still knows A, then exercise both the button and the preload.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { app, dialog, ipcMain } from 'electron'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-library-check-'))
assert.match(root, /^[\x20-\x7e]+$/, 'Set TEMP to an ASCII path for the migration fixture.')
const A = path.join(root, 'A')
const B = path.join(root, 'B')
const user = path.join(root, 'user')
fs.mkdirSync(user)
app.setPath('userData', user)
app.setPath('sessionData', user)
delete process.env.ELECTRON_RENDERER_URL
const settings = path.join(user, 'launcher-settings.json')
const source = path.join(A, 'frozen', 'home')
const metadata = path.join(source, 'metadata', 'freeze.json')
const game = path.join(source, 'game')
const cache = path.join(source, 'cache')
for (const dir of [path.dirname(metadata), game, cache, path.join(B, 'frozen')]) fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(metadata, JSON.stringify({
  ManagerRoot: A, FreezeRoot: source, GamePath: game, CachePath: cache,
  DisplayName: 'Home', Version: '42.23.0', StorageMode: 'FullCopy'
}))
fs.writeFileSync(path.join(game, 'fixture.txt'), 'Home')
fs.writeFileSync(settings, JSON.stringify({ managerRoot: A, activeSource: 'Frozen', activeVersionRoot: source }))

let window, resume, attempt, result
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (name, fn) => handle(name, async (...args) => {
  if (name === 'vault:detect-steam') return { detected: false }
  if (name === 'vault:preview-migration' && args[1]?.sourceType === 'Steam') return null
  if (name === 'vault:execute-migration') assert.equal(args[1]?.sourceType, 'Frozen')
  const response = await fn(...args)
  if (name === 'vault:preview-migration' && response?.confirmationToken) attempt = { ...args[1], confirmationToken: response.confirmationToken }
  if (name === 'vault:choose-root') await new Promise(done => { resume = done })
  if (name === 'vault:execute-migration') result = response
  return response
})
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [B] })
app.on('browser-window-created', (_, win) => {
  win.focus = win.show = win.showInactive = () => {}
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.setBackgroundThrottling(false)
  win.webContents.session.webRequest.onBeforeRequest((req, cb) => cb({ cancel: !/^(file|data|blob):/.test(req.url) }))
  window ??= win
})

const js = expression => window.webContents.executeJavaScript(expression)
async function until(check, title) {
  for (let i = 0; i < 240; ++i) {
    if (await check()) return
    await wait(60)
  }
  throw new Error('Timeout: ' + title)
}
async function click(selector) {
  const node = 'document.querySelector(' + JSON.stringify(selector) + ')'
  await until(() => window && js(node + '?.matches(":enabled")'), selector)
  await js(node + '.click()')
}
function fill(selector, value) {
  return js(`(() => {
    const n = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(n), 'value').set.call(n, ${JSON.stringify(value)})
    n.dispatchEvent(new Event(n.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
}
const plan = () => js('document.querySelector(".migration-preview.ready .preview-path code")?.textContent')

async function run() {
  await import('../out/main/index.js')
  await click('[data-welcome-skip]')
  await click('[data-nav=maintenance]')
  await click('[data-utility=version-control]')
  await click('.source-choices button:nth-child(2)')
  const id = await js('window.vault.listVersions().then(items => items.find(v => v.isActive).id)')
  await until(() => js('!!document.querySelector(".migration-workflow select option:checked")'), 'sources')
  await fill('.migration-workflow select', id)
  await fill('.migration-workflow input', 'MoveTest')
  await until(async () => (await plan())?.startsWith(A), 'first preview')
  const initial = await plan()
  const stale = attempt
  assert(stale.confirmationToken)
  await click('.destination-row button')
  await until(() => resume, 'delayed root change')
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).managerRoot, B)
  assert.equal(await plan(), undefined)
  assert(await js('document.querySelector(".migration-execute").disabled'))
  await js('document.querySelector(".migration-execute").click()')
  assert(!result)
  const denied = await js('window.vault.executeMigration(' + JSON.stringify(stale) + ')')
  assert.equal(denied.ok, false)
  assert.match(denied.output, /重新预检/)
  assert(!fs.existsSync(initial) && !fs.existsSync(path.join(B, 'frozen', path.basename(initial))))
  result = null
  resume()
  await until(async () => (await plan())?.startsWith(B), 'new preview')
  const approved = await plan()
  assert.notEqual(attempt.confirmationToken, stale.confirmationToken)
  await click('.migration-execute')
  await until(() => result, 'commit')
  assert(result.ok, result.output)
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).activeVersionRoot, approved)
  assert(!fs.existsSync(initial))
  assert.equal(fs.readFileSync(path.join(approved, 'game', 'fixture.txt'), 'utf8'), 'Home')
  console.log('MIGRATION_OWNERSHIP_UI=' + JSON.stringify({ root, disabledDuringDelay: true, staleTokenRejected: true, freshPreviewActivatedB: true }))
}
run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
