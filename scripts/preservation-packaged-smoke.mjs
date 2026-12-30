// Run with pnpm exec electron scripts/preservation-packaged-smoke.mjs after dist:win.
// Use the release ASAR, including its preload and IPC. Supply only synthetic
// local versions. Disable automatic Steam discovery for this test process.
// --public checks fixed public sample IDs and downloads a GitHub ZIP, without
// starting Steam or importing that ZIP. --workshop reads local metadata only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { app, dialog, ipcMain } from 'electron'
import { ZipFile } from 'yazl'

const base = path.resolve(import.meta.dirname, '..')
const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'))
const archive = path.join(base, 'release', version, 'win-unpacked', 'resources', 'app.asar')
const welcome = process.argv.includes('--welcome')
const sessionLoads = process.argv.includes('--session-loads')
const graphics = process.argv.includes('--graphics')
const personalBackup = process.argv.includes('--personal-backup')
const cancelGuard = process.argv.includes('--cancel-guard')
const saveZip = process.argv.includes('--save-zip')
const interrupted = process.argv.includes('--interrupted')
if ((interrupted || welcome || cancelGuard || personalBackup || saveZip || graphics || sessionLoads) && (process.argv.includes('--public') || process.argv.includes('--workshop'))) {
  throw new Error('Session history smoke must run in isolation')
}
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
    ManagerRoot: root, FreezeRoot: folder, StorageMode: 'FullCopy',
    Version: graphics ? '42.23.0' : '42.21.0', BuildID: graphics ? '27379912' : '25485521',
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

// These synthetic worlds exercise the real guard without loading the user's
// Steam library. Only the three registry reads for client location are stubbed.
if (!process.argv.includes('--workshop') && !process.argv.includes('--public')) {
  const cp = (await import('node:child_process')).default
  const { promisify } = await import('node:util')
  const query = promisify(cp.execFile)
  const client = path.join(root, 'fixture-client')
  fs.mkdirSync(client)
  // Frozen checks require a regular client file. This inert marker lets the
  // guard inspect the fixture without resolving a real Steam installation.
  write(path.join(client, 'steam.exe'), 'fixture only')
  const isolated = async (program, args, options) => {
    if (program === 'reg.exe' && args[0] === 'query' && args[1].endsWith('\\Valve\\Steam')) {
      return { stdout: args.at(-1) + '    REG_SZ    ' + client + '\n', stderr: '' }
    }
    return query(program, args, options)
  }
  const original = cp.execFile
  cp.execFile = Object.assign((...args) => original(...args), { [promisify.custom]: isolated })
  const { syncBuiltinESMExports } = await import('node:module')
  syncBuiltinESMExports()
}

