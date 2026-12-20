// Synthetic by default. PZ_AGENT_E2E_NATIVE_LIBS optionally adds the two
// files from a private 2.3.4 QA snapshot and exercises the standalone page.
// Never launch the game or load a plugin.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'

import { ZipFile } from 'yazl'

const sha = bytes => createHash('sha256').update(bytes).digest('hex').toUpperCase()
const fileHash = file => sha(fs.readFileSync(file))

function stageNative(libs, target, sample, root) {
  const qa = path.resolve(process.env.PZ_QA_ROOT || path.join(import.meta.dirname, '../../_qa'))
  assert.ok(path.isAbsolute(libs), 'Expected an absolute QA snapshot path')
  assert.ok(!path.isAbsolute(path.relative(qa, libs)), 'Expected the configured QA drive')
  const relative = path.relative(qa, libs).split(path.sep).join('/')
  assert.match(relative, /^(?!\.\.\/).+\/frozen\/[^/]+\/cache\/mods\/WS3619862853__ZombieBuddy\/libs$/i)
  const mod = path.join(target, 'cache', 'mods', 'WS3619862853__ZombieBuddy')
  assert.ok(!fs.existsSync(mod))
  // Keep just one discoverable copy. Move only the fixture we just created.
  const parked = path.join(root, 'synthetic-ZombieBuddy')
  assert.equal(path.relative(root, fs.realpathSync(root)), '')
  assert.equal(path.relative(sample, fs.realpathSync(sample)), '')
  assert.ok(!fs.existsSync(parked))
  fs.renameSync(sample, parked)
  fs.mkdirSync(path.join(mod, '42'), { recursive: true })
  fs.writeFileSync(path.join(mod, '42', 'mod.info'), 'id=ZombieBuddy\nname=ZombieBuddy QA\n', { flag: 'wx' })
  fs.mkdirSync(path.join(mod, 'libs'))
  return ['ZombieBuddy.jar', 'zbNative.dll'].map(name => {
    const original = path.join(libs, name)
    const source = path.join(mod, 'libs', name)
    const installed = path.join(target, 'game', name)
    const stat = fs.lstatSync(original)
    assert.equal(path.relative(original, fs.realpathSync(original)), '', 'Refusing redirected QA path')
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 128 * 1024 ** 2)
    assert.ok(!fs.existsSync(installed))
    const hash = fileHash(original)
    fs.copyFileSync(original, source, fs.constants.COPYFILE_EXCL)
    assert.equal(fileHash(source), hash)
    return { original, source, installed, hash }
  })
}

export async function inertJar(entry = 'fixture.EmptyAgent', extra = '') {
  const u2 = n => Buffer.from([n >> 8, n & 255])
  const utf = text => Buffer.concat([Buffer.from([1]), u2(text.length), Buffer.from(text)])
  const ref = n => Buffer.concat([Buffer.from([7]), u2(n)])
  const name = entry.replaceAll('.', '/')
  const cls = Buffer.concat([
    Buffer.from('cafebabe', 'hex'), u2(0), u2(52), u2(8),
    utf(name), ref(1), utf('java/lang/Object'), ref(3), utf('premain'), utf('(Ljava/lang/String;)V'), utf('Code'),
    u2(33), u2(2), u2(4), u2(0), u2(0), u2(1),
    u2(9), u2(5), u2(6), u2(1), u2(7), u2(0), u2(13),
    u2(0), u2(1), u2(0), u2(1), Buffer.from([0xb1]), u2(0), u2(0), u2(0)
  ])
  const archive = new ZipFile()
  archive.addBuffer(Buffer.from('Manifest-Version: 1.0\r\nPremain-Class: ' + entry + '\r\n' + extra + '\r\n'), 'META-INF/MANIFEST.MF')
  archive.addBuffer(cls, name + '.class')
  archive.end()
  return buffer(archive.outputStream)
}

