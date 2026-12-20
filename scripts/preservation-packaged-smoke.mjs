// Run with pnpm exec electron scripts/preservation-packaged-smoke.mjs after dist:win.
// Use the release ASAR, including its preload and IPC. Supply only synthetic
// local versions. Disable live Steam discovery for this test process.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { app, ipcMain } from 'electron'

const base = path.resolve(import.meta.dirname, '..')
const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'))
const archive = path.join(base, 'release', version, 'win-unpacked', 'resources', 'app.asar')
const qa = path.join(base, '.qa', version)
fs.mkdirSync(qa, { recursive: true })
const root = fs.mkdtempSync(path.join(qa, 'native-'))
const user = path.join(root, 'electron')
fs.mkdirSync(user)
app.setPath('userData', user)
app.setPath('sessionData', user)
delete process.env.ELECTRON_RENDERER_URL
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, value)
}
const target = path.join(root, 'frozen', 'home')
const donor = path.join(root, 'frozen', 'donor')
const world = path.join(target, 'cache', 'Saves', 'Sandbox', 'Demo')
const player = path.join(world, 'players.db')
const csv = '"RelativePath","Length","SHA256"\r\n'
for (const folder of [target, donor]) {
  const config = {
    ManagerRoot: root, FreezeRoot: folder, Version: '42.21.0', BuildID: '25485521', StorageMode: 'FullCopy',
    CachePath: path.join(folder, 'cache'), GamePath: path.join(folder, 'game'), ManifestPath: path.join(folder, 'manifests')
  }
  write(path.join(folder, 'metadata', 'freeze.json'), JSON.stringify(config))
  write(path.join(config.GamePath, 'fixture'), 'data')
  write(path.join(config.CachePath, 'version.txt'), config.Version)
  write(path.join(config.ManifestPath, 'mods.sha256.csv'), csv)
}
write(player, 'original')
const addition = path.join('mods', 'Sample', '42', 'mod.info')
write(path.join(donor, 'cache', addition), 'name=Sample\nid=Sample\n')
write(path.join(user, 'launcher-settings.json'), JSON.stringify({ managerRoot: root, activeVersionRoot: target, activeSource: 'Frozen' }))

const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (name, fn) => handle(name, name === 'vault:detect-steam' ? () => ({ detected: false, workshopPath: null, cachePath: null }) : fn)
let win
app.on('browser-window-created', (_, window) => {
  win = window
  win.webContents.setBackgroundThrottling(false)
  win.show = () => {}
})
const js = expr => win.webContents.executeJavaScript(expr)
const until = async expr => {
  for (let i = 0; i < 250; i++) {
    if (await js(expr)) return
    await wait(80)
  }
  throw new Error('Timeout ' + expr + ' ' + await js('document.body.innerText.slice(-900)'))
}
const click = async selector => {
  const query = 'document.querySelector(' + JSON.stringify(selector) + ')'
  await until(query + ' && !' + query + '.disabled')
  await js(query + '.click()')
}
const success = () => until("!!document.querySelector('.pv-info.done')")
const capture = async name => {
  await js(`document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).forEach(a => a.finish())`)
  await win.capturePage()
  await wait(450)
  await win.capturePage()
  await wait(150)
  assert.ok(await js('document.body.scrollWidth <= innerWidth && document.querySelector(".main-content").scrollWidth <= document.querySelector(".main-content").clientWidth + 2'))
  write(path.join(root, name + '.png'), (await win.capturePage()).toPNG())
}
const run = async () => {
  await import(pathToFileURL(path.join(archive, 'out', 'main', 'index.js')).href)
  for (let i = 0; i < 150 && !win; i++) await wait(100)
  assert.ok(win)
  await until("location.href.includes('app.asar/out/renderer/') && typeof window.vault?.preservation?.getSaves === 'function'")
  await click('.onboarding-actions .primary-button')
  await click('.console-version-tools button')
  await until("!!document.querySelector('.pv-choice[aria-pressed=true]')")
  await click('.pv-columns .pv-primary')
  await success()
  await capture('history')
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  write(player, 'later')
  await click('.pv-backup .pv-link')
  await click('[data-preview=copy] .pv-primary')
  await success()
  assert.equal(fs.readFileSync(path.join(world + '_restored', 'players.db'), 'utf8'), 'original')
  assert.equal(fs.readFileSync(player, 'utf8'), 'later')
  await click('.pv-backup .warning')
  await until("!!document.querySelector('[data-preview=replace] .pv-primary:disabled')")
  await capture('replacement')
  await click('.pv-ack input')
  await click('[data-preview=replace] .pv-primary')
  await success()
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  assert.equal(await js("document.querySelectorAll('.pv-backup').length"), 2)
  await click('[data-utility=increment]')
  await click('.pv-source .pv-primary')
  await click('.pv-choice input')
  await capture('increment')
  await click('.mod-transfer .pv-primary')
  await success()
  const installed = path.join(target, 'cache', addition)
  assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(path.join(donor, 'cache', addition), 'utf8'))
  await click('.pv-history .warning')
  await click('.pv-history .pv-actions .warning')
  await success()
  assert.ok(!fs.existsSync(installed))
  assert.equal(fs.readFileSync(path.join(target, 'manifests', 'mods.sha256.csv'), 'utf8'), csv)
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  const rawFiles = createRequire(import.meta.url)('original-fs')
  const hash = createHash('sha256').update(rawFiles.readFileSync(archive)).digest('hex')
  console.log('PACKAGED_PRESERVATION_PASS', JSON.stringify({ version, hash, root, backup: true, copy: true, replace: true, increment: true, rollback: true }))
}
run().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
