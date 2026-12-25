import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { ZipFile } from 'yazl'
import { nexusApplicationForBuild } from './nexus-application'
import { createModDownloads } from './mod-download-service'
import { createPackageManager } from './mod-package-service'
import { sha } from './incremental-files'
import type { DownloadStatus } from '../shared/mod-download'
import type { IncrementalTarget } from '../shared/incremental'

test('注册应用仅接受公开构建标识，严格模式、冲突及输入错误均不回显参数', () => {
  const strict = { PZ_VAULT_REQUIRE_NEXUS_SSO: '1' }
  assert.equal(nexusApplicationForBuild(null, {}), null)
  assert.equal(nexusApplicationForBuild('test-only', strict), 'test-only')
  assert.equal(nexusApplicationForBuild(null, { ...strict, PZ_VAULT_NEXUS_APPLICATION: 'test-only' }), 'test-only')
  assert.throws(() => nexusApplicationForBuild(null, strict))
  assert.throws(() => nexusApplicationForBuild(null, { PZ_VAULT_REQUIRE_NEXUS_SSO: 'yes' }))
  assert.throws(() => nexusApplicationForBuild('one', { PZ_VAULT_NEXUS_APPLICATION: 'two' }))
  for (const value of ['', ' fixture ', 'https://fixture', 'other&key=fixture']) {
    assert.throws(() => nexusApplicationForBuild(null, { PZ_VAULT_NEXUS_APPLICATION: value }),
      error => !String(error).includes('fixture'))
  }
})

const secret = 'fixture-personal-key'
const forbidden = /fixture-personal-key|hidden-grant|hidden-cdn|98271234|nxm:\/\//
const user = 98271234
const game = { domainName: 'projectzomboid', id: 583 }
const mod = { modId: 77, gameId: 583, game, name: 'Demo', version: '2', status: 'published' }
async function archive(version: string) {
  const zip = new ZipFile()
  zip.addBuffer(Buffer.from('id=Demo\nname=Demo\n'), 'Contents/mods/Demo/42/mod.info')
  zip.addBuffer(Buffer.from(version), 'Contents/mods/Demo/42/revision.txt')
  zip.end()
  return new Uint8Array(await buffer(zip.outputStream))
}

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-nexus-flow-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('pz-nexus-flow-'))
    await fs.rm(base, { recursive: true, force: true, maxRetries: 4 })
  })
  const files = await Promise.all(['v1', 'v2'].map(async (version, index) => {
    const bytes = await archive(version)
    const meta = { modId: 77, fileId: 100 + index, game, category: 'MAIN', name: 'Demo', version, manager: 1,
      detectedFileExtension: 'zip', scannedV2: 'VERIFIED', sizeInBytes: bytes.length }
    return { bytes, meta }
  }))
  const state = { account: 200, clipboard: '', validations: 0, links: 0, hold: undefined as Promise<void> | undefined }
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected external action') }
  const { api, packageFor } = createModDownloads({
    root: base, readNxm: () => state.clipboard, steam: unexpected, pickZip: unexpected, openExternal: unexpected,
    request: async (uri, init) => {
      const url = new URL(uri)
      const key = new Headers(init.headers).get('apikey')
      if (url.hostname === 'files.nexus-cdn.com') {
        assert.equal(key, null)
        return new Response(files[Number(url.pathname.slice(1)) - 100].bytes)
      }
      assert.equal(url.origin, 'https://api.nexusmods.com')
      if (url.pathname === '/v2/graphql') {
        assert.equal(key, null)
        return Response.json({ data: { mod, modFiles: files.map(file => file.meta) } })
      }
      assert.equal(key, secret)
      if (url.pathname === '/v1/users/validate.json') {
        state.validations++
        await state.hold
        return state.account === 200 ? Response.json({ user_id: user, is_premium: false })
          : new Response(secret, { status: state.account })
      }
      const match = /^\/v1\/games\/projectzomboid\/mods\/77\/files\/(10[01])\/download_link.json$/.exec(url.pathname)
      assert.ok(match)
      assert.equal(url.searchParams.get('key'), 'hidden-grant-' + match[1])
      state.links++
      return Response.json([{ URI: 'https://files.nexus-cdn.com/' + match[1] + '?token=hidden-cdn' }])
    }
  })
  const authorize = async (id: number) => {
    const entry = (await api.search('Nexus', '77')).find(row => row.assetId === String(id))!
    state.clipboard = 'nxm://projectzomboid/mods/77/files/' + id + '?key=hidden-grant-' + id +
      '&expires=' + (Math.floor(Date.now() / 1000) + 600) + '&user_id=' + user
    return (await api.nexusLink(entry.id))[0]
  }
  const until = async (id: string, status: DownloadStatus) => {
    for (let i = 0; i < 500; i++) {
      const row = (await api.list()).find(row => row.id === id)
      if (row?.status === status) return row
      await wait(10)
    }
    assert.fail('任务未进入 ' + status)
  }
  assert.equal(await api.connectNexus(secret), 'standard')
  return { api, packageFor, state, base, authorize, until }
}

