import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dialog } from 'electron'
import { fixtureIdentity } from './fixture-identity.mjs'

// Only the system pickers are replaced. All plans, writes and integrity
// checks go through the packaged renderer, preload and main process.
export async function exercisePersonalBackup({ js, click, until, capture, root, target, write }) {
  assert.equal(path.dirname(path.dirname(root)), path.resolve(import.meta.dirname, '../.qa'))
  assert.match(path.basename(root), /^native-[a-zA-Z0-9]+$/)
  assert.equal(target, path.join(root, 'frozen', 'home'))
  const active = async () => (await js('window.vault.getSnapshot()')).config.FreezeRoot
  assert.equal(await active(), target)
  assert.ok(await js("typeof window.vault.personalBackup?.preview === 'function'"))
  const world = base => path.join(base, 'cache', 'Saves', 'Sandbox', 'Demo')
  const read = file => fs.readFileSync(file, 'utf8')
  const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase()
  const meta = path.join(target, 'metadata', 'freeze.json')
  const header = '"RelativePath","Length","SHA256"\r\n'
  for (const dir of [root, target, world(target), path.join(target, 'game'), path.join(target, 'manifests')]) {
    assert.equal(path.relative(dir, fs.realpathSync(dir)), '')
  }
  assert.equal(read(path.join(world(target), 'players.db')), 'original')
  assert.equal(read(path.join(target, 'manifests', 'mods.sha256.csv')), header)
  const jar = await fixtureIdentity()
  const game = [
    ['fixture', 'data'],
    ['ProjectZomboid64.exe', 'inert test file'],
    ['projectzomboid.jar', jar],
    ['media/lua/client/fixture.lua', '-- inert fixture\n']
  ]
  const mods = [
    ['Sample/42/mod.info', 'name=Sample\nid=Sample\n'],
    ['Other/42/mod.info', 'name=Other\nid=Other\n'],
    ['Other/42/media/未启用.bin', Buffer.alloc(4 * 1024 * 1024 + 123, 71)]
  ]
  const cache = [
    ['Saves/Sandbox/Demo/players.db', 'original'],
    ['Saves/Sandbox/Demo/map_ver.bin', 'fixture'],
    ['Saves/Sandbox/Demo/mods.txt', 'VERSION = 1,\nmods\n{\n  mod = Sample,\n}\n'],
    ['options.ini', 'width=1280\n']
  ]
  const groups = [['game', game], ['cache/mods', mods], ['cache', cache]]
  for (const [folder, files] of groups) {
    let manifest = header
    for (const [name, data] of files) {
      const file = path.join(target, folder, name)
      if (fs.existsSync(file)) assert.deepEqual(fs.readFileSync(file), Buffer.from(data))
      else write(file, data)
      manifest += '"' + path.normalize(name) + '","' + Buffer.byteLength(data) + '","' + digest(data) + '"\r\n'
    }
    if (folder !== 'cache') write(path.join(target, 'manifests', path.basename(folder) + '.sha256.csv'), manifest)
  }
  write(meta, JSON.stringify({ ...JSON.parse(read(meta)), GameJarSHA256: digest(jar) }))
  write(path.join(target, 'cache', 'console.txt'), 'private log')
  write(path.join(target, 'game', 'ZombieBuddy.jar'), 'inert component outside the game baseline')
  const file = path.join(root, '个人备份', 'Sandbox Demo - 完整个人环境.pzbackup')
  fs.mkdirSync(path.dirname(file))
  const broken = path.join(root, '损坏.pzbackup')
  const parked = path.join(root, 'parked-world')
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const text = selector => js(query(selector) + '?.textContent')
  const exists = selector => js('!!' + query(selector))
  const alert = '[data-personal-dialog] [role=alert], .wl-error'
  const expect = async selector => {
    await until('!!' + query(selector + ', ' + alert))
    const error = await text(alert)
    assert.ok(!error, error)
  }
  const preview = async action => {
    await click('[data-personal-' + action + ']')
    await expect('[data-personal-plan=' + action + ']')
    assert.ok(await exists('[data-personal-confirm]:not(:checked)'))
    assert.ok(await exists('[data-personal-apply]:disabled'))
    assert.equal(await text('[data-personal-plan] ol'), 'Sample')
    assert.match(await text('[data-personal-plan] details ul'), /隔离/)
    assert.ok(await js("Array.from(document.querySelectorAll('.pb-dialog, .pb-body')).every(el => el.scrollWidth <= el.clientWidth + 1)"))
    const dest = await text('[data-personal-target]')
    if (action === 'export') assert.equal(dest, file)
    else {
      assert.equal(await text('[data-personal-source]'), file)
      assert.equal(path.dirname(dest), path.join(root, 'frozen'))
    }
    assert.ok(!fs.existsSync(dest), 'preview must not create ' + dest)
    return dest
  }
  const apply = async () => {
    await click('[data-personal-confirm]')
    await click('[data-personal-apply]')
  }
  const open = dialog.showOpenDialog
  const save = dialog.showSaveDialog
  try {
    let canceled = true
    let picked = broken
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] })
    dialog.showSaveDialog = async () => ({ canceled, filePath: canceled ? '' : file })
    await click('[data-world-action=refresh]')
    await expect('[data-world-select]:enabled')
    assert.equal(await text('[data-world-path]'), world(target))
    await click('[data-world-action=personal]')
    await click('[data-personal-export]')
    await expect('[data-personal-export]:enabled')
    assert.ok(!fs.existsSync(file))
    canceled = false
    await preview('export')
    await click('[data-personal-confirm]')
    await click('[data-personal-back]')
    await preview('export')
    // Changing even a supported setting after preview must invalidate the plan.
    const ini = path.join(target, 'cache', 'options.ini')
    const before = read(ini)
    write(ini, before + 'height=720\n')
    await apply()
    await until('!!' + query('[data-personal-dialog] [role=alert]'))
    assert.ok(!fs.existsSync(file))
    write(ini, before)
    await preview('export')
    await capture('personal-export')
    await apply()
    await expect('[data-personal-success]')
    assert.equal(await text('[data-personal-success] code'), file)
    const archive = fs.readFileSync(file)
    assert.ok(archive.length > 0)
    await click('[data-personal-close]')
    await until('!' + query('[data-personal-dialog]'))
    assert.equal(await active(), target)

    // Remove only this synthetic world's entry from the test library. A
    // fresh library with a manager root must allow imports without a world.
    assert.ok(!fs.existsSync(parked))
    fs.renameSync(world(target), parked)
    await click('[data-world-action=refresh]')
    await until('!' + query('[data-world-select]'))
    await click('[data-world-action=personal]')
    await expect('[data-personal-import]:enabled')
    assert.ok(await exists('[data-personal-export]:disabled'))
    write(broken, archive.subarray(0, archive.length - 1))
    await click('[data-personal-import]')
    await until('!!' + query('[data-personal-dialog] [role=alert]'))
    assert.ok(!await exists('[data-personal-apply]'))
    assert.deepEqual(fs.readdirSync(path.join(root, 'frozen')).sort(), ['donor', 'home'])
    picked = file
    await preview('import')
    await click('[data-personal-back]')
    await click('[data-personal-verify]')
    await expect('[data-personal-verified]')
    assert.ok(!await exists('[data-personal-apply]'))
    assert.deepEqual(fs.readdirSync(path.join(root, 'frozen')).sort(), ['donor', 'home'])
    await capture('personal-verified')
    await click('[data-personal-restore-preview]')
    await expect('[data-personal-plan=import]')
    assert.ok(await exists('[data-personal-confirm]:not(:checked)'))
    assert.ok(await exists('[data-personal-apply]:disabled'))
    const dest = await text('[data-personal-target]')
    assert.equal(path.dirname(dest), path.join(root, 'frozen'))
    assert.ok(!fs.existsSync(dest))
    await capture('personal-import')
    await apply()
    await expect('[data-world-select]:enabled')
    assert.equal(await text('[data-world-path]'), world(dest))
    assert.equal(await active(), target, 'restoring a backup must leave the active version untouched')
    for (const [folder, files] of groups) {
      for (const [name, data] of files) {
        const copy = path.join(dest, folder, name)
        assert.equal(fs.statSync(copy).nlink, 1)
        assert.deepEqual(fs.readFileSync(copy), Buffer.from(data))
      }
    }
    assert.ok(!fs.existsSync(path.join(dest, 'cache', 'console.txt')))
    assert.ok(!fs.existsSync(path.join(dest, 'game', 'ZombieBuddy.jar')))
    assert.equal(read(path.join(dest, 'components', 'native', 'ZombieBuddy.jar')), 'inert component outside the game baseline')
    const metadata = JSON.parse(read(path.join(dest, 'metadata', 'freeze.json')).replace(/^\uFEFF/, ''))
    assert.equal(metadata.FreezeRoot, dest)
    assert.equal(metadata.CachePath, path.join(dest, 'cache'))
    assert.equal(metadata.GamePath, path.join(dest, 'game'))
    assert.deepEqual(fs.readFileSync(file), archive)
    const { jobs } = await js('window.vault.tasks.list()')
    for (const title of ['导出个人备份包', '导入个人备份包']) {
      assert.ok(jobs.some(job => job.kind === 'preservation' && job.title === title && job.state === 'completed'), title)
    }
    await js(query('[data-world-path]') + ".scrollIntoView({block:'center',behavior:'instant'})")
    await capture('personal-restored')
    return { dest, packageBytes: archive.length, emptyLibrary: true, staleRejected: true, componentIsolated: true }
  } finally {
    dialog.showOpenDialog = open
    dialog.showSaveDialog = save
    if (fs.existsSync(parked)) {
      assert.ok(!fs.existsSync(world(target)))
      fs.renameSync(parked, world(target))
    }
  }
}
