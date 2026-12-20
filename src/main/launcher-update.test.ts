import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLauncherUpdate, newer } from './launcher-update'

const root = 'https://github.com/xyjo23/pz-version-mod-freezer/releases/'
async function harness(t: TestContext, portable = false) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-release-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const data = 'test bytes only'
  const hash = createHash('sha256').update(data).digest('hex')
  const state = { tag: 'v1.0.0', host: 'release-assets.githubusercontent.com', hash, data, approved: false, game: false, launched: '', count: 0 }
  const create = (current = '0.13.0-preview.1') => createLauncherUpdate({
    base, current, portable,
    confirm: async () => state.approved,
    assertReady: async () => { if (state.game) throw new Error('游戏正在运行') },
    launch: async file => { state.launched = file },
    request: async (input, init) => {
      assert.equal(init?.redirect, 'manual')
      assert.equal(init?.credentials, 'omit')
      const url = String(input)
      if (url === root + 'latest') return Response.redirect(root + 'tag/' + state.tag, 302)
      if (url.startsWith(root + 'download/')) return Response.redirect('https://' + state.host + '/' + path.basename(url), 302)
      assert.equal(new URL(url).hostname, 'release-assets.githubusercontent.com')
      if (url.endsWith('SHA256.txt')) return new Response(state.hash + '  PZ-Vault-' + (portable ? 'Portable' : 'Setup') + '-1.0.0-x64.exe\n')
      state.count++
      return new Response(state.data)
    }
  })
  return { create, state, base, hash }
}

test('stable versions compare numerically including preview upgrades, with no downgrade', async t => {
  assert.ok(newer('0.9.8', '0.10.0'))
  assert.ok(newer('1.0.0-preview.1', '1.0.0'))
  assert.ok(!newer('0.13.0-preview.1', '0.9.3'))
  assert.ok(!newer('1.0.0', '1.0.0'))
  assert.throws(() => newer('1.0.0', '../v9.0.0'))
  const { create, state } = await harness(t)
  const api = create('2.0.0')
  assert.equal((await api.check()).available, false)
  await assert.rejects(api.download('1.0.0'))
  state.tag = 'v2.1.0-rc'
  await assert.rejects(api.check())
})

for (const portable of [true, false]) test('verified ' + (portable ? 'portable' : 'installer') + ' is reused after restart, requires consent and idle game', async t => {
  const { create, state, hash } = await harness(t, portable)
  const api = create()
  await assert.rejects(api.download('1.0.0'))
  const checked = await api.check()
  assert.equal(checked.sha256, hash.toUpperCase())
  assert.equal(checked.ready, false)
  await assert.rejects(api.download('0.0.1'))
  let progress = 0
  const ready = await api.download('1.0.0', p => { progress = p.completedBytes })
  assert.ok(ready.ready)
  assert.equal(progress, state.data.length)
  const restarted = create()
  assert.equal((await restarted.check()).ready, true)
  assert.equal(state.count, 1)
  assert.equal(await restarted.install('1.0.0'), false)
  state.approved = state.game = true
  await assert.rejects(restarted.install('1.0.0'), /游戏/)
  assert.equal(state.launched, '')
  state.game = false
  assert.equal(await restarted.install('1.0.0'), true)
  assert.equal(await fs.readFile(state.launched, 'utf8'), state.data)
  await fs.writeFile(state.launched, 'modified')
  state.launched = ''
  await assert.rejects(restarted.install('1.0.0'), /校验/)
  assert.equal(state.launched, '')
})

test('rejects foreign redirects, bad checksums and a changed release before confirmation', async t => {
  const { create, state, hash } = await harness(t)
  const api = create()
  state.host = 'example.invalid'
  await assert.rejects(api.check(), /重定向/)
  state.host = 'release-assets.githubusercontent.com'
  state.hash = 'no-digest'
  await assert.rejects(api.check(), /校验/)
  state.hash = 'a'.repeat(64)
  await api.check()
  await assert.rejects(api.download('1.0.0'), /校验/)
  state.hash = hash
  await api.check()
  await api.download('1.0.0')
  state.approved = true
  state.hash = 'b'.repeat(64)
  await assert.rejects(api.install('1.0.0'), /变化/)
  assert.equal(state.launched, '')
})
