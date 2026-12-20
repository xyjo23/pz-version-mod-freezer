import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { zombieCatalog } from './zombiebuddy-catalog'
import { stageOfficialZombieBuddy } from './zombiebuddy-official'

async function fixture(t: TestContext, response: () => Response = () => new Response(null, { status: 404 })) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-zb-official-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const calls: { url: string; options: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push({ url, options })
    return response()
  })
  return { parent, calls, run: (version = '2.3.4') => stageOfficialZombieBuddy(version, parent) }
}

test('official catalog has separate versioned JARs and the reviewed x64 loader', () => {
  const versions = zombieCatalog.map(item => item.version)
  assert.deepEqual(versions.slice(-2), ['2.3.4', '2.3.3'])
  assert.equal(new Set(versions).size, versions.length)
  assert.equal(new Set(zombieCatalog.map(item => item.jar)).size, versions.length)
  for (const item of zombieCatalog) {
    assert.match(item.jar, /^[0-9A-F]{64}$/)
    assert.match(item.dll, /^[0-9A-F]{64}$/)
    assert.ok(item.jarBytes > 0 && item.jarBytes < 128 * 1024 ** 2)
    assert.ok(item.dllBytes > 0 && item.dllBytes < 8 * 1024 ** 2)
    assert.ok(Object.isFrozen(item))
  }
})

test('staging refuses unknown versions, redirected directories and occupied destinations before networking', async t => {
  const { parent, calls, run } = await fixture(t)
  for (const input of ['latest', '2.3.4/../main', 'https://example.invalid/file.jar', 'constructor']) {
    await assert.rejects(run(input), /不支持/)
  }
  await assert.rejects(stageOfficialZombieBuddy('2.3.3', 'relative'), /绝对路径/)
  const root = path.join(parent, 'WS3619862853__ZombieBuddy')
  const existing = path.join(parent, 'existing')
  await fs.mkdir(existing)
  await fs.symlink(existing, root, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(run(), /链接|联接/)
  await fs.unlink(root)
  await fs.writeFile(root, 'existing')
  await assert.rejects(run(), /已存在/)
  assert.equal(await fs.readFile(root, 'utf8'), 'existing')
  assert.equal(calls.length, 0)
})

test('pinned tag requests do not use latest releases, credentials or implicit redirects', async t => {
  const { parent, calls, run } = await fixture(t)
  for (const { version } of zombieCatalog) {
    await assert.rejects(run(version), /HTTP 404/)
    const request = calls.at(-1)!
    assert.equal(request.url, 'https://codeload.github.com/zed-0xff/ZombieBuddy/zip/refs/tags/v' + version)
    assert.equal(request.options.credentials, 'omit')
    assert.equal(request.options.redirect, 'manual')
    assert.ok(request.options.signal)
  }
  assert.deepEqual(await fs.readdir(parent), [])
})

test('unsafe redirects are rejected before contacting the destination', async t => {
  let location = ''
  const { calls, run } = await fixture(t, () => new Response(null, { status: 302, headers: { location } }))
  for (location of [
    'http://release-assets.githubusercontent.com/file',
    'https://release-assets.githubusercontent.com.invalid/file',
    'https://other@objects.githubusercontent.com/file',
    'https://objects.githubusercontent.com:9443/file',
    'https://github.com/untrusted/other', 'file:///other'
  ]) {
    const before = calls.length
    await assert.rejects(run(), /重定向/)
    assert.equal(calls.length, before + 1)
  }
  location = 'https://release-assets.githubusercontent.com/file'
  const before = calls.length
  await assert.rejects(run(), /重定向过多/)
  assert.equal(calls.length, before + 4)
})

test('short, oversized or incorrect digest payloads leave no staged MOD', async t => {
  let response: Response
  const { parent, run } = await fixture(t, () => response)
  response = new Response('data', { headers: { 'content-length': '90000000' } })
  await assert.rejects(run(), /长度/)
  response = new Response(new Uint8Array(1_375_103))
  await assert.rejects(run(), /超出|超过/)
  response = new Response(new Uint8Array(1_375_102))
  await assert.rejects(run(), /指纹/)
  response = new Response('truncated')
  await assert.rejects(run(), /指纹/)
  assert.deepEqual(await fs.readdir(parent), [])
})
