import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'

export async function exerciseWelcome({ js, win, until, click, capture, root, target, player, dialog, connect }) {
  assert.equal(path.dirname(path.dirname(root)), path.resolve(import.meta.dirname, '../.qa'))
  assert.equal(target, path.join(root, 'frozen', 'home'))
  const saved = fs.readFileSync(player)
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const waitFor = selector => until('!!' + query(selector))
  const step = value => waitFor('[data-welcome-step="' + value + '"]')
  const closed = () => until('!' + query('.welcome-guide'))
  const protection = () => js("localStorage.getItem('pz-vault-save-protection')")
  const reload = async () => {
    const loaded = once(win.webContents, 'did-finish-load')
    win.reload()
    await loaded
    await waitFor('[data-welcome-step], [data-workspace=runtime-guide]')
  }
  const reopen = async route => {
    await click('[data-nav=help]')
    await click('[data-welcome-reopen]')
    await step(1)
    await click('[data-welcome-route="' + route + '"]')
    await click('[data-welcome-next]')
    await step(2)
  }
  const checkLayout = async name => {
    assert.ok(await js("Array.from(document.querySelectorAll('.welcome-guide,.wg-main,.wg-body,.wg-main footer')).every(e=>e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().bottom <= innerHeight)"))
    await capture(name)
  }

  await step(1)
  win.setContentSize(980, 640)
  await until('innerWidth === 980 && innerHeight === 640')
  assert.equal(await protection(), null)
  assert.ok(await js("document.querySelector('.workspace').inert"))
  await checkLayout('welcome-start')
  for (const mode of ['linen', 'light', 'ocean']) {
    await js('document.documentElement.dataset.theme=' + JSON.stringify(mode))
    await checkLayout('welcome-' + mode)
  }
  await js("document.documentElement.dataset.theme = 'dark'")
  await js("document.querySelector('[data-welcome-skip]').dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles: true }))")
  await closed()
  assert.equal(await protection(), null)
  await reload()
  await closed()
  await reopen('restore')
  assert.ok(await js(query('[data-welcome-next]') + '.disabled'))
  await checkLayout('welcome-environment')
  const open = dialog.showOpenDialog
  let picked = 0
  try {
    dialog.showOpenDialog = async () => {
      picked++
      if (picked === 1) return { canceled: true, filePaths: [] }
      connect()
      return { canceled: false, filePaths: [root] }
    }
    await click('[data-welcome-root]')
    await waitFor('[data-welcome-root]:enabled')
    assert.equal(picked, 1)
    assert.ok(await js(query('[data-welcome-next]') + '.disabled'))
    await click('[data-welcome-root]')
    await waitFor('[data-welcome-next]:enabled')
    assert.equal(picked, 2)
  } finally { dialog.showOpenDialog = open }
  await click('[data-welcome-refresh]')
  await waitFor('[data-welcome-next]:enabled')
  await click('[data-welcome-back]')
  await step(1)
  await waitFor('[data-welcome-route=restore][aria-pressed=true]')
  await click('[data-welcome-next]')
  await step(2)
  await click('[data-welcome-next]')
  await step(3)
  await waitFor('[data-welcome-protection]:checked')
  await click('[data-welcome-protection]')
  await checkLayout('welcome-safety')
  await click('[data-welcome-next]')
  await waitFor('[data-personal-dialog][open]')
  assert.equal(await protection(), 'false')
  assert.ok(!await js('!!' + query('[data-personal-apply]')))
  await click('[data-personal-close]')
  await until('!' + query('[data-personal-dialog]'))
  await reload()
  await closed()
  assert.equal(await protection(), 'false')
  await reopen('copy')
  await click('[data-welcome-next]')
  await waitFor('[data-welcome-protection]:not(:checked)')
  await click('[data-welcome-next]')
  await waitFor('.app-shell[data-view=maintenance] .migration-workflow')
  await reopen('mods')
  await click('[data-welcome-next]')
  await step(3)
  await click('[data-welcome-next]')
  await waitFor('.app-shell[data-view=mods]')
  await reopen('console')
  await click('[data-welcome-next]')
  await step(3)
  await click('[data-welcome-protection]')
  await click('[data-welcome-skip]')
  await closed()
  assert.equal(await protection(), 'false')
  await reopen('console')
  await click('[data-welcome-next]')
  await step(3)
  await click('[data-welcome-protection]')
  await click('[data-welcome-next]')
  await waitFor('.app-shell[data-view=console] [data-world-select]')
  assert.equal(await protection(), 'true')
  assert.equal(await js('window.vault.getSnapshot().then(s=>s.config.FreezeRoot)'), target)
  assert.equal(await js('window.vault.sessions().then(s=>s.length)'), 0)
  assert.deepEqual(fs.readFileSync(player), saved)
  assert.deepEqual(fs.readdirSync(path.join(root,'frozen')).sort(), ['donor','home'])
  assert.equal(win.isVisible(), false)
}
