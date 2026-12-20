import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fixtureIdentity } from './fixture-identity.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const hash = file => digest(fs.readFileSync(file))

// Supply a single missing, inert asset in preservation-packaged-smoke's
// private library. Never use the Steam resolver or launch the game here.
export async function exerciseGameRepair({ js, click, until, capture, root, target, write }) {
  const qa = path.resolve(import.meta.dirname, '../.qa')
  assert.equal(path.dirname(path.dirname(root)), qa)
  assert.match(path.basename(root), /^native-[a-zA-Z0-9]+$/)
  assert.equal(target, path.join(root, 'frozen', 'home'))
  const donor = path.join(root, 'frozen', 'donor')
  const snapshot = await js('window.vault.getSnapshot()')
  assert.equal(snapshot.activeSource, 'Frozen')
  assert.equal(snapshot.config.FreezeRoot, target)
  const origin = (await js('window.vault.listVersions()')).find(v => v.freezeRoot === donor)
  assert.ok(origin?.isHealthy && !origin.isActive && origin.origin === 'Managed')
  const file = (base, relative) => path.join(base, 'game', relative)
  const manifest = base => path.join(base, 'manifests', 'game.sha256.csv')
  const asset = path.join('media', 'textures', 'qa-repair.png')
  const name = 'projectzomboid.jar'
  const core = file(target, name)
  for (const folder of [target, donor]) {
    for (const sub of ['game', 'manifests']) {
      const dir = path.join(folder, sub)
      assert.equal(path.relative(dir, fs.realpathSync(dir)), '')
    }
    for (const item of [file(folder, name), manifest(folder)]) {
      if (!fs.existsSync(item)) continue
      const stat = fs.lstatSync(item)
      assert.ok(stat.isFile() && stat.nlink === 1)
    }
    assert.ok(!fs.existsSync(file(folder, asset)))
  }
  const jar = fs.existsSync(core) ? fs.readFileSync(core) : await fixtureIdentity()
  const data = Buffer.from('Inert game repair asset')
  const row = (relative, bytes) => '"' + relative + '","' + bytes.length + '","' + digest(bytes) + '"\r\n'
  assert.ok(!fs.existsSync(file(donor, name)))
  assert.ok(!fs.existsSync(manifest(donor)))
  write(file(donor, name), jar)
  write(file(donor, asset), data)
  const header = '"RelativePath","Length","SHA256"\r\n'
  write(manifest(donor), header + row(name, jar) + row(asset, data))
  if (!fs.existsSync(core)) write(core, jar)
  let previous = fs.existsSync(manifest(target)) ? fs.readFileSync(manifest(target), 'utf8') : header
  assert.ok(!previous.includes(asset))
  if (!previous.endsWith('\n')) previous += '\r\n'
  if (!previous.includes('"' + name + '",')) previous += row(name, jar)
  write(manifest(target), previous + row(asset, data))
  const before = hash(manifest(target))
  const originalId = fs.statSync(core, { bigint: true }).ino

  await click('[data-utility=repair]')
  await until("!!document.querySelector('[data-game-repair=panel]')")
  if (!await js("!!document.querySelector('[data-game-repair=preview]')")) await click('[data-game-repair=toggle]')
  const selector = "document.querySelector('[data-game-repair=source]')"
  await until('Array.from(' + selector + '?.options ?? []).some(o => o.value === ' + JSON.stringify(origin.id) + ')')
  await js('((el, id) => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, id);' +
    'el.dispatchEvent(new Event("change", {bubbles:true})) })(' + selector + ', ' + JSON.stringify(origin.id) + ')')
  await until(selector + '.value === ' + JSON.stringify(origin.id))
  const preview = async state => {
    // The previous maintenance tab may still be finishing its read-only
    // catalog scan. Retry only a rejected preview, never a confirmed apply.
    await wait(500)
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal(await js(selector + '.value'), origin.id)
      await click('[data-game-repair=preview]')
      await wait(100)
      await until("!!document.querySelector('[data-game-repair=plan], [data-game-repair=panel] [role=alert]')")
      const error = await js("document.querySelector('[data-game-repair=panel] [role=alert]')?.textContent")
      if (!error) {
        assert.equal(await js("document.querySelector('[data-game-repair=plan]').dataset.mode"), state)
        return
      }
      if (!error.includes('已有操作正在执行') || attempt === 4) throw new Error(error)
      await wait(500)
    }
  }
  const shot = async name => {
    await js("document.querySelector('[data-game-repair=plan]').scrollIntoView({block:'center',behavior:'instant'})")
    await capture(name)
  }
  await preview('increment')
  assert.ok((await js("document.querySelector('[data-game-repair=plan]').textContent")).includes(asset))
  assert.ok(await js("document.querySelector('[data-game-repair=apply]').disabled"))
  assert.ok(!fs.existsSync(file(target, asset)))
  await click('[data-game-repair=plan] summary')
  await shot('game-repair-preview')
  await click('[data-game-repair=confirm]')
  await click('[data-game-repair=apply]')
  await until("!!document.querySelector('[data-game-repair=panel] .pv-info.done')")
  assert.equal(hash(manifest(target)), before)
  assert.equal(hash(core), digest(jar))
  assert.equal(fs.statSync(core, { bigint: true }).ino, originalId)
  for (const folder of [target, donor]) {
    assert.equal(hash(file(folder, asset)), digest(data))
    assert.equal(fs.statSync(file(folder, asset)).nlink, 1)
  }
  assert.ok(!fs.existsSync(path.join(target, 'reports', 'game-repair', 'pending.json')))
  await preview('complete')
  await shot('game-repair-verified')
  console.log('PACKAGED_GAME_REPAIR_PASS', JSON.stringify({ source: 'managed', repaired: 1, independent: true,
    existingPreserved: true, baselineUnchanged: true, recheck: 'complete', steam: false }))
}