test('账号拒绝暂停正在下载和排队任务，重连后逐文件授权，恢复复用原任务', async t => {
  const { api, state, authorize, until } = await fixture(t)
  const a = await authorize(100), b = await authorize(101)
  const before = state.validations
  let release!: () => void
  state.hold = new Promise<void>(resolve => { release = resolve })
  const first = await api.start(a.id)
  const second = await api.start(b.id)
  assert.equal(second.status, 'queued')
  state.account = 401
  release()
  for (const task of [first, second]) {
    const row = await until(task.id, 'paused')
    assert.equal(row.nexusRequired, 'connect')
    assert.doesNotMatch(JSON.stringify(row), forbidden)
  }
  assert.equal(state.validations, before + 1)
  assert.equal(state.links, 0)
  assert.equal(await api.nexusStatus(), 'unconfigured')
  await assert.rejects(api.start(a.id), /失效/)
  state.account = 200
  await api.connectNexus(secret)
  assert.ok((await api.list()).every(row => row.nexusRequired === 'confirm'))
  await assert.rejects(api.control(first.id, 'resume'), /NXM/)
  const fresh = await authorize(100)
  assert.equal((await api.start(fresh.id)).id, first.id)
  await api.control(first.id, 'resume')
  await until(first.id, 'completed')
  assert.equal((await until(second.id, 'paused')).nexusRequired, 'confirm')
  assert.equal(state.links, 1)
})

test('临时 API 限流保持会话，账号复核失败时清除旧结果和临时授权', async t => {
  const { api, state, authorize } = await fixture(t)
  const original = await authorize(100)
  state.account = 429
  await assert.rejects(api.search('Nexus', '77'), /额度/)
  assert.equal(await api.nexusStatus(), 'standard')
  state.account = 403
  await assert.rejects(api.nexusLink(original.id), /重新连接/)
  assert.equal(await api.nexusStatus(), 'unconfigured')
  await assert.rejects(api.start(original.id), /失效/)
  assert.equal(state.links, 0)
})

test('普通账号逐文件授权 → 真实本地 ZIP 缓存、安装、更新、重启回滚及基线复核', async t => {
  const { api, packageFor, base, authorize, until } = await fixture(t)
  const root = path.join(base, 'frozen', 'qa')
  const target = { managerRoot: base, config: {
    ManagerRoot: base, FreezeRoot: root, GamePath: path.join(root, 'game'), CachePath: path.join(root, 'cache'),
    ManifestPath: path.join(root, 'manifests'), ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups'),
    Version: '42.23.0', StorageMode: 'FullCopy', BuildID: '12345'
  } } satisfies IncrementalTarget
  const mods = path.join(root, 'cache', 'mods')
  const baseline = path.join(target.config.ManifestPath, 'mods.sha256.csv')
  await Promise.all([target.config.GamePath, target.config.ManifestPath, path.join(mods, 'keep', '42')]
    .map(dir => fs.mkdir(dir, { recursive: true })))
  const preexisting = path.join('keep', '42', 'mod.info')
  await fs.writeFile(path.join(mods, preexisting), 'id=base')
  await fs.writeFile(baseline, '\uFEFF"RelativePath","Length","SHA256"\r\n"' + preexisting + '","7","' + sha('id=base') + '"\r\n')
  const manager = () => createPackageManager({
    base, downloads: api.list, packageFor, steam: async () => ({ steamPath: null, workshopPath: null }),
    target: async expected => { assert.equal(expected, root); return target },
    check: async () => undefined, checkThin: async () => undefined, after: async () => undefined
  })
  const packages = manager()
  for (const id of [100, 101]) {
    const file = await authorize(id)
    const row = await until((await api.start(file.id)).id, 'completed')
    const plan = await packages.inspect(root, row.id)
    assert.equal(plan.items[0].modId, 'Demo')
    assert.equal(!!plan.items[0].update, id === 101)
    const installed = await packages.install(root, plan.token, [plan.items[0].id], false)
    const [entry] = await packages.installed(root)
    assert.equal(entry.task.source, 'Nexus')
    assert.equal(entry.task.assetId, String(id))
    assert.equal(entry.task.sha256, row.sha256)
    assert.ok((await fs.readFile(baseline, 'utf8')).includes(sha(row.version!)))
    assert.doesNotMatch(await fs.readFile(installed.receiptPath, 'utf8'), forbidden)
    assert.doesNotMatch(await fs.readFile(path.join(base, 'mod-downloads', row.id, 'task.json'), 'utf8'), forbidden)
  }
  await api.disconnectNexus()
  const reopened = manager()
  const [last] = await reopened.installed(root)
  await reopened.change(root, last.id, 'rollback')
  const [restored] = await reopened.installed(root)
  assert.equal(restored.task.assetId, '100')
  assert.equal(await fs.readFile(path.join(mods, restored.directory, '42', 'revision.txt'), 'utf8'), 'v1')
  const manifest = await fs.readFile(baseline, 'utf8')
  assert.ok(manifest.includes(sha('v1')) && !manifest.includes(sha('v2')) && manifest.includes(sha('id=base')))
})
