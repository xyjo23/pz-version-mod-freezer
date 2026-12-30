// Integration checks against real packaged IPC and preload, with a synthetic library only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dialog } from 'electron'
import { fixtureIdentity } from './fixture-identity.mjs'

export async function exerciseLibrary({ js, click, until, capture, root, target, player, write }) {
  assert.equal(path.dirname(path.dirname(target)), root)
  const api = (name, ...args) => js('window.vault.' + name + '(...' + JSON.stringify(args) + ')')
  const fill = async (selector, value) => {
    const elem = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await until(elem + ' && !' + elem + '.matches(":disabled")')
    await js('((el,v)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,v);el.dispatchEvent(new Event(el.tagName==="SELECT"?"change":"input",{bubbles:true}))})(' + elem + ',' + JSON.stringify(value) + ')')
  }
  const shot = async (name, selector) => {
    await js('document.querySelector(' + JSON.stringify(selector) + ').scrollIntoView({ block: "center", behavior: "instant" })')
    await capture(name)
  }
  const success = () => until("!!document.querySelector('.lib-tools .pv-info.done')")
  const game = path.join(target, 'game')
  const cache = path.join(target, 'cache')
  const jar = await fixtureIdentity()
  write(path.join(game, 'projectzomboid.jar'), jar)
  fs.mkdirSync(path.join(game, 'media', 'maps', 'Muldraugh, KY'), { recursive: true })
  const texture = path.join('media', 'textures', 'fixture.png')
  write(path.join(game, texture), 'test content')
  const fixed = path.join(game, 'media', 'textures', 'fixed.png')
  write(fixed, 'read-only on creation')
  fs.chmodSync(fixed, 0o444)
  const header = '"RelativePath","Length","SHA256"\r\n'
  const baseline = header + ['fixture', 'projectzomboid.jar', texture, path.relative(game, fixed)].map(name => {
    const bytes = fs.readFileSync(path.join(game, name))
    return '"' + name + '","' + bytes.length + '","' + createHash('sha256').update(bytes).digest('hex') + '"\r\n'
  }).join('')
  write(path.join(target, 'manifests', 'game.sha256.csv'), baseline)
  const info = path.join(cache, 'mods', 'LibraryExample', '42', 'mod.info')
  write(info, 'name=Library Example\nid=LibraryExample\n')
  const initial = 'Password=MustRemainPrivate\r\nRCONPassword=AlsoPrivate\r\nPVP=true\r\nMap=Muldraugh, KY\r\n'
  const client = path.join(cache, 'Server', 'Local.ini')
  write(client, initial)
  await click('[data-utility=servers]')
  await click('[data-server=new]')
  await fill('[data-server=name]', 'Fixture')
  await click('[data-server=tab-1]')
  await fill('[data-ini=Mods]', 'LibraryExample')
  await click('[data-server=preflight]')
  await until("!!document.querySelector('[data-server=results]')")
  await shot('server-preflight', '[data-server=results]')
  await click('[data-server=preview]')
  await until("!!document.querySelector('[data-server=changes]')")
  await shot('server-preview', '[data-server=changes]')
  await click('[data-server=apply]')
  await until("!!document.querySelector('[data-server=undo]:enabled')")
  const server = await api('servers.read', target, 'Fixture')
  assert.equal(server.ini.Mods, 'LibraryExample')
  assert.equal(server.ini.UPnP, 'false')
  const network = await api('servers.preflight', target, server)
  assert.deepEqual(network.ports.map(p => p.port), [16261, 16262])
  assert.equal(network.firewall.length, 3)
  assert.ok(!JSON.stringify(await api('servers.read', target, 'Local')).includes('Private'))
  console.log('SERVER_EDITOR_PASS', JSON.stringify({ ports: network.ports, firewall: network.firewall }))
  await click('[data-workspace=servers] .la-head + .la-link')
  await until("document.querySelector('[data-share=server]')?.value === 'Fixture'")
  const file = path.join(root, 'config.pzshare')
  const { showSaveDialog, showOpenDialog } = dialog
  try {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    await fill('[data-share=server]', 'Fixture')
    await click('[data-share=prepare]')
    await click('[data-share=save]')
    await success()
    const raw = fs.readFileSync(file, 'utf8')
    assert.equal(JSON.parse(raw).signature.algorithm, 'Ed25519')
    assert.ok(!raw.includes(root) && !raw.includes('Private') && !raw.includes('Password') && !raw.includes('UPnP'))
    await fill('[data-share=server]', 'Local')
    await click('[data-share=open]')
    await until("!!document.querySelector('[data-share=confirm]:enabled')")
    await shot('config-v2-review', '[data-share-review=import]')
    assert.equal(await js("document.querySelector('[data-share=sync]').disabled"), true)
    await click('[data-share=confirm]')
    await click('[data-share=sync]')
    await success()
    assert.match(fs.readFileSync(client, 'utf8'), /Mods=LibraryExample/)
    assert.match(fs.readFileSync(client, 'utf8'), /Password=MustRemainPrivate/)
    await click('[data-share=confirm-undo]')
    await click('[data-share=undo]')
    await success()
    assert.equal(fs.readFileSync(client, 'utf8'), initial)
    await click('[data-share=open]')
    await click('[data-share=copy]')
    await success()
    const saved = await api('listModProfiles')
    assert.deepEqual(saved.profiles[0].loadout.modIds, ['LibraryExample'])
    const combined = await api('shareV2.prepare', target, { server: 'Fixture', profileId: saved.profiles[0].id })
    assert.deepEqual(combined.blockers, [])
    write(file, raw.replaceAll('LibraryExample', 'LibraryTampered'))
    await click('[data-share=open]')
    await until("!!document.querySelector('.lib-tools [role=alert]')")
    assert.equal(await js("!!document.querySelector('[data-share=sync]')"), false)
    write(file, raw)
    assert.equal(fs.readFileSync(client, 'utf8'), initial)
    console.log('SIGNED_SHARE_PASS', JSON.stringify({ dpapi: true, combined: true, profile: true, sync: true, undo: true, tamperBlocked: true }))
  } finally {
    dialog.showSaveDialog = showSaveDialog
    dialog.showOpenDialog = showOpenDialog
  }

  await click('[data-utility=dedup]')
  await click('[data-dedup=inspect]')
  await until("!!document.querySelector('[data-dedup-plan=deduplicate] [data-dedup=confirm]')")
  await click('[data-dedup=confirm]')
  await click('[data-dedup=apply]')
  await success()
  const [source] = (await api('listVersions')).filter(v => v.isActive)
  assert.equal(source.freezeRoot, target)
  assert.equal(source.storageMode, 'Deduplicated')
  // Build the load before preflight. A size change must invalidate confirmation.
  if (process.argv.includes('--p3')) {
    // Leave enough real copy work for the task list to refresh before the
    // migration enters its non-pausable commit stage on a fast local disk.
    for (let i = 0; i < 2600; i++) write(path.join(cache, 'test-copy', String(i)), 'synthetic file ' + i)
  }
  await click('.maintenance-mode-tabs button:first-child')
  await click('.source-choices button:nth-child(2)')
  await fill('.migration-workflow select', source.id)
  await click('[data-migration=dedup]')
  await fill('.migration-workflow input', 'QA Share')
  await until("!!document.querySelector('.migration-preview.ready') && document.querySelector('.migration-preview-heading em').textContent === '去重冻结版'")
  await shot('dedup-migration', '.mode-choices')
  await click('.migration-execute')
  if (process.argv.includes('--p3')) {
    await click('[data-kind=migration] [data-job=pause]')
    await until("!!document.querySelector('[data-kind=migration][data-state=paused]')")
    await capture('migration-paused')
    await click('[data-job=resume]')
  }
  await until("!!document.querySelector('[data-kind=migration][data-state=completed]')")
  await click('.sidebar nav:first-of-type .nav-item:nth-child(4)')
  await click('[data-utility=dedup]')
  const active = (await api('listVersions')).find(v => v.isActive)
  assert.notEqual(active.freezeRoot, target)
  assert.equal(active.storageMode, 'Deduplicated')
  const sameFile = (left, right) => fs.statSync(left, { bigint: true }).ino === fs.statSync(right, { bigint: true }).ino
  for (const file of [player, client, info]) assert.ok(!sameFile(file, path.join(active.freezeRoot, path.relative(target, file))))
  assert.ok(sameFile(path.join(game, texture), path.join(active.freezeRoot, 'game', texture)))
  const audit = await api('dedup.audit')
  assert.deepEqual(audit.issues, [])
  assert.equal(audit.objects, 3)
  assert.equal(audit.references, 6)
  assert.equal(audit.savedBytes, jar.length + Buffer.byteLength('test contentread-only on creation'))
  await click('[data-dedup=audit]')
  await until("!!document.querySelector('[data-dedup=report]')")
  await shot('dedup-audit', '[data-dedup=report]')
  for (const version of [active, source]) {
    const preview = await api('dedup.inspect', version.freezeRoot)
    assert.equal(preview.action, 'detach')
    assert.deepEqual(preview.blockers, [])
    await api('dedup.apply', version.freezeRoot, preview.token)
    assert.equal(fs.statSync(path.join(version.gamePath, 'media', 'textures', 'fixed.png')).mode & 0o222, 0)
    assert.ok(fs.statSync(path.join(version.gamePath, texture)).mode & 0o222)
    assert.deepEqual((await api('dedup.audit')).issues, [])
  }
  assert.ok(!sameFile(path.join(game, texture), path.join(active.freezeRoot, 'game', texture)))
  await api('activateVersion', source.id)
  await click('[data-dedup=audit]')
  await click('[data-dedup=confirm]')
  await click('[data-dedup=collect]')
  await success()
  assert.equal((await api('dedup.audit')).objects, 0)
  assert.equal(fs.readFileSync(player, 'utf8'), 'original')
  assert.equal(fs.readFileSync(client, 'utf8'), initial)
  assert.equal(fs.readFileSync(path.join(game, 'projectzomboid.jar')).compare(jar), 0)
  console.log('DEDUP_LIBRARY_PASS', JSON.stringify({ objects: audit.objects, references: audit.references, savedBytes: audit.savedBytes, detached: true, collected: true }))
}
