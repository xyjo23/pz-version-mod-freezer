import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fixtureIdentity } from './fixture-identity.mjs'

// Only the hidden packaged harness can supply this disposable library. The
// inert game files are for integrity checks. Never press the guard's launch.
export async function exerciseWorldSnapshots({ js, click, until, capture, root, target, write }) {
  assert.equal(path.dirname(path.dirname(root)), path.resolve(import.meta.dirname, '../.qa'))
  assert.match(path.basename(root), /^native-[a-zA-Z0-9]+$/)
  assert.equal(target, path.join(root, 'frozen', 'home'))
  const active = async () => (await js('window.vault.getSnapshot()')).config.FreezeRoot
  assert.equal(await active(), target)
  assert.ok(await js("typeof window.vault.worldSnapshots?.preview === 'function'"))
  const world = base => path.join(base, 'cache', 'Saves', 'Sandbox', 'Demo')
  const read = file => fs.readFileSync(file, 'utf8')
  const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase()
  const meta = path.join(target, 'metadata', 'freeze.json')
  for (const dir of [root, target, world(target), path.join(target, 'game'), path.join(target, 'manifests')]) {
    assert.equal(path.relative(dir, fs.realpathSync(dir)), '')
  }
  const header = '"RelativePath","Length","SHA256"\r\n'
  assert.equal(read(path.join(target, 'manifests', 'mods.sha256.csv')), header)
  assert.equal(read(path.join(world(target), 'players.db')), 'original')
  const jar = await fixtureIdentity()
  const game = [
    ['fixture', 'data'],
    ['ProjectZomboid64.exe', 'inert test file'],
    ['media/lua/client/fixture.lua', '-- empty fixture\n'],
    ['projectzomboid.jar', jar]
  ]
  const mods = [
    ['Sample/42/mod.info', 'name=Sample\nid=Sample\n'],
    ['Other/42/mod.info', 'name=Other\nid=Other\n']
  ]
  const install = (base, files, kind) => {
    let manifest = header
    for (const [name, value] of files) {
      const file = path.join(base, name)
      if (fs.existsSync(file)) assert.equal(read(file), value)
      else write(file, value)
      manifest += '"' + path.normalize(name) + '","' + Buffer.byteLength(value) + '","' + digest(value) + '"\r\n'
    }
    write(path.join(target, 'manifests', kind + '.sha256.csv'), manifest)
  }
  install(path.join(target, 'game'), game, 'game')
  install(path.join(target, 'cache', 'mods'), mods, 'mods')
  write(meta, JSON.stringify({ ...JSON.parse(read(meta)), GameJarSHA256: digest(jar) }))
  write(path.join(world(target), 'map_ver.bin'), 'fixture')
  write(path.join(target, 'cache', 'console.txt'), 'private log')
  const state = later => [
    ['Saves/Sandbox/Demo/players.db', later ? 'newer' : 'original'],
    ['Saves/Sandbox/Demo/mods.txt', 'VERSION = 1,\nmods\n{\n  mod = Sample,\n' + (later ? '  mod = Other,\n' : '') + '}\n'],
    ['options.ini', 'width=' + (later ? 1366 : 1280) + '\n']
  ]
  const edit = later => {
    for (const [name, value] of state(later)) write(path.join(target, 'cache', name), value)
  }
  const checkCopy = (base, later) => {
    assert.equal(path.dirname(base), path.join(root, 'frozen'))
    assert.notEqual(base, target)
    for (const [folder, files] of [['cache', state(later)], ['game', game], ['cache/mods', mods]]) {
      for (const [name, value] of files) {
        const file = path.join(base, folder, name)
        assert.equal(fs.statSync(file).nlink, 1)
        assert.deepEqual(fs.readFileSync(file), Buffer.from(value))
      }
    }
    assert.ok(!fs.existsSync(path.join(base, 'cache', 'console.txt')))
    const metadata = JSON.parse(read(path.join(base, 'metadata', 'freeze.json')).replace(/^\uFEFF/, ''))
    assert.equal(metadata.FreezeRoot, base)
    assert.equal(metadata.CachePath, path.join(base, 'cache'))
    assert.equal(metadata.GamePath, path.join(base, 'game'))
  }
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const text = selector => js(query(selector) + '?.textContent')
  const visible = selector => until('!!' + query(selector))
  const shot = async name => {
    await js(query('[data-world-history]') + ".scrollIntoView({block:'center',behavior:'instant'})")
    await capture(name)
  }
  const label = value => js("((el) => {Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, " +
    JSON.stringify(value) + ");el.dispatchEvent(new Event('input',{bubbles:true}))})(" + query('[data-snapshot-label]') + ')')
  const refresh = async count => {
    await click('[data-world-action=refresh]')
    await until("document.querySelectorAll('[data-world-select]:enabled option').length === " + count)
  }
  const preview = async (action, shortcut = false) => {
    await click(shortcut ? '[data-world-action=trial]' : '[data-snapshot-preview=' + action + ']')
    await visible('[data-snapshot-plan=' + action + '], .wh-detail [role=alert]')
    assert.ok(!await text('.wh-detail [role=alert]'), await text('.wh-detail [role=alert]'))
    assert.ok(await js('!!' + query('[data-snapshot-apply]:disabled')))
    assert.ok(await js('!!' + query('[data-snapshot-confirm]:not(:checked)')))
    const dest = await text('[data-snapshot-target]')
    const rel = path.relative(root, dest)
    assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
    assert.ok(!fs.existsSync(dest), 'preview must not create ' + dest)
    return dest
  }
  const apply = async (dest, isCopy) => {
    await click('[data-snapshot-confirm]')
    await click('[data-snapshot-apply]')
    await visible((isCopy ? '[data-snapshot-run]:enabled' : '[data-snapshot-success]') + ', .wh-detail [role=alert]')
    assert.ok(!await text('.wh-detail [role=alert]'), await text('.wh-detail [role=alert]'))
    assert.ok(fs.existsSync(dest))
    if (isCopy) assert.equal(await text('[data-world-path]'), world(dest))
    assert.equal(await active(), target, 'creating a copy must not switch or start the game')
  }
  const snapshot = async (name, count) => {
    await click('[data-world-action=history]')
    await visible('[data-snapshot-label]')
    await label(name)
    const dest = await preview('capture')
    assert.ok((await text('[data-snapshot-plan]')).includes(name))
    if (count === 2) assert.match(await text('[data-snapshot-changes]'), /Other/i)
    await shot('snapshot-preview-' + count)
    await apply(dest, false)
    await until("document.querySelectorAll('[data-snapshot-record]').length === " + count)
    await visible('[data-snapshot-record][aria-pressed=true]')
    assert.equal(await text('[data-snapshot-folder]'), dest)
    return (await js(query('[data-snapshot-record][aria-pressed=true]') + '.dataset.snapshotRecord'))
  }

  edit(false)
  await refresh(1)
  assert.equal(await text('[data-world-path]'), world(target))
  await click('[data-world-action=bind]')
  await visible('[data-world-binding=current]')
  await visible('[data-world-backup] time')
  await click('[data-world-action=unbind]')
  await visible('[data-world-binding=none]')
  const first = await snapshot('早期环境', 1)
  await click('[data-snapshot-verify]')
  await until(query('[data-snapshot-success]') + '?.textContent.includes("逐文件核验")')
  assert.equal(await active(), target)
  edit(true)
  await refresh(1)
  const second = await snapshot('新环境', 2)
  assert.notEqual(first, second)
  await shot('snapshot-history')
  await click('[data-world-action=history]')
  const unused = await preview('trial', true)
  await click('[data-snapshot-cancel]')
  await visible('[data-snapshot-preview=trial]')
  assert.ok(!fs.existsSync(unused))
  const stale = await preview('trial')
  write(path.join(target, 'cache', 'options.ini'), 'width=1600\n')
  await click('[data-snapshot-confirm]')
  await click('[data-snapshot-apply]')
  await visible('.wh-detail [role=alert]')
  assert.match(await text('.wh-detail [role=alert]'), /已变化/)
  assert.ok(!fs.existsSync(stale))
  assert.ok(!await js('!!' + query('[data-snapshot-apply]')))
  write(path.join(target, 'cache', 'options.ini'), 'width=1366\n')
  const trial = await preview('trial')
  await apply(trial, true)
  checkCopy(trial, true)
  for (const [name, data] of state(true)) assert.equal(read(path.join(target, 'cache', name)), data)
  await shot('snapshot-copy')

  // Move just this synthetic save outside the scan. Recover the older
  // generation from the global history while the trial copy is selected.
  const parked = path.join(root, 'parked-demo')
  assert.ok(!fs.existsSync(parked))
  assert.equal(path.relative(world(target), fs.realpathSync(world(target))), '')
  fs.renameSync(world(target), parked)
  try {
    await refresh(1)
    assert.equal(await text('[data-world-path]'), world(trial))
    await click('[data-world-action=history]')
    await click('[data-snapshot-all]')
    await click('[data-snapshot-record="' + first + '"]')
    await label('独立恢复')
    const restored = await preview('restore')
    assert.notEqual(restored, trial)
    await shot('snapshot-restore-preview')
    await apply(restored, true)
    checkCopy(restored, false)
    checkCopy(trial, true)
    assert.equal(read(path.join(parked, 'players.db')), 'newer')
    assert.ok(!fs.existsSync(world(target)))
    await click('[data-snapshot-run]')
    await until("!!document.querySelector('[data-guard-launch]') && document.body.innerText.includes('继续 Sandbox / Demo')")
    assert.equal(await active(), restored)
    assert.equal(await js("document.querySelector('.la-context select').value"), path.join(world(restored), 'mods.txt'))
    assert.deepEqual(fs.readdirSync(path.join(restored, 'game', 'media', 'lua', 'client')), ['fixture.lua'])
    await capture('snapshot-copy-guard')
    await click('[data-guard-mod-repair]')
    await until("document.querySelector('[data-mod-repair=scope]')?.value === " + JSON.stringify(world(restored)))
    assert.equal(await active(), restored)
    checkCopy(restored, false)
  } finally {
    if (!fs.existsSync(world(target))) fs.renameSync(parked, world(target))
  }
  console.log('PACKAGED_WORLD_SNAPSHOTS_PASS', JSON.stringify({
    generations: 2, staleRejected: true, isolated: true, restoredWithoutSource: true, guard: true, scopedRepair: true, launched: false, steam: false
  }))
}
