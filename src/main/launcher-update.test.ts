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
  const state = { idleCalls: 0, onIdle: async (_n: number) => {}, tag: 'v1.0.0', host: 'release-assets.githubusercontent.com', hash, data, approved: false, game: false, launched: '', count: 0 }
  const create = (current = '0.13.0-preview.1', body?: (signal: AbortSignal) => Response) => createLauncherUpdate({
    base, current, portable,
    confirm: async () => state.approved,
    assertReady: async () => { await state.onIdle(++state.idleCalls); if (state.game) throw new Error('游戏正在运行') },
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
      return body ? body(init!.signal!) : new Response(state.data)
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
  const file = state.launched
  state.launched = ''
  await assert.rejects(restarted.install('1.0.0'), /校验/)
  assert.equal(state.launched, '')
  await assert.rejects(restarted.install('1.0.0'), /请先下载/)
  assert.equal((await restarted.check()).ready, false)
  const original = state.data
  state.data = 'wrong bytes'
  await assert.rejects(restarted.download('1.0.0'), /校验/)
  assert.equal(await fs.readFile(file, 'utf8'), 'modified')
  state.data = original
  assert.ok((await restarted.download('1.0.0')).ready)
  assert.equal(await fs.readFile(file, 'utf8'), original)
  assert.equal(state.launched, '')
  assert.ok(await restarted.install('1.0.0'))
  assert.equal(state.launched, file)
})

test('a truncated cache is recoverable but a linked or non-file destination is never overwritten', async t => {
  const { create, state, base } = await harness(t)
  const api = create()
  const checked = await api.check()
  const folder = path.join(base, 'launcher-updates', checked.sha256!)
  const dest = path.join(folder, checked.name)
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(dest, '')
  assert.equal((await api.check()).ready, false)
  assert.ok((await api.download(checked.version)).ready)
  const outside = path.join(base, 'keep')
  await fs.link(dest, outside)
  await assert.rejects(api.download(checked.version), /路径异常/)
  await assert.rejects(api.check(), /路径异常/)
  await fs.unlink(dest)
  assert.equal((await api.check()).ready, false)
  await fs.mkdir(dest)
  await assert.rejects(api.download(checked.version), /路径异常/)
  await assert.rejects(api.check(), /路径异常/)
  assert.ok((await fs.stat(dest)).isDirectory())
  assert.equal(await fs.readFile(outside, 'utf8'), state.data)
  assert.equal(state.count, 1)
  assert.equal(state.launched, '')
})

test('a progressing slow download survives five minutes and a stalled one cleans up for retry', async t => {
  const { base, create, state } = await harness(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stall = true
  const api = create(undefined, signal => {
    if (stall) {
      stall = false
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
          t.mock.timers.tick(60001)
        }
      }))
    }
    let offset = 0
    return new Response(new ReadableStream({
      pull(controller) {
        if (offset === state.data.length) { controller.close(); return }
        t.mock.timers.tick(45000)
        signal.throwIfAborted()
        controller.enqueue(Buffer.from(state.data[offset++]))
      }
    }, { highWaterMark: 0 }))
  })
  const checked = await api.check()
  await assert.rejects(api.download(checked.version), /60 秒/)
  const folder = path.join(base, 'launcher-updates', checked.sha256!)
  assert.deepEqual(await fs.readdir(folder), [])
  const ready = await api.download(checked.version)
  assert.ok(ready.ready)
  assert.equal(await fs.readFile(path.join(folder, ready.name), 'utf8'), state.data)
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

test('交接前的空闲检查期间替换同长缓存，安装与便携模式均停止', async t => {
  for (const portable of [true, false]) {
    const { create, state, base } = await harness(t, portable)
    const api = create()
    const release = await api.check()
    await api.download(release.version)
    state.approved = true
    const dest = path.join(base, 'launcher-updates', release.sha256!, release.name)
    state.onIdle = async n => {
      if (n !== 2) return
      await fs.rename(dest, dest + '.old')
      await fs.writeFile(dest, 'x'.repeat(state.data.length))
    }
    await assert.rejects(api.install(release.version), /交接前更新包发生变化/)
    assert.equal(state.launched, '')
    await assert.rejects(api.install(release.version), /请先下载/)
    assert.equal((await api.check()).ready, false)
  }
})
