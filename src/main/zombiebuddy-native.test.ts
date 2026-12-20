import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import type { AgentIdentity } from '../shared/experimental-agents'
import type { FreezeConfig } from '../shared/types'
import { readPremain, snapshotFile, zombiePremain } from './experimental-agent-inspect'
import { agentLaunch, createExperimentalAgents } from './experimental-agents'
import { sha } from './incremental-files'
import {
  checkedNative, installNative, nativeDestination, nativeSource, removeNative, validateNative, zombie234
} from './zombiebuddy-native'

// No real binaries are read or executed. The .dll fixtures contain plain text only.
const fixtures = import(new URL('../../scripts/agent-packaged-fixture.mjs', import.meta.url).href) as Promise<{
  inertJar(entry?: string, extra?: string): Promise<Buffer>
}>
const dummy = Buffer.alloc(5120, 'x')
const metadata: AgentIdentity = {
  source: 'zombiebuddy-native', name: 'ZombieBuddy.jar', premain: zombiePremain, classMajor: 52,
  bytes: zombie234.jarBytes, sha256: zombie234.jar, native: { version: '2.3.4', sha256: zombie234.dll, bytes: 5120 }
}

async function temporary(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-native-qa-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(t: TestContext) {
  const root = await temporary(t)
  const base = path.join(root, 'launcher')
  const target = path.join(root, 'frozen', 'sample')
  const config: FreezeConfig = {
    ManagerRoot: root, FreezeRoot: target, StorageMode: 'FullCopy', Version: '42.21.0', BuildID: '1',
    GamePath: path.join(target, 'game'), CachePath: path.join(target, 'cache'),
    ManifestPath: path.join(target, 'manifests'), BackupPath: path.join(target, 'backups'), ReportPath: path.join(target, 'reports')
  }
  const game = config.GamePath
  const mod = path.join(config.CachePath, 'mods', 'WS3619862853__ZombieBuddy')
  const jar = path.join(mod, 'libs', 'ZombieBuddy.jar')
  const dll = path.join(mod, 'libs', 'zbNative.dll')
  await fs.mkdir(path.join(game, 'jre64'), { recursive: true })
  await fs.writeFile(path.join(game, 'jre64', 'release'), 'JAVA_VERSION="25.0.1"\n')
  await fs.mkdir(path.join(mod, '42'), { recursive: true })
  await fs.writeFile(path.join(mod, '42', 'mod.info'), 'id=ZombieBuddy\nversionMin=42\n')
  await fs.mkdir(path.dirname(jar))
  const content = await (await fixtures).inertJar(zombiePremain)
  await fs.writeFile(jar, content)
  await fs.writeFile(dll, dummy)
  const api = createExperimentalAgents({
    base, target: async () => ({ managerRoot: root, config }),
    check: async () => {}, pickJar: async () => jar
  })
  // Build schema 1 receipts independently, including rows written before native support.
  const key = sha(JSON.stringify([target.toLowerCase(), config.Version, config.BuildID, null, null]))
  const dir = path.join(base, 'experimental-agents', key)
  const seed = async (entry: AgentIdentity & { owned?: object }, id = randomUUID()) => {
    await fs.mkdir(dir, { recursive: true })
    const entries = [{ ...entry, id, enabled: false }]
    await fs.writeFile(path.join(dir, 'agents.json'), JSON.stringify({ schema: 1, key, entries, digest: sha(JSON.stringify(entries)) }))
    return id
  }
  return { api, target, game, jar, dll, content, dir, seed, launch: () => agentLaunch(base, config) }
}

test('native identity requires the pinned pair, entry point, version and native source', () => {
  assert.doesNotThrow(() => validateNative(metadata))
  const dll = metadata.native!
  const invalid: Partial<AgentIdentity>[] = [
    { source: 'zombiebuddy' }, { source: 'jar' }, { premain: 'fixture.Other' }, { name: 'other.jar' },
    { sha256: sha('wrong jar') }, { native: undefined }, { native: { ...dll, sha256: sha(dummy) } },
    { native: { ...dll, version: '2.3.5' } }, { native: { ...dll, bytes: 5119 } }
  ]
  for (const change of invalid) assert.throws(() => validateNative({ ...metadata, ...change }), JSON.stringify(change))
})

test('native review rejects a matching MOD ID with foreign content, a hard link, or the wrong entry', async t => {
  const { api, target, jar, dll, game } = await fixture(t)
  const preview = () => api.preview(target, 'zombiebuddy-native')
  await assert.rejects(api.preview(target, 'jar'), /自动查找/)
  await assert.rejects(api.preview(target, 'unknown' as never), /来源/)
  await assert.rejects(preview(), /版本核对/)
  await assert.rejects(nativeSource(jar, { ...metadata }), /版本核对/)
  await fs.link(dll, dll + '.alias')
  await assert.rejects(preview(), /独立普通文件/)
  await fs.writeFile(jar, await (await fixtures).inertJar('fixture.Other'))
  await assert.rejects(preview(), /入口类/)
  assert.deepEqual(await fs.readdir(game), ['jre64'])
  assert.deepEqual((await api.list(target)).entries, [])
})

test('leftover native launch arguments must not activate a disabled install', async t => {
  const game = await temporary(t)
  await assert.rejects(nativeDestination(game, ['-agentlib:zbNative']), /启动参数/)
  for (const [name, opt] of [['ProjectZomboid64.json', '-agentpath:ZBNATIVE.dll'], ['ProjectZomboid64.bat', '-javaagent:ZombieBuddy.jar']]) {
    const file = path.join(game, name)
    await fs.writeFile(file, opt)
    await assert.rejects(nativeDestination(game), /启动参数/)
    assert.equal(await fs.readFile(file, 'utf8'), opt)
    await fs.unlink(file)
  }
})

test('destination collisions and pending updates stop installation and launch checks without touching files', async t => {
  const game = await temporary(t)
  await nativeDestination(game)
  for (const name of ['ZombieBuddy.jar', 'zbNative.dll']) {
    const file = path.join(game, name)
    await fs.writeFile(file + '.new', 'pending')
    await assert.rejects(nativeDestination(game), /\.new/)
    await assert.rejects(checkedNative(game, {}), /\.new/)
    assert.equal(await fs.readFile(file + '.new', 'utf8'), 'pending')
    await fs.unlink(file + '.new')
    await fs.writeFile(file, 'previous')
    await assert.rejects(nativeDestination(game), /已存在/)
    assert.equal(await fs.readFile(file, 'utf8'), 'previous')
    await fs.unlink(file)
  }
})

test('unapproved buffers cannot leave files or a partial receipt on disk', async t => {
  const game = await temporary(t)
  let writes = 0
  const owned = {}
  await assert.rejects(installNative(game, Buffer.from('not an approved JAR'), dummy, owned, async () => { writes++ }))
  assert.deepEqual(await fs.readdir(game), [])
  assert.equal(writes, 0)
  assert.deepEqual(owned, {})
})

test('cleanup preserves a modified file even with a matching receipt identity and skips hard-linked replacements', async t => {
  const game = await temporary(t)
  const jar = path.join(game, 'ZombieBuddy.jar')
  const dll = path.join(game, 'zbNative.dll')
  await fs.writeFile(jar, 'foreign JAR')
  await fs.writeFile(dll, dummy)
  const receipt = { 'ZombieBuddy.jar': (await snapshotFile(jar)).identity, 'zbNative.dll': (await snapshotFile(dll)).identity }
  await fs.link(dll, dll + '.alias')
  await assert.rejects(checkedNative(game, receipt), /变化|未完成/)
  assert.deepEqual((await removeNative(game, receipt)).sort(), Object.keys(receipt).sort())
  assert.equal(await fs.readFile(jar, 'utf8'), 'foreign JAR')
  assert.deepEqual(await fs.readFile(dll), dummy)
  assert.equal((await fs.stat(dll)).nlink, 2)
})

test('a partial disabled native receipt can be removed while leaving an unowned file in place', async t => {
  const { api, target, game, seed, launch } = await fixture(t)
  const id = await seed({ ...metadata, owned: {} })
  const file = path.join(game, 'zbNative.dll')
  await fs.writeFile(file, 'replacement')
  const [row] = (await api.list(target)).entries
  assert.ok(row.issue && !row.enabled)
  assert.ok(!('owned' in row))
  assert.equal(await launch(), null)
  await assert.rejects(api.change(target, id, 'remove', false), /确认/)
  assert.match(await api.change(target, id, 'remove', true), /保留.*zbNative\.dll/)
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement')
  assert.deepEqual((await api.list(target)).entries, [])
})

test('legacy schema 1 ZombieBuddy JAR entries remain non-native and do not own adjacent DLLs', async t => {
  const { api, target, content, seed, dir, game, launch } = await fixture(t)
  const id = await seed({
    source: 'zombiebuddy', name: 'ZombieBuddy.jar', premain: zombiePremain, classMajor: 52,
    sha256: sha(content), bytes: content.length
  })
  await fs.writeFile(path.join(dir, id + '.jar'), content)
  const outside = path.join(game, 'zbNative.dll')
  await fs.writeFile(outside, 'not managed')
  const [row] = (await api.list(target)).entries
  assert.equal(row.issue, null)
  assert.equal(row.native, undefined)
  assert.equal(await launch(), null)
  await api.change(target, id, 'remove', true)
  assert.equal(await fs.readFile(outside, 'utf8'), 'not managed')
  await seed({ ...metadata, source: 'zombiebuddy', owned: {} })
  await assert.rejects(api.list(target), /加载方式不符/)
})

test('large signed-style manifests read only the main section and retain a hard size limit', async () => {
  const { inertJar } = await fixtures
  const records = '\r\nName: sample.class\r\nSHA-256-Digest: example\r\n\r\n'.repeat(26000)
  const archive = await inertJar(zombiePremain, '\r\nName: another.class\r\nPremain-Class: fixture.Other\r\n' + records)
  assert.deepEqual(await readPremain(archive), { premain: zombiePremain, classMajor: 52 })
  await assert.rejects(readPremain(await inertJar(zombiePremain, records.repeat(4))), /体积异常/)
})
