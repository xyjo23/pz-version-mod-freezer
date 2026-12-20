import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { createModDownloads } from './mod-download-service'
import { authorizeNexus, hasNexusApplication, type SocketFactory } from './mod-download-sso'

const secret = 'test-secret-value-123'
class Socket extends EventEmitter {
  requests: string[] = []
  pings = 0
  closed = 0
  send(data: string) { this.requests.push(data) }
  ping() { this.pings++ }
  terminate() { this.closed++; this.emit('close') }
  message(data: unknown, binary = false) {
    this.emit('message', Buffer.from(JSON.stringify({ success: true, data, error: null })), binary)
  }
}

async function fixture(t: TestContext, slug: string | null = 'fixture-app') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-sso-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const socket = new Socket()
  const pages: string[] = []
  const addresses: string[] = []
  const requests: string[] = []
  const options = {
    root, nexusApplication: slug, steam: async () => ({ steamPath: null, workshopPath: null }),
    pickZip: async () => null, openExternal: async (url: string) => { pages.push(url) },
    socketFor: (url: string) => { addresses.push(url); return socket as unknown as ReturnType<SocketFactory> }
  }
  const { api } = createModDownloads({
    ...options, request: async (url, init) => {
      requests.push(url)
      assert.equal(new Headers(init.headers).get('apikey'), secret)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      return Response.json({ user_id: 42, is_premium: false })
    }
  })
  return { api, socket, root, pages, requests, addresses, options }
}

test('SSO is inert until an application reference is configured', async t => {
  const { api, pages, addresses, requests } = await fixture(t, null)
  assert.equal(await api.nexusSsoStatus(), 'unavailable')
  for (const invalid of [null, undefined, '', 'spoof&application=other', 'https://other', 'real.app', ' x ']) {
    assert.equal(hasNexusApplication(invalid), false)
  }
  await assert.rejects(api.connectNexusSso(), /官方应用标识/)
  assert.deepEqual([pages, addresses, requests], [[], [], []])
})

test('protocol 2 opens one official page after handshake and validates a memory-only key', async t => {
  const { api, pages, socket, root, requests, addresses } = await fixture(t)
  const pending = api.connectNexusSso()
  assert.equal(await api.nexusSsoStatus(), 'waiting')
  assert.deepEqual(addresses, ['wss://sso.nexusmods.com'])
  await assert.rejects(api.connectNexusSso())
  await assert.rejects(api.connectNexus(secret))
  socket.emit('open')
  assert.equal(pages.length, 0)
  const handshake = JSON.parse(socket.requests[0])
  assert.match(handshake.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(handshake, { id: handshake.id, token: null, protocol: 2 })
  socket.message({ connection_token: 'temporary' })
  assert.deepEqual(pages, ['https://www.nexusmods.com/sso?id=' + handshake.id + '&application=fixture-app'])
  socket.message({ api_key: secret })
  assert.equal(await pending, 'standard')
  assert.equal(socket.closed, 1)
  assert.deepEqual(requests, ['https://api.nexusmods.com/v1/users/validate.json'])
  assert.equal(await api.nexusSsoStatus(), 'ready')
  assert.equal(await api.nexusStatus(), 'standard')
  await api.disconnectNexus()
  assert.equal(await api.nexusStatus(), 'unconfigured')
  assert.deepEqual(await fs.readdir(root), [])
})

test('cancellation and disconnect invalidate outstanding SSO sessions including late replies', async t => {
  for (const action of ['disconnectNexus', 'cancelNexusSso'] as const) {
    const { api, socket, requests } = await fixture(t)
    const check = assert.rejects(api.connectNexusSso(), /取消/)
    socket.emit('open')
    socket.message({ connection_token: 'opaque' })
    await api[action]()
    socket.message({ api_key: secret })
    await check
    assert.equal(await api.nexusStatus(), 'unconfigured')
    assert.deepEqual(requests, [])
    assert.equal(socket.closed, 1)
  }
})

test('invalid SSO frames, close, transport errors and API denial are sanitized', async t => {
  for (const fail of [
    (s: Socket) => s.message({ api_key: secret }), (s: Socket) => s.message({ connection_token: secret }, true),
    (s: Socket) => s.emit('close'), (s: Socket) => s.emit('error', new Error(secret)),
    (s: Socket) => s.emit('message', Buffer.from(secret), false),
    (s: Socket) => s.emit('message', Buffer.from(JSON.stringify({ success: false, error: secret })), false)
  ]) {
    const { api, socket, pages, requests } = await fixture(t)
    const pending = api.connectNexusSso()
    socket.emit('open')
    fail(socket)
    await assert.rejects(pending, error => !String(error).includes(secret))
    assert.equal(await api.nexusStatus(), 'unconfigured')
    assert.deepEqual([pages, requests], [[], []])
  }
  const { socket, options } = await fixture(t)
  const { api } = createModDownloads({ ...options, request: async () => new Response(secret, { status: 401 }) })
  const pending = api.connectNexusSso()
  socket.emit('open')
  socket.message({ connection_token: 'opaque' })
  socket.message({ api_key: secret })
  await assert.rejects(pending, /无法验证/)
  assert.equal(await api.nexusStatus(), 'unconfigured')
})

test('cancelling during server validation cannot reconnect the account', async t => {
  const { socket, options } = await fixture(t)
  let done!: (response: Response) => void
  const { api } = createModDownloads({ ...options, request: () => new Promise(resolve => { done = resolve }) })
  const pending = api.connectNexusSso()
  socket.emit('open')
  socket.message({ connection_token: 'temporary' })
  socket.message({ api_key: secret })
  await tick()
  await api.cancelNexusSso()
  done(Response.json({ user_id: 42, is_premium: true }))
  await assert.rejects(pending, /取消/)
  assert.equal(await api.nexusStatus(), 'unconfigured')
})

test('SSO keepalive and time limit close the socket without storing an account', async t => {
  const { options, socket } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const pending = authorizeNexus('fixture', options.openExternal, new AbortController().signal, options.socketFor)
  socket.emit('open')
  socket.message({ connection_token: 'opaque' })
  t.mock.timers.tick(30_000)
  assert.equal(socket.pings, 1)
  t.mock.timers.tick(150_001)
  await assert.rejects(pending, /超时/)
  assert.equal(socket.closed, 1)
})
