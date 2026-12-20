import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeConfig } from '../shared/types'
import { assertPackagesSettled, baselineRoots, sha, type Tree } from './incremental-files'
import { createZombieBuddy } from './zombiebuddy-service'
import { folderName } from './zombiebuddy-sources'
import { switchBaseline } from './zombiebuddy-transaction'

const header = '"RelativePath","Length","SHA256"\r\n'
const line = (file: string) => '"' + file + '","1","' + sha('a') + '"\r\n'
async function fixture(t: TestContext) {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-zb-'))
  t.after(() => fs.rm(managerRoot, { recursive: true, force: true }))
  const target = path.join(managerRoot, 'frozen', 'test')
  const game = path.join(target, 'game')
  const cache = path.join(target, 'cache')
  const manifests = path.join(target, 'manifests')
  const config: FreezeConfig = {
    ManagerRoot: managerRoot, FreezeRoot: target, Version: '42.23.0', BuildID: '42', StorageMode: 'FullCopy',
    GamePath: game, CachePath: cache, ManifestPath: manifests, BackupPath: path.join(target, 'backups'),
    ReportPath: path.join(target, 'reports')
  }
  for (const dir of [path.join(game, 'jre64'), cache, manifests]) await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(game, 'jre64', 'release'), 'JAVA_VERSION="25.0.1"\n')
  const baseline = path.join(manifests, 'mods.sha256.csv')
  await fs.writeFile(baseline, header)
  const downloads: string[] = []
  const api = createZombieBuddy({
    base: path.join(managerRoot, 'local'),
    target: async () => ({ managerRoot, config }),
    check: async () => {},
    workshop: async () => { throw new Error('offline') },
    official: async version => { downloads.push(version); throw new Error('simulated network failure') }
  })
  const options = await api.inspect(target)
  const preview = () => api.preview(target, 'install', options.recommended!)
  return { target, api, downloads, game, cache, config, manifests, baseline, options, preview }
}

test('offline inspection and preview are read-only, per-build, expiring and single use', async t => {
  const { target, game, api, downloads, options, preview, cache } = await fixture(t)
  assert.equal(options.state, 'absent')
  assert.deepEqual(options.choices.map(v => [v.source, v.version]), [['official', '2.3.4'], ['official', '2.3.3']])
  assert.equal(options.recommended, options.choices[0].id)
  for (const action of ['switch', 'adopt', 'update', 'repair', 'enable', 'disable', 'remove'] as const) {
    await assert.rejects(api.preview(target, action, options.recommended!))
  }
  await assert.rejects(api.preview(target, 'install', '../not-a-source'))
  await assert.rejects(api.preview(target, 'install', options.recommended!.toLowerCase()))
  await assert.rejects(api.apply(target, (await preview()).token, false))
  await assert.rejects(api.apply(target + '-other', (await preview()).token, true))
  const old = await preview()
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + 601_000)
  await assert.rejects(api.apply(target, old.token, true), /确认/)
  clock.mock.restore()
  assert.deepEqual(downloads, [])
  const current = await preview()
  await assert.rejects(api.apply(target, current.token, true), /network failure/)
  await assert.rejects(api.apply(target, current.token, true), /确认/)
  assert.deepEqual(downloads as string[], ['2.3.4'])
  assert.deepEqual(await fs.readdir(game), ['jre64'])
  assert.deepEqual(await fs.readdir(cache), [])
})

test('stale previews and foreign native files cannot overwrite any local installation', async t => {
  const { target, game, api, downloads, config, baseline, preview } = await fixture(t)
  const first = await preview()
  await fs.appendFile(baseline, line('Other/42/mod.info'))
  await assert.rejects(api.apply(target, first.token, true), /变化/)
  const second = await preview()
  config.BuildID = '43'
  await assert.rejects(api.apply(target, second.token, true), /变化/)
  const third = await preview()
  const file = path.join(game, 'ZombieBuddy.jar')
  await fs.writeFile(file, 'unrecognized')
  await assert.rejects(api.apply(target, third.token, true), /手动/)
  assert.equal((await api.inspect(target)).state, 'blocked')
  await fs.link(file, file + '.alias')
  await assert.rejects(preview(), /普通文件/)
  assert.equal(await fs.readFile(file, 'utf8'), 'unrecognized')
  assert.deepEqual(downloads, [])
})

test('refuse manual parameters, pre-existing baseline ownership and unsupported builds', async t => {
  const { config, api, target, manifests, preview } = await fixture(t)
  config.LaunchArguments = ['-agentpath:zbNative.dll']
  await assert.rejects(preview(), /参数/)
  config.LaunchArguments = []
  config.Version = '41.78.16'
  await assert.rejects(preview(), /42/)
  config.Version = '42.21.0'
  config.StorageMode = 'ThinReference'
  assert.equal((await api.inspect(target)).state, 'blocked')
  config.StorageMode = 'Deduplicated'
  assert.equal((await api.inspect(target)).state, 'absent')
  await fs.writeFile(path.join(manifests, 'game.sha256.csv'), header + line('ZBNATIVE.DLL'))
  await assert.rejects(preview(), /基线/)
})

test('duplicate MOD roots, unusable source and pending transactions stop launch and import', async t => {
  const { cache, target, api, preview } = await fixture(t)
  for (const dir of [folderName, 'Other']) {
    const root = path.join(cache, 'mods', dir, '42')
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, 'mod.info'), 'id=ZombieBuddy\nname=ZombieBuddy\n')
    assert.equal((await api.inspect(target)).state, 'blocked')
  }
  await assert.rejects(preview(), /多个/)
  const reports = path.join(target, 'reports', 'zombiebuddy')
  await fs.mkdir(reports, { recursive: true })
  await fs.writeFile(path.join(reports, 'pending.json'), '{}')
  await assert.rejects(assertPackagesSettled(target), /ZombieBuddy/)
  await assert.rejects(preview(), /未完成/)
})

test('cache baseline replacement preserves unrelated paths, BOM, line endings and similar names', () => {
  const other = '\uFEFF' + header + line('ZombieBuddyCopy/42/mod.info') + line('default.txt')
  const input = Buffer.from(other + line('zombiebuddy\\42\\mod.info'))
  const tree: Tree = { identity: 'id', digest: 'snapshot', directories: [''], bytes: 1,
    entries: [{ relative: 'new', bytes: 1, hash: sha('a') }] }
  assert.throws(() => switchBaseline(input, 'ZombieBuddy', false, tree), /基线/)
  const after = switchBaseline(input, 'ZombieBuddy', true, tree)
  assert.equal(after.toString(), other + line(path.join('ZombieBuddy', 'new')))
  assert.equal(baselineRoots(after).size, 3)
  assert.throws(() => switchBaseline(input, '../Other', true, tree))
})