const handle = ipcMain.handle.bind(ipcMain)
let hideRoot = welcome
ipcMain.handle = (name, fn) => {
  if (name === 'vault:detect-steam') return handle(name, () => ({ detected: false, workshopPath: null, cachePath: null }))
  if (welcome && name === 'vault:get-snapshot') return handle(name, async (...args) => {
    const value = await fn(...args)
    return hideRoot ? { ...value, managerRoot: null } : value
  })
  return handle(name, fn)
}
let win
let previewWindow
app.on('browser-window-created', (_, window) => {
  // Test a fully configured, loaded preview without showing it on the desktop.
  window.show = () => {}
  window.focus = () => {}
  if (interrupted || welcome || cancelGuard || sessionLoads || graphics || personalBackup || saveZip) {
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.session.webRequest.onBeforeRequest((request, callback) => {
      callback({ cancel: !/^(file|data|blob|devtools):/.test(request.url) })
    })
  }
  window.on('show', () => { window.hide(); throw new Error('Unexpected visible window in the isolated smoke test') })
  if (win) { window.showInactive = () => { previewWindow = window }; return }
  win = window
  win.showInactive = () => {}
  win.webContents.setBackgroundThrottling(false)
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
const packageSmoke = async () => {
  const files = [
    ['42/mod.info', 'name=QA Local Package\nid=QA_Local_Package\n'],
    ['42/media/lua/client/fixture.lua', '-- inert smoke fixture\n']
  ]
  const zip = new ZipFile()
  for (const [name, data] of files) zip.addBuffer(Buffer.from(data), 'demo/' + name)
  zip.end()
  const source = path.join(root, 'local-fixture.zip')
  const bytes = await buffer(zip.outputStream)
  write(source, bytes)
  const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase()
  const baseline = path.join(target, 'manifests', 'mods.sha256.csv')
  const mods = path.join(target, 'cache', 'mods')
  const managed = () => js('window.vault.packages.installed(' + JSON.stringify(target) + ')')
  const readMods = () => fs.existsSync(mods) ? fs.readdirSync(mods).sort() : []
  const before = readMods()
  await click('[data-nav=downloads]')
  await until("!!document.querySelector('[data-workspace=downloads] .dl-empty')")
  assert.equal((await managed()).length, 0)
  // Stub only the OS picker. The ASAR must handle import, hashing, preview
  // and installation through the real renderer, preload and IPC handlers.
  const picker = dialog.showOpenDialog
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    await click('[data-download=import]')
    await until("!!document.querySelector('.dl-record .dl-status.completed')")
  } finally { dialog.showOpenDialog = picker }
  const tasks = await js('window.vault.downloads.list()')
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].source, 'Local')
  assert.equal(tasks[0].status, 'completed')
  assert.equal(tasks[0].sha256, digest(bytes))
  assert.deepEqual(fs.readFileSync(source), bytes)
  // Preview must use the isolated copy even when the source moves.
  fs.renameSync(source, source + '.original')
  await click('[data-download=preview]')
  await click('[data-download=plan] .dl-check input')
  await until("!!document.querySelector('[data-download=trust]:enabled')")
  assert.ok(await js("!!document.querySelector('[data-download=apply]:disabled')"))
  assert.deepEqual(readMods(), before)
  assert.equal(fs.readFileSync(baseline, 'utf8'), csv)
  await capture('download-plan')
  await click('[data-download=trust]')
  if (interrupted) {
    const marker = path.join(target, 'reports', 'mod-packages', 'pending.json')
    const unlink = fs.promises.unlink
    let failed = false
    fs.promises.unlink = async file => {
      if (file === marker) { failed = true; throw new Error('fixture interruption') }
      await unlink(file)
    }
    try {
      await click('[data-download=apply]')
      await until("document.body.innerText.includes('待处理标记无法清除')")
      assert.ok(failed && fs.existsSync(marker))
    } finally { fs.promises.unlink = unlink }
    const installed = fs.readFileSync(baseline, 'utf8')
    assert.notEqual(installed, csv)
    await click('[data-nav=maintenance]')
    await click('[data-utility=care]')
    await click('[data-care=scan]')
    await click('[data-care=entry] button')
    await until("!!document.querySelector('.care .pv-plan .pv-primary:disabled')")
    await js("document.querySelector('.care .pv-plan').scrollIntoView({block:'center'})")
    await capture('interrupted')
    await click('.care .pv-ack input')
    await click('.care .pv-plan .pv-primary')
    await until("!!document.querySelector('[data-care=clear]')")
    assert.equal(fs.existsSync(marker), false)
    assert.equal(fs.readFileSync(baseline, 'utf8'), installed)
    assert.equal((await managed())[0].modId, 'QA_Local_Package')
    assert.equal(fs.readFileSync(player, 'utf8'), 'original')
    assert.ok(!win.isVisible())
    console.log('INTERRUPTED_PACKAGED_PASS', JSON.stringify({ version, root, ledgerRetained: true }))
    return
  }
  await click('[data-download=apply]')
  await until("!!document.querySelector('[data-download=uninstall]:enabled')")
  assert.ok(await js("!!document.querySelector('[data-download=installed][aria-pressed=true]')"))
  const rows = await managed()
  assert.equal(rows.length, 1)
  const [mod] = rows
  assert.equal(mod.modId, 'QA_Local_Package')
  assert.equal(mod.files, files.length)
  assert.equal(mod.task.id, tasks[0].id)
  assert.equal(mod.task.sha256, digest(bytes))
  assert.equal(path.basename(mod.directory), mod.directory)
  assert.deepEqual(readMods(), [...before, mod.directory].sort())
  const expected = files.map(([name, data]) => {
    const relative = path.join(mod.directory, name)
    assert.equal(fs.readFileSync(path.join(mods, relative), 'utf8'), data)
    return '"' + relative + '","' + Buffer.byteLength(data) + '","' + digest(data) + '"'
  })
  const actual = fs.readFileSync(baseline, 'utf8').trimEnd().split(/\r?\n/)
  assert.equal(actual.shift(), csv.trimEnd())
  assert.deepEqual(actual.sort(), expected.sort())
  await capture('downloads')
  await click('[data-download=uninstall]')
  await until("!!document.querySelector('[data-download=confirm-change]')")
  assert.ok(fs.existsSync(path.join(mods, mod.directory)))
  await click('[data-download=confirm-change]')
  await until("!!document.querySelector('[data-download=installed][aria-pressed=true]:enabled') && !!document.querySelector('.dl-workspace .dl-empty')")
  assert.equal((await managed()).length, 0)
  assert.deepEqual(readMods(), before)
  assert.equal(fs.readFileSync(baseline, 'utf8'), csv)
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  await click('[data-nav=sessions]')
  await until("document.querySelector('[data-workspace=sessions] h2')?.textContent === '尚未记录启动会话'")
  assert.equal((await js('window.vault.sessions()')).length, 0)
  assert.ok(await js("!document.querySelector('[data-workspace=sessions] [role=alert]')"))
  await capture('sessions')
}
async function publicSources() {
  await click('[data-nav=downloads]')
  const lookup = async (platform, text) => {
    await click('[data-source=' + platform + ']')
    await until("!!document.querySelector('[data-source=" + platform + "][aria-pressed=true]')")
    await js(`(() => {
      const input = document.querySelector('.dl-form input[type=search]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await click('[data-download=search]')
    await until("!!document.querySelector('.dl-result') && !document.querySelector('[data-download=search]').disabled")
  }
  assert.equal(await js('window.vault.downloads.nexusStatus()'), 'unconfigured')
  await lookup('Nexus', '535')
  await until("document.querySelector('.dl-result').innerText.includes('1163')")
  assert(!await js("!!document.querySelector('[data-download=start]')"))
  await capture('public-nexus')
  await lookup('Steam', '2169435993')
  await until("document.querySelector('.dl-result').innerText.includes('Mod Options')")
  assert(!await js("!!document.querySelector('[data-download=start]')"))
  await capture('public-steam')
  await lookup('GitHub', 'codyduong/PlumbingFixed')
  await click('[data-download=start]')
  await until("Array.from(document.querySelectorAll('.dl-record')).some(row => row.innerText.includes('PlumbingFixed') && row.querySelector('.dl-status.completed'))")
  const tasks = await js('window.vault.downloads.list()')
  const mod = tasks.find(task => task.repository === 'codyduong/PlumbingFixed')
  assert.ok(mod && mod.status === 'completed' && mod.source === 'GitHub')
  const bytes = fs.readFileSync(path.join(user, 'mod-downloads', mod.id, 'package.zip'))
  const record = JSON.parse(fs.readFileSync(path.join(user, 'mod-downloads', mod.id, 'task.json'), 'utf8'))
  assert.equal(record.expected, createHash('sha256').update(bytes).digest('hex').toUpperCase())
  await capture('public-download')
  console.log('PACKAGED_PUBLIC_PASS', JSON.stringify({ steamDetail: true, nexusFile: '1163', version: mod.version, bytes: bytes.length, digest: record.expected }))
}

async function workshopPreview() {
  await click('[data-nav=downloads]')
  await click('[data-source=Steam]')
  await click('[data-download=workshop]')
  await until("!!document.querySelector('[data-download=migrate-workshop]:enabled')")
  const count = await js("document.querySelectorAll('.dl-result').length")
  const matched = await js("Array.from(document.querySelectorAll('[data-download=client-signal]')).filter(el => el.textContent.includes('当前用户匹配')).length")
  await click('[data-download=track]')
  await until("document.querySelector('[data-download=tracking]')?.textContent.includes('已检查')")
  assert.equal(await js("document.querySelectorAll('[data-download=tracking]').length"), 1)
  await click('[data-download=refresh-local]')
  await until("!!document.querySelector('[data-download=refresh-local]:enabled')")
  await click('[data-download=stop-tracking]')
  await until("!document.querySelector('[data-download=tracking]')")
  assert.equal(await js("document.querySelectorAll('.dl-result').length"), count)
  await click('[data-download=migrate-workshop]')
  await until("document.querySelector('.pv-source select')?.value.startsWith('Workshop:') && !!document.querySelector('.mod-transfer .pv-choice input')")
  const checked = await js("document.querySelectorAll('.mod-transfer .pv-choice input:checked').length")
  const mismatched = await js("Array.from(document.querySelectorAll('.mod-transfer .pv-choice')).filter(row => !row.innerText.includes(document.querySelector('.pv-source select').value.split(':')[1])).length")
  assert.equal(checked, 0)
  assert.equal(mismatched, 0)
  console.log('PACKAGED_WORKSHOP_PASS', JSON.stringify({ count, matched, tracked: 1, stopped: true, checked, mismatched }))
}

const run = async () => {
  await import(pathToFileURL(path.join(archive, 'out', 'main', 'index.js')).href)
  for (let i = 0; i < 150 && !win; i++) await wait(100)
  assert.ok(win)
  await until("location.href.includes('app.asar/out/renderer/') && typeof window.vault?.preservation?.getSaves === 'function'")
  if (welcome) {
    const { exerciseWelcome } = await import('./welcome-packaged-fixture.mjs')
    await exerciseWelcome({ js, win, until, click, capture, root, target, player, dialog, connect: () => { hideRoot = false } })
    console.log('WELCOME_PACKAGED_PASS', JSON.stringify({ version, root, routes: 4, reload: true, cancel: true, skip: true }))
    return
  }
  for (const step of [1, 2, 3]) {
    await until("!!document.querySelector('[data-welcome-step=\"" + step + "\"]')")
    await click('[data-welcome-next]')
  }
  await until("!document.querySelector('.welcome-guide')")
  assert.ok(await js("typeof window.vault.runAction === 'undefined' && typeof window.vault.guard.launch === 'function'"))
  if (interrupted) return packageSmoke()
  if (cancelGuard) {
    // Hold one real guard I/O request. The inert marker also prevents a
    // launch if cancellation fails. No renderer or IPC handlers are mocked.
    const pending = path.join(target, 'reports', 'mod-packages', 'pending.json')
    write(pending, '{}')
    const realStat = fs.promises.lstat
    let unblock, waiting = false, finished = false
    const delayed = new Promise(resolve => { unblock = resolve })
    fs.promises.lstat = async (file, ...options) => {
      if (file !== pending || waiting) return realStat(file, ...options)
      waiting = true
      await delayed
      try { return await realStat(file, ...options) } finally { finished = true }
    }
    try {
      await click('.hero-actions .launch-button')
      for (let n = 0; n < 150 && !waiting; n++) await wait(60)
      assert.ok(waiting)
      await until("document.querySelector('.la-progress button')?.textContent === '取消检查'")
      await capture('guard-cancel')
      await click('.la-progress button')
      await until("document.querySelector('[role=alert].la-message')?.textContent.includes('已取消')")
      assert.equal(finished, false)
      assert.equal(await js("!!document.querySelector('[data-guard-launch]')"), false)
      await click('[data-guard-rediscover]')
      await until("document.querySelector('[role=alert].la-message')?.textContent.includes('等待磁盘')")
    } finally {
      fs.promises.lstat = realStat
      unblock()
    }
    for (let i = 0; i < 100 && !finished; i++) await wait(30)
    assert.ok(finished)
    await wait(150)
    await click('[data-guard-rediscover]')
    await until("!!document.querySelector('[data-guard-launch]:disabled') && document.body.innerText.includes('未完成的 MOD 事务')")
    assert.equal(fs.readFileSync(pending, 'utf8'), '{}')
    assert.equal(win.isVisible(), false)
    console.log('CANCEL_GUARD_PACKAGED_PASS', JSON.stringify({ version, root }))
    return
  }
  if (sessionLoads) {
    const { exerciseSessionLoads } = await import('./session-loads-fixture.mjs')
    assert.ok(!win.isVisible())
    const rawFiles = createRequire(import.meta.url)('original-fs')
    const hash = createHash('sha256').update(rawFiles.readFileSync(archive)).digest('hex')
    const checks = await exerciseSessionLoads({ js, click, until, capture, root, user, write })
    assert.ok(!win.isVisible())
    console.log('SESSION_LOADS_PACKAGED_PASS', JSON.stringify({ version, hash, root, ...checks }))
    return
  }
  if (saveZip) {
    assert.ok(!win.isVisible())
    const file = path.join(root, 'World 另存.zip')
    const originalPicker = dialog.showSaveDialog
    const originalOpen = dialog.showOpenDialog
    let calls = 0
    try {
      dialog.showSaveDialog = async options => {
        assert.match(options.defaultPath, /^PZ-Demo-.*\.zip$/)
        return ++calls === 1 ? { canceled: true } : { canceled: false, filePath: file }
      }
      await click('.console-version-tools button')
      await click('[data-export-save-zip]')
      await until("!!document.querySelector('[data-export-save-zip]:enabled')")
      assert.equal(calls, 1)
      assert.ok(!fs.existsSync(file))
      await click('[data-export-save-zip]')
      await success()
      assert.equal(calls, 2)
      assert.ok(await js("document.querySelector('.pv-info.done').textContent.includes('World 另存.zip')"))
      assert.ok(!await js("!!document.querySelector('.pv-backup')"))
      await capture('world-zip')
      const digest = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
      const hash = digest()
      await click('[data-export-save-zip]')
      await until("document.querySelector('.pv-info.failure')?.textContent.includes('拒绝覆盖')")
      assert.equal(calls, 3)
      assert.equal(digest(), hash)
      assert.equal(fs.readFileSync(player, 'utf8'), 'original')
      assert.ok(!win.isVisible())
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
      await click('[data-care=zip]')
      await until("!!document.querySelector('[data-care=import]:disabled')")
      assert.equal(fs.existsSync(world + '_imported'), false)
      await js("document.querySelector('[data-care=zip-preview]').scrollIntoView({block:'center'})")
      await capture('zip-preview')
      await click('[data-care=zip-preview] input')
      await click('[data-care=import]')
      await success()
      assert.equal(fs.readFileSync(path.join(world + '_imported', 'players.db'), 'utf8'), 'original')
      assert.equal(fs.readFileSync(player, 'utf8'), 'original')
      for (let i = 1; i <= 2; i++) {
        await click('.pv-columns article:first-child .pv-primary')
        await until("document.querySelectorAll('.pv-backup').length === " + i)
      }
      await click('[data-utility=care]')
      await click('[data-care=scan]')
      await until("!!document.querySelector('[data-care=clear]')")
      const pending = path.join(donor, 'reports','mod-packages','pending.json')
      write(pending, '{}')
      await click('[data-care=scan]')
      await until("!!document.querySelector('[data-care=entry]')")
      assert.equal(await js("document.querySelector('[data-care=entry] button') === null"), true)
      assert.equal(fs.readFileSync(pending, 'utf8'), '{}')
      assert.ok(await js("document.querySelector('[data-care=entry]').innerText.includes('记录不完整')"))
      await click('[data-care=space]')
      await click('[data-care=preview]')
      await until("!!document.querySelector('[data-care=recycle]:disabled')")
      await click('[data-care=ack]')
      await until("!!document.querySelector('[data-care=recycle]:enabled')")
      await capture('maintenance-tools')
      await js("document.querySelector('.care-summary').scrollIntoView({block:'start'})")
      await capture('backup-space')
      await click('[data-care=cancel]')
      assert.equal(fs.readdirSync(path.join(root,'save-backups')).length, 2)
      await click('[aria-label="设置"]')
      await until("document.querySelector('[data-care=toggle]')?.getAttribute('aria-checked') === 'false'")
      await click('[data-care=toggle]')
      await until("document.querySelector('[data-care=toggle]')?.getAttribute('aria-checked') === 'true'")
      await js("const input = document.querySelector('[data-care=keep]'); input.value='3'; input.dispatchEvent(new Event('change',{bubbles:true}))")
      await until("document.querySelector('[data-care=keep]:enabled')?.value === '3'")
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(user,'exit-backup.json'),'utf8')), {enabled:true,keep:3})
      await js("document.querySelector('[data-care=keep]').scrollIntoView({block:'center'})")
      await capture('exit-settings')
      assert.ok(!win.isVisible())
      console.log('SAVE_ZIP_PACKAGED_PASS', JSON.stringify({ version, root, hash, cancelled: true, noOverwrite: true,
        importedCopy: true, manualReview: true, protectLatest: true, autoSettings: true }))
    } finally { dialog.showSaveDialog = originalPicker; dialog.showOpenDialog = originalOpen }
    return
  }
  if (personalBackup) {
    const { exercisePersonalBackup } = await import('./personal-backup-fixture.mjs')
    assert.ok(!win.isVisible())
    const checks = await exercisePersonalBackup({ js, click, until, capture, root, target, write })
    assert.ok(!win.isVisible())
    console.log('PERSONAL_BACKUP_PACKAGED_PASS', JSON.stringify({ version, root, ...checks }))
    return
  }
  if (graphics) {
    const ini = path.join(target, 'cache', 'options.ini')
    const original = 'width=1280\r\ntextureCompression=false\r\nsimpleWeaponTextures=false\r\nmodelTextureMipmaps=true\r\n'
    write(ini, original)
    await click('[data-nav=maintenance]')
    await click('[data-utility=memory]')
    await until("!!document.querySelector('[data-runtime=current]')")
    const graphicsClick = key => click('[data-graphics=' + key + ']')
    await until("!!document.querySelector('[data-rendering] button')")
    await click('[data-rendering] button')
    await until("document.querySelector('[data-rendering]').textContent.includes('完全退出并重启')")
    assert.equal(JSON.parse(fs.readFileSync(path.join(user, 'launcher-rendering.json'), 'utf8')).software, true)
    await click('[data-rendering] button')
    await until("!document.querySelector('[data-rendering]').textContent.includes('完全退出并重启')")
    assert.equal(JSON.parse(fs.readFileSync(path.join(user, 'launcher-rendering.json'), 'utf8')).software, false)
    await graphicsClick('inspect')
    await graphicsClick('optimize')
    await capture('graphics-preview')
    await graphicsClick('cancel')
    assert.equal(fs.readFileSync(ini, 'utf8'), original)
    await graphicsClick('optimize')
    await graphicsClick('confirm')
    await until("!!document.querySelector('[data-graphics=result]')")
    assert.equal(fs.readFileSync(ini, 'utf8'), original.replaceAll('=false', '=true').replace('Mipmaps=true', 'Mipmaps=false'))
    await graphicsClick('restore')
    await graphicsClick('confirm')
    await until("document.querySelector('[data-graphics=result]')?.textContent.includes('恢复')")
    assert.equal(fs.readFileSync(ini, 'utf8'), original)
    const fixture = original + 'maxTextureSize=1\r\nmaxVehicleTextureSize=3\r\nsimpleClothingTextures=1\r\nperfSkybox=1\r\nwater=0\r\n'
    write(ini, fixture)
    await graphicsClick('inspect')
    await graphicsClick('conservative')
    await until("!!document.querySelector('[data-graphics-field=maxVehicleTextureSize]')")
    assert.match(await js("document.querySelector('[data-graphics-field=maxVehicleTextureSize]').textContent"), /1024.*256/)
    assert.equal(fs.readFileSync(ini, 'utf8'), fixture)
    await capture('graphics-conservative')
    await graphicsClick('confirm')
    await until("!!document.querySelector('[data-graphics=result]')")
    assert.equal(fs.readFileSync(ini, 'utf8'), original.replaceAll('=false', '=true').replace('Mipmaps=true', 'Mipmaps=false') +
      'maxTextureSize=1\r\nmaxVehicleTextureSize=1\r\nsimpleClothingTextures=3\r\nperfSkybox=2\r\nwater=2\r\n')
    await graphicsClick('restore')
    await graphicsClick('confirm')
    await until("document.querySelector('[data-graphics=result]')?.textContent.includes('恢复')")
    assert.equal(fs.readFileSync(ini, 'utf8'), fixture)
    assert.equal(win.isVisible(), false)
    console.log('GRAPHICS_PACKAGED_PASS', root)
    return
  }
  if (process.argv.includes('--themes')) {
    const { exerciseThemes } = await import('./themes-packaged-fixture.mjs')
    const resize = async (w, h) => {
      assert.ok(!win.isVisible())
      win.setContentSize(w, h)
      await until('innerWidth === ' + w + ' && innerHeight === ' + h)
    }
    const reload = async () => {
      assert.ok(!win.isVisible())
      const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve))
      win.webContents.reload()
      await loaded
    }
    return exerciseThemes({ js, click, until, capture, root, target, write, resize, reload })
  }
  if (process.argv.includes('--snapshots')) {
    const { exerciseWorldSnapshots } = await import('./world-snapshots-packaged-fixture.mjs')
    return exerciseWorldSnapshots({ js, click, until, capture, root, target, write })
  }
  if (process.argv.includes('--mod-repair')) {
    const { exerciseModRepair } = await import('./mod-repair-packaged-fixture.mjs')
    return exerciseModRepair({ js, click, until, capture, root, target, write })
  }
  if (process.argv.includes('--home')) {
    const { exerciseHome } = await import('./home-packaged-fixture.mjs')
    return exerciseHome({ js, click, until, capture, root, target, write })
  }
  // An interrupted installation must block before Steam discovery or dispatch.
  const pending = path.join(target, 'reports', 'mod-packages', 'pending.json')
  write(pending, '{}')
  await click('.hero-actions .launch-button')
  await until("!!document.querySelector('[data-guard-launch]:disabled') && document.body.innerText.includes('未完成的 MOD 事务')")
  assert.equal(fs.readFileSync(pending, 'utf8'), '{}')
  await capture('guard-interrupted')
  await click('[data-workspace=guard] .page-heading button')
  fs.unlinkSync(pending)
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
  if (process.argv.includes('--library')) {
    const { exerciseLibrary } = await import('./library-packaged-smoke.mjs')
    await exerciseLibrary({ js, click, until, capture, root, target, player, write })
  }
  await packageSmoke()
  if (process.argv.includes('--p3')) {
    const { exerciseAgents } = await import('./agent-packaged-fixture.mjs')
    await exerciseAgents({ js, click, until, capture, root, target, write })
    const { desktopChecks } = await import('./desktop-packaged-fixture.mjs')
    await desktopChecks({ js, click, until, capture, root, target, write, overlay: () => previewWindow })
  }
  if (process.argv.includes('--public')) await publicSources()
  if (process.argv.includes('--workshop')) await workshopPreview()
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  assert.equal(fs.readFileSync(path.join(target, 'manifests', 'mods.sha256.csv'), 'utf8'), csv)
  if (process.argv.includes('--p1-worlds')) {
    const tools = { js, click, until, capture, root, target, write }
    const { exerciseGameRepair } = await import('./game-repair-packaged-fixture.mjs')
    const { exerciseWorlds } = await import('./world-packaged-fixture.mjs')
    const { exerciseThin } = await import('./thin-packaged-fixture.mjs')
    await click('[data-nav=maintenance]')
    await exerciseGameRepair(tools)
    await exerciseWorlds(tools)
    await exerciseThin(tools)
  }
  const rawFiles = createRequire(import.meta.url)('original-fs')
  const hash = createHash('sha256').update(rawFiles.readFileSync(archive)).digest('hex')
  console.log('PACKAGED_PRESERVATION_PASS', JSON.stringify({
    version, hash, root, backup: true, copy: true, replace: true, increment: true, rollback: true,
    guardBlocked: true, localZip: true, luaConsent: true, installed: true, baseline: true, uninstall: true, emptySessions: true
  }))
}
run().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
