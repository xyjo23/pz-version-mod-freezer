import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Run only from the hidden packaged-app harness with its synthetic library.
// Never discover real Workshop files, change a subscription, or start a game.
export async function exerciseModRepair({ js, click, until, capture, root, target, write }) {
  const relative = path.relative(path.join(import.meta.dirname, '../.qa'), root)
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative))
  assert.equal(relative.split(path.sep).length, 2)
  assert.match(path.basename(root), /^native-/)
  assert.equal(target, path.join(root, 'frozen', 'home'))
  assert.equal((await js('window.vault.getSnapshot()')).config.FreezeRoot, target)
  assert.ok(await js("typeof window.vault.modRepair?.scan === 'function'"))
  const donor = path.join(root, 'frozen', 'donor')
  const mods = folder => path.join(folder, 'cache', 'mods')
  const manifest = folder => path.join(folder, 'manifests', 'mods.sha256.csv')
  const read = file => fs.readFileSync(file, 'utf8')
  const header = '"RelativePath","Length","SHA256"\r\n'
  const row = ([name, data]) => '"' + path.normalize(name) + '","' + Buffer.byteLength(data) + '","' +
    createHash('sha256').update(data).digest('hex').toUpperCase() + '"\r\n'
  const csv = files => header + files.map(row).join('')
  const world = path.join(target, 'cache', 'Saves', 'Sandbox', 'Demo')
  const player = path.join(world, 'players.db')
  const worldList = path.join(world, 'mods.txt')
  const raw = (...ids) => 'VERSION = 1,\n\nmods\n{\n' + ids.map(id => '    mod = ' + id + ',').join('\n') + '\n}\n\nmaps\n{\n}\n'
  const enabled = ['default.txt', raw('Damaged', 'Addon')]
  const fromWorld = raw('Unavailable')
  const sample = ['Sample/42/mod.info', 'name=Sample\nid=Sample\n']
  const missing = [
    ['Addon/42/mod.info', 'name=Addon\nid=Addon\nrequire=BaseLib\n'],
    ['Addon/42/media/lua/client/fixture.lua', '-- inert fixture\n'],
    ['BaseLib/42/mod.info', 'name=BaseLib\nid=BaseLib\n']
  ]
  const good = [
    ['Damaged/42/mod.info', 'name=Damaged\nid=Damaged\n'],
    ['Damaged/42/media/sample.txt', 'intact\n']
  ]
  const damaged = [good[0], [good[1][0], 'broken\n']]
  const source = [sample, ...missing, ...good]
  const before = csv([enabled, ...good])
  const file = (folder, name) => path.join(mods(folder), name)
  const put = (folder, files) => {
    for (const [name, data] of files) {
      assert.ok(!fs.existsSync(file(folder, name)))
      write(file(folder, name), data)
    }
  }
  const verify = (folder, files) => {
    for (const [name, data] of files) {
      const item = file(folder, name)
      assert.equal(read(item), data, item)
      assert.equal(fs.statSync(item).nlink, 1)
    }
  }
  assert.equal(read(manifest(target)), header)
  assert.equal(read(manifest(donor)), header)
  assert.equal(read(player), 'original')
  assert.ok(!fs.existsSync(worldList))
  verify(donor, [sample])
  write(worldList, fromWorld)
  put(target, [enabled, ...damaged])
  put(donor, [...missing, ...good])
  write(manifest(target), before)
  write(manifest(donor), csv(source))

  const protectedFiles = () => {
    assert.equal(read(player), 'original')
    assert.equal(read(worldList), fromWorld)
    assert.equal(read(manifest(donor)), csv(source))
    verify(target, [enabled])
    verify(donor, source)
  }
  const checkOriginal = () => {
    protectedFiles()
    assert.equal(read(manifest(target)), before)
    verify(target, damaged)
    assert.deepEqual(fs.readdirSync(mods(target)).sort(), ['Damaged', 'default.txt'])
  }
  const selector = name => '[data-mod-repair=' + name + ']'
  const exists = sel => '!!document.querySelector(' + JSON.stringify(sel) + ')'
  const visible = sel => until(exists(sel))
  const absent = sel => until('!(' + exists(sel) + ')')
  const issue = id => selector('issue') + '[data-mod=' + id + ']'
  const change = id => selector('change') + '[data-mod=' + id + ']'
  const type = async (name, value) => {
    const prototype = name === 'id' ? 'HTMLInputElement' : 'HTMLSelectElement'
    const event = name === 'id' ? 'input' : 'change'
    await js("(() => {const e=document.querySelector('" + selector(name) + "');" +
      "Object.getOwnPropertyDescriptor(" + prototype + ".prototype,'value').set.call(e," + JSON.stringify(value) + ");" +
      "e.dispatchEvent(new Event('" + event + "',{bubbles:true}))})()")
  }
  await click('[data-nav=maintenance]')
  await click('[data-utility=mod-repair]')
  await visible(issue('Damaged') + '[data-kind=damaged]')
  await visible(issue('Addon') + '[data-kind=missing]')
  assert.ok(!await js(exists(selector('workshop') + ':checked')))
  assert.ok(!await js(exists(selector('archives') + ':checked')))

  // The chosen world has an unresolved ID. Offer a route to the download
  // manager without following it or starting an online search.
  await type('scope', world)
  await absent(selector('results'))
  await click(selector('scan'))
  await visible(issue('Unavailable') + ' ' + selector('search'))
  await visible(issue('Unavailable') + ' input:disabled')
  await absent(issue('Addon'))
  await type('scope', '')
  await type('id', 'Addon')
  await click(selector('scan'))
  await visible(issue('Addon') + ' input:enabled')
  await absent(issue('Damaged'))
  await click(selector('use-advice'))
  await visible(change('BaseLib') + ' ' + selector('chain'))
  assert.ok(await js("document.querySelector('[data-mod-repair=change][data-mod=BaseLib] [data-mod-repair=chain]').textContent.includes('Addon → BaseLib')"))
  await visible(selector('apply') + ':disabled')
  checkOriginal()
  await click(selector('clear'))
  await absent(selector('plan'))
  await click(issue('Addon') + ' input')
  await click(selector('preview'))
  await visible(change('Addon') + '[data-action=add]')
  await visible(change('BaseLib') + '[data-dependency=true]')
  await visible(selector('apply') + ':disabled')
  await visible(selector('confirm') + ':enabled')
  checkOriginal()
  await click(selector('confirm'))
  await visible(selector('apply') + ':enabled')
  await type('id', '')
  await absent(selector('plan'))

  await click(selector('scan'))
  await visible(issue('Damaged') + ' input:enabled')
  await click(selector('select-auto'))
  await visible(issue('Damaged') + ' input:checked')
  await visible(issue('Addon') + ' input:checked')
  await click(selector('preview'))
  await visible(change('Damaged') + '[data-action=restore]')
  await visible(change('BaseLib'))
  await visible(change('Addon'))
  await visible(selector('apply') + ':disabled')
  await visible(selector('confirm') + ':enabled')
  await capture('mod-repair-preview')
  checkOriginal()
  await click(selector('confirm'))
  await click(selector('apply'))
  await visible(selector('receipt') + '[data-status=applied]')
  await visible(selector('results'))
  await absent(selector('issue'))
  protectedFiles()
  verify(target, [...missing, ...good])
  const rows = text => text.trimEnd().split(/\r?\n/).sort()
  assert.deepEqual(rows(read(manifest(target))), rows(csv([enabled, ...good, ...missing])))
  await capture('mod-repair-applied')

  await click(selector('undo'))
  await visible(selector('undo-confirm') + ':enabled')
  verify(target, [...missing, ...good])
  await click(selector('undo-confirm'))
  await visible(selector('receipt') + '[data-status=undone]')
  await visible(issue('Damaged') + '[data-kind=damaged]')
  await visible(issue('Addon') + '[data-kind=missing]')
  checkOriginal()
  await capture('mod-repair-rolled-back')
  console.log('MOD_REPAIR_PACKAGED_PASS', JSON.stringify({
    scope: true, targeted: true, dependency: true, restored: 1, added: 2, rollback: true, originalLists: true
  }))
}