async function exerciseZombieBuddy({ js, click, until, capture, target, list, pair }) {
  const game = path.join(target, 'game')
  const baseline = path.join(target, 'manifests', 'mods.sha256.csv')
  const before = fileHash(baseline)
  const [jar, dll] = pair
  const manifest = path.join(target, 'manifests', 'game.sha256.csv')
  if (!fs.existsSync(manifest)) {
    const sample = path.join(game, 'fixture')
    fs.writeFileSync(manifest, '"RelativePath","Length","SHA256"\r\n"fixture","' + fs.statSync(sample).size + '","' + fileHash(sample) + '"\r\n', { flag: 'wx' })
  }
  const integrity = async damaged => {
    const snapshot = await js('window.vault.getSnapshot()')
    assert.equal(snapshot.activeSource, 'Frozen')
    assert.equal(snapshot.config.FreezeRoot, target)
    const { findings } = await js('window.vault.analyzeIntegrity()')
    const managed = findings.find(f => f.id === 'zombiebuddy-managed')
    const mismatch = findings.find(f => f.id === 'zombiebuddy-mismatch')
    assert.equal(!!mismatch, damaged)
    assert.equal(!!managed, !damaged)
    if (damaged) assert.equal(mismatch.severity, 'blocker')
    else {
      assert.deepEqual(managed.evidence.sort(), ['ZombieBuddy.jar', 'zbNative.dll'])
      const added = findings.find(f => f.id === 'game-added')
      assert.ok(added.evidence.some(file => file.endsWith('release')))
      assert.ok(!added.evidence.some(file => managed.evidence.includes(file)))
    }
  }
  const page = '[data-workspace=zombiebuddy][aria-busy=false]'
  const ready = selector => until(`!!document.querySelector('${page} ${selector}')`)
  const shot = async (name, element = 'status') => {
    if (element === 'status') {
      await js("document.querySelector('[data-workspace=zombiebuddy]').scrollIntoView({block:'start',behavior:'instant'})")
    } else await js(`document.querySelector('[data-zb=${element}]').scrollIntoView({block:'center',behavior:'instant'})`)
    await capture('zombiebuddy-' + name)
  }
  const state = async (expected, enabled = false) => {
    await ready(`[data-zb=status][data-state=${expected}][data-enabled="${enabled}"]`)
    assert.equal(await js("document.querySelector('[data-zb=status] header code').textContent"), game)
    assert.equal(fileHash(baseline), before)
    for (const file of pair) {
      assert.equal(fileHash(file.source), file.hash)
      assert.equal(fileHash(file.original), file.hash)
      if (expected === 'absent') assert.ok(!fs.existsSync(file.installed))
      else if (expected === 'damaged' && file === dll) assert.notEqual(fileHash(file.installed), file.hash)
      else assert.equal(fileHash(file.installed), file.hash)
    }
    const entries = await list()
    if (expected === 'absent') return assert.deepEqual(entries, [])
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.equal(entry.source, 'zombiebuddy-native')
    assert.equal(entry.sha256, jar.hash)
    assert.equal(entry.native.sha256, dll.hash)
    assert.equal(entry.enabled, enabled)
    assert.equal(!!entry.issue, expected === 'damaged')
  }
  const apply = async (action, expected, enabled = false) => {
    if (action === 'install' || action === 'repair') {
      // Fail before confirmation if the page would fetch a different source.
      assert.equal(await js("document.querySelector('[data-zb=source] option:checked').dataset.source"), 'cache')
    }
    await click('[data-zb=' + action + ']')
    await ready(`[data-zb=preview][data-action=${action}] [data-zb=confirm]:enabled`)
    const preview = await js("document.querySelector('[data-zb=preview]').textContent")
    assert.ok(preview.includes(game))
    if (action === 'install' || action === 'repair') {
      assert.ok(preview.includes(jar.hash) && preview.includes(dll.hash))
      if (action === 'install') assert.ok(pair.every(file => !fs.existsSync(file.installed)))
      else assert.notEqual(fileHash(dll.installed), dll.hash)
      await click('[data-zb=preview] summary')
      await shot(action + '-preview', 'preview')
    }
    await click('[data-zb=confirm]')
    await ready('[data-zb=result]')
    await state(expected, enabled)
    await shot(action)
  }

  await click('[data-nav=zombiebuddy]')
  await state('absent')
  await shot('ready')
  await apply('install', 'installed')
  await integrity(false)
  await apply('enable', 'installed', true)
  assert.equal(await js("!!document.querySelector('[data-zb=remove],[data-zb=repair]')"), false)
  await apply('disable', 'installed')

  // Damage only the private, newly installed DLL. Leave the verified cache alone.
  assert.equal(path.relative(path.join(game, 'zbNative.dll'), fs.realpathSync(dll.installed)), '')
  const stat = fs.lstatSync(dll.installed)
  assert.ok(stat.isFile() && stat.nlink === 1)
  fs.writeFileSync(dll.installed, 'damaged QA copy', { flag: 'r+' })
  await click('[data-zb=refresh]')
  await state('damaged')
  await integrity(true)
  assert.equal(await js("!!document.querySelector('[data-zb=enable]')"), false)
  await shot('damaged')
  await apply('repair', 'installed')
  await integrity(false)
  await apply('remove', 'absent')
  await click('[aria-label=设置]')
  await until("!!document.querySelector('[data-option=auto-update]')")
  console.log('PACKAGED_ZOMBIEBUDDY_PASS', JSON.stringify({ source: 'cache', defaultOff: true, enabled: true,
    disabled: true, damageDetected: true, repaired: true, removed: true, baselineUnchanged: true, managedIntegrity: true, pluginExecuted: false }))
}

