import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Called exclusively by the isolated packaged-app regression runner.
export async function exerciseWorlds({ js, click, until, capture, root, target, write }) {
  assert.equal(target, path.join(root, 'frozen', 'home'))
  assert.equal(path.relative(path.join(import.meta.dirname, '../.qa'), root).split(path.sep).length, 2)
  assert.equal((await js('window.vault.getSnapshot()')).config.FreezeRoot, target)
  const cache = path.join(target, 'cache')
  const executable = path.join(target, 'game', 'ProjectZomboid64.exe')
  assert.ok(!fs.existsSync(executable))
  write(executable, 'inert fixture for launch guard inspection only')
  const pair = ['Apocalypse', 'Sandbox'].map(mode => path.join(cache, 'Saves', mode, 'Riverside', 'mods.txt'))
  const ids = ['Trail', 'River', 'Camp']
  for (const id of ids) {
    const file = path.join(cache, 'mods', id, '42', 'mod.info')
    assert.ok(!fs.existsSync(file))
    write(file, 'name=' + id + '\nid=' + id + '\n')
  }
  const raw = order => 'VERSION = 1,\n\nmods\n{\n' + order.map(id => '    mod = ' + id + ',').join('\n') + '\n}\n\nmaps\n{\n}\n'
  const original = [raw(ids), raw(['Trail'])]
  for (const [i, file] of pair.entries()) {
    assert.ok(!fs.existsSync(file))
    write(file, original[i])
  }
  fs.utimesSync(pair[0], 100, 100)
  const read = i => fs.readFileSync(pair[i], 'utf8')
  const chosen = async sel => until('document.querySelector(' + JSON.stringify(sel) + ')?.value === ' + JSON.stringify(pair[0]))
  await click('[data-utility=saves]')
  await until("document.querySelectorAll('.pv-choice').length >= 3 && [...document.querySelectorAll('.pv-choice')].some(c=>c.textContent.includes('Apocalypse'))")
  await js("[...document.querySelectorAll('.pv-choice')].find(c=>c.textContent.includes('Apocalypse')).click()")
  await click('[data-world-links] button:first-child')
  await chosen('[data-scope=mods]')
  await click('.mod-loadout-bar .primary')
  await until("document.querySelectorAll('[data-world-order] li').length === 3")
  await click('[aria-label="上移 River"]')
  const order = () => js("[...document.querySelectorAll('[data-world-order] li')].map(row=>row.dataset.modId)")
  assert.deepEqual(await order(), ['River', 'Trail', 'Camp'])
  await js("document.querySelector('[data-world-order]').scrollIntoView({block:'center'})")
  await capture('world-order')
  await click('.mod-loadout-bar .primary')
  await until("!!document.querySelector('.mod-loadout-preview .migration-execute:enabled')")
  assert.equal(read(0), original[0])
  await js("document.querySelector('[data-world-order] li').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}))")
  await until("!document.querySelector('.mod-loadout-preview')")
  assert.deepEqual(await order(), ids)
  await js("(() => {const rows=document.querySelectorAll('[data-world-order] li');const dataTransfer=new DataTransfer();for(const [i,type] of [[1,'dragstart'],[0,'dragover'],[0,'drop'],[1,'dragend']])rows[i].dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer}))})()")
  assert.deepEqual(await order(), ['River', 'Trail', 'Camp'])
  await click('.mod-loadout-bar .primary')
  await click('.mod-loadout-preview .migration-execute')
  await until("!!document.querySelector('.mod-loadout-bar:not(.editing)') && !!document.querySelector('.profile-message.success')")
  assert.equal(read(1), original[1])
  assert.match(read(0), /mod = River,[\s\S]*mod = Trail,/)
  await chosen('[data-scope=mods]')
  await click('.mod-center-heading-actions button:nth-child(2)')
  await chosen('[data-scope=analysis]')
  await chosen('[data-scope=profile]')
  await js("document.querySelector('.world-route').scrollIntoView({block:'start'})")
  await capture('world-analysis')
  await click('.profile-capture-grid .primary')
  await until("!!document.querySelector('.profile-card')")
  // This row also offers MOD repair for managed saves. Select the named
  // action so a new tool cannot silently redirect the guard regression.
  await js("Array.from(document.querySelectorAll('.world-route button')).find(b=>b.textContent.trim()==='启动检查').click()")
  await chosen('.la-context select')
  await capture('world-guard')
  await click('[data-nav=mods]')
  await chosen('[data-scope=mods]')
  await click('.mod-loadout-actions .secondary-button')
  await until("!!document.querySelector('.profile-message.success')")
  assert.equal(read(0), original[0])
  assert.equal(read(1), original[1])
  console.log('PACKAGED_WORLD_PASS', JSON.stringify({olderWorld:true, drag:true, keyboard:true, previewReset:true, profile:true, guard:true, undo:true}))
}
