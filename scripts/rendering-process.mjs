import { app, ipcMain } from 'electron'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [base, step] = process.argv.slice(2)
assert.equal(realpathSync(dirname(base)), realpathSync(tmpdir()))
assert.match(basename(base), /^pz-render-restart-[a-z0-9]{6}$/i)
assert.equal(realpathSync(base), base)
assert.ok(['enable', 'disable', 'restored'].includes(step))
const root = resolve(import.meta.dirname, '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const main = join(root, 'release', version, 'win-unpacked/resources/app.asar/out/main/index.js')
app.setPath('userData', base)
app.setPath('sessionData', base)
delete process.env.ELECTRON_RENDERER_URL
let disabled = 0
const original = app.disableHardwareAcceleration.bind(app)
app.disableHardwareAcceleration = () => {
  assert.equal(app.isReady(), false)
  disabled++
  original()
}
const callbacks = new Map()
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (key, fn) => {
  if (key.startsWith('rendering:')) callbacks.set(key, fn)
  return handle(key, fn)
}
app.on('browser-window-created', (_, win) => {
  win.loadFile = async () => {}
  win.show = () => {}
})
const fail = error => { console.error(error); app.exit(1) }
await import(pathToFileURL(main).href).catch(fail)
app.whenReady().then(async () => {
  const active = step === 'disable'
  assert.equal(disabled, Number(active))
  assert.deepEqual(await callbacks.get('rendering:inspect')(), { active, next: active })
  if (step !== 'restored') {
    assert.deepEqual(await callbacks.get('rendering:set')(null, !active), { active, next: !active })
  }
  app.exit(0)
}).catch(fail)