export async function exerciseAgents({ js, click, until, capture, root, target, write }) {
  const { dialog } = await import('electron')
  assert.equal(path.resolve(target), path.join(root, 'frozen', 'home'))
  const jre = path.join(target, 'game', 'jre64')
  assert.ok(!fs.existsSync(jre), 'Refusing to overwrite an existing JRE')
  write(path.join(jre, 'release'), 'JAVA_VERSION="25.0.1"\n')
  for (const dll of ['java', 'instrument', 'jli']) write(path.join(jre, 'bin', dll + '.dll'), 'metadata fixture only')
  const local = path.join(root, 'inert.jar')
  write(local, await inertJar())
  const sample = path.join(target, 'cache', 'mods', 'QA-ZombieBuddy')
  const zombie = path.join(sample, 'libs', 'ZombieBuddy.jar')
  assert.ok(!fs.existsSync(sample))
  write(path.join(sample, '42', 'mod.info'), 'id=ZombieBuddy\nname=Synthetic metadata fixture\n')
  write(zombie, await inertJar('me.zed_0xff.zombie_buddy.Agent'))

  const list = () => js('window.vault.agents.list(' + JSON.stringify(target) + ').then(v => v.entries)')
  const action = name => click('[data-agent=' + name + ']')
  const waitControl = name => until("!!document.querySelector('[data-agent=" + name + "]:enabled')")
  const shot = async (name, element) => {
    await js("document.querySelector('[data-agent=" + element + "]').scrollIntoView({block:'center',behavior:'instant'})")
    await capture(name)
  }
  await click('[aria-label=设置]')
  await click('[data-experiment=agents]')
  await waitControl('pick')
  assert.deepEqual(await list(), [])
  const picker = dialog.showOpenDialog
  const libs = process.env.PZ_AGENT_E2E_NATIVE_LIBS
  let nativePair
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [local] })
    const cases = [['pick', 'jar', local], ['discover', 'zombiebuddy', zombie]]
    if (libs) cases.push(['native', 'zombiebuddy-native'])
    for (const [button, kind, fixture] of cases) {
      const pair = button === 'native' ? stageNative(libs, target, sample, root) : []
      const source = fixture ?? pair[0].source
      const before = fileHash(source)
      await action(button)
      await waitControl('trust')
      assert.equal(await js("document.querySelector('[data-agent=install]').disabled"), true)
      const preview = await js("document.querySelector('[data-agent=preview]').innerText")
      assert.ok(preview.includes(before))
      if (pair.length) {
        assert.ok(preview.includes(pair[1].hash) && preview.includes(path.join(target, 'game')))
        assert.ok(pair.every(file => !fs.existsSync(file.installed)))
        await shot('agent-native-preview', 'preview')
      }
      await action('trust')
      if (button === 'discover') await shot('agent-discovery', 'preview')
      await action('install')
      await waitControl('enable')
      const [installed] = await list()
      assert.equal(installed.enabled, false)
      assert.equal(installed.sha256, before)
      assert.equal(installed.source, kind)
      assert.equal(installed.issue, null)
      if (pair.length) {
        assert.equal(installed.native.sha256, pair[1].hash)
        // This smoke uses the latest verified cache so inspection skips Steam discovery.
        assert.equal(installed.native.version, '2.3.4')
        nativePair = pair
        for (const file of pair) assert.equal(fileHash(file.installed), file.hash)
      }
      await action('enable')
      await waitControl('ack-enable')
      assert.equal(await js("document.querySelector('[data-agent=confirm-enable]').disabled"), true)
      if (button === 'pick') await shot('agent-enable-consent', 'entry')
      await action('ack-enable')
      await action('confirm-enable')
      await waitControl('disable')
      assert.equal((await list())[0].enabled, true)
      await action('disable')
      await waitControl('remove')
      assert.equal((await list())[0].enabled, false)
      for (const file of pair) assert.equal(fileHash(file.installed), file.hash)
      await action('remove')
      await action('confirm-remove')
      await until("!document.querySelector('[data-agent=entry]') && !!document.querySelector('[data-agent=pick]:enabled')")
      assert.deepEqual(await list(), [])
      assert.equal(fileHash(source), before)
      for (const file of pair) {
        assert.ok(!fs.existsSync(file.installed))
        assert.equal(fileHash(file.source), file.hash)
        assert.equal(fileHash(file.original), file.hash)
      }
    }
  } finally { dialog.showOpenDialog = picker }
  if (nativePair) await exerciseZombieBuddy({ js, click, until, capture, target, list, pair: nativePair })
  console.log('PACKAGED_AGENTS_PASS', JSON.stringify({ local: true, syntheticZombieBuddy: true, nativePair: !!libs, defaultOff: true, optIn: true, disabled: true, removed: true, pluginExecuted: false }))
}
