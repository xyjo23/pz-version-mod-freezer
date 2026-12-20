// Synthetic Java metadata only. premain contains just "return". No external
// plugin is used, no game is started and no class is executed by this smoke.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'

import { ZipFile } from 'yazl'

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

export async function exerciseAgents({ js, click, until, capture, root, target, write }) {
  const { dialog } = await import('electron')
  assert.equal(path.resolve(target), path.join(root, 'frozen', 'home'))
  const sha = bytes => createHash('sha256').update(bytes).digest('hex').toUpperCase()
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
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [local] })
    for (const [button, source] of [['pick', local], ['discover', zombie]]) {
      const before = sha(fs.readFileSync(source))
      await action(button)
      await waitControl('trust')
      assert.equal(await js("document.querySelector('[data-agent=install]').disabled"), true)
      assert.ok((await js("document.querySelector('[data-agent=preview]').innerText")).includes(before))
      await action('trust')
      if (button === 'discover') await shot('agent-discovery', 'preview')
      await action('install')
      await waitControl('enable')
      const [installed] = await list()
      assert.equal(installed.enabled, false)
      assert.equal(installed.sha256, before)
      assert.equal(installed.source, button === 'pick' ? 'jar' : 'zombiebuddy')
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
      await action('remove')
      await action('confirm-remove')
      await until("!document.querySelector('[data-agent=entry]') && !!document.querySelector('[data-agent=pick]:enabled')")
      assert.deepEqual(await list(), [])
      assert.equal(sha(fs.readFileSync(source)), before)
    }
  } finally { dialog.showOpenDialog = picker }
  console.log('PACKAGED_AGENTS_PASS', JSON.stringify({ local: true, syntheticZombieBuddy: true, defaultOff: true, optIn: true, disabled: true, removed: true, pluginExecuted: false }))
}
