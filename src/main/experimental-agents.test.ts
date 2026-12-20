import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import type { FreezeConfig } from '../shared/types'
import { agentArguments, agentEnvironment, agentLaunch, createExperimentalAgents } from './experimental-agents'
import { zombiePremain } from './experimental-agent-inspect'

const fixtures = import(new URL('../../scripts/agent-packaged-fixture.mjs', import.meta.url).href) as Promise<{
  inertJar(entry?: string, extra?: string): Promise<Buffer>
}>
async function write(file: string, content: Buffer | string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
}

async function fixture(t: TestContext) {
  const { inertJar } = await fixtures
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-agent-fixture-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const target = path.join(root, 'frozen', 'synthetic')
  const base = path.join(root, 'launcher data')
  const config: FreezeConfig = {
    ManagerRoot: root, FreezeRoot: target, Version: '42.21.0', BuildID: '1', StorageMode: 'FullCopy',
    GamePath: path.join(target, 'game'), CachePath: path.join(target, 'cache'),
    ManifestPath: path.join(target, 'manifests'), BackupPath: path.join(target, 'backups'), ReportPath: path.join(target, 'reports')
  }
  const bin = path.join(config.GamePath, 'jre64', 'bin')
  const jar = path.join(root, 'local file.jar')
  const mods = path.join(config.CachePath, 'mods')
  const input = { file: jar as string | null, running: false }
  await write(path.join(bin, '..', 'release'), 'JAVA_VERSION="25.0.1"\n')
  for (const file of ['instrument', 'java', 'jli']) await write(path.join(bin, file + '.dll'), 'fixture')
  await fs.mkdir(mods, { recursive: true })
  await write(jar, await inertJar())
  const create = () => createExperimentalAgents({
    base, target: async () => ({ managerRoot: root, config }),
    pickJar: async () => input.file,
    check: async () => { if (input.running) throw new Error('busy') }
  })
  const api = create()
  const launch = () => agentLaunch(base, config)
  const install = async (source: 'jar' | 'zombiebuddy' = 'jar') => {
    const preview = await api.preview(target, source)
    assert.ok(preview)
    await api.install(target, preview.token, true)
    const entry = (await api.list(target)).entries[0]
    assert.ok(entry)
    const location = path.join(base, 'experimental-agents')
    const [folder] = await fs.readdir(location)
    const dir = path.join(location, folder)
    return { id: entry.id, copy: path.join(dir, entry.id + '.jar'), registry: path.join(dir, 'agents.json') }
  }
  return { api, target, base, config, bin, jar, mods, create, launch, install, input, inertJar }
}

test('isolated Agent requires two opt-ins, survives restart, and never modifies parent environment or source', async t => {
  const { api, target, config, bin, jar, create, launch, install } = await fixture(t)
  assert.equal(await launch(), null)
  const original = await fs.readFile(jar)
  const preview = await api.preview(target, 'jar')
  assert.ok(preview)
  await assert.rejects(api.install(target, preview.token, false), /信任/)
  await assert.rejects(api.install(target, preview.token, true), /预览/)
  const { id, copy } = await install()
  assert.equal(await launch(), null)
  assert.deepEqual(await fs.readFile(copy), original)
  assert.equal((await fs.stat(copy)).nlink, 1)
  await assert.rejects(api.change(target, id, 'enable', false), /确认/)
  await api.change(target, id, 'enable', true)
  const first = await launch()
  assert.ok(first)
  const { JAVA_TOOL_OPTIONS, PATH } = process.env
  const env = agentEnvironment(first)
  assert.deepEqual(first.names, [path.basename(jar)])
  assert.equal(env.JAVA_TOOL_OPTIONS, undefined)
  assert.deepEqual(agentArguments(first, ['-cachedir=a b']), ['-javaagent:' + copy, '--', '-cachedir=a b'])
  const native = { ...first, options: ['-agentpath:C:\\QA path\\zbNative.dll', ...first.options] }
  assert.deepEqual(agentArguments(native, ['-Dtest=1', '--', '-cachedir=a b']),
    ['-agentpath:C:\\QA path\\zbNative.dll', '-javaagent:' + copy, '-Dtest=1', '--', '-cachedir=a b'])
  assert.equal(agentEnvironment(native).JAVA_TOOL_OPTIONS, undefined)
  assert.ok(env[Object.keys(env).find(k => k.toLowerCase() === 'path')!]?.startsWith(bin))
  assert.equal(process.env.JAVA_TOOL_OPTIONS, JAVA_TOOL_OPTIONS)
  assert.equal(process.env.PATH, PATH)
  const after = create()
  assert.equal((await after.list(target)).entries[0].enabled, true)
  await assert.rejects(after.change(target, id, 'remove', true), /停用/)
  config.StorageMode = 'Deduplicated'
  assert.deepEqual(await launch(), first)
  await after.change(target, id, 'disable', false)
  await assert.rejects(after.change(target, id, 'remove', false), /确认/)
  await after.change(target, id, 'remove', true)
  assert.deepEqual((await api.list(target)).entries, [])
  await assert.rejects(fs.stat(copy), /ENOENT/)
  assert.deepEqual(await fs.readFile(jar), original)
  assert.equal(await launch(), null)
})

test('ZombieBuddy resolves an eligible frozen MOD, blocks ambiguity, and refuses changed MOD content', async t => {
  const { api, target, config, launch, mods, inertJar, install } = await fixture(t)
  config.StorageMode = 'Deduplicated'
  await assert.rejects(api.preview(target, 'zombiebuddy'), /唯一/)
  const mod = path.join(mods, 'WS3619862853__ZombieBuddy')
  const source = path.join(mod, 'libs', 'ZombieBuddy.jar')
  const meta = path.join(mod, '42', 'mod.info')
  await write(meta, 'id=ZombieBuddy\nversionMin=43')
  await write(source, await inertJar(zombiePremain))
  await assert.rejects(api.preview(target, 'zombiebuddy'), /不包含/)
  await write(meta, 'id=ZombieBuddy\nversionMin=42')
  await write(path.join(mod, '42', 'libs', 'ZombieBuddy.jar'), await inertJar(zombiePremain))
  await assert.rejects(api.preview(target, 'zombiebuddy'), /唯一/)
  await fs.unlink(path.join(mod, '42', 'libs', 'ZombieBuddy.jar'))
  const { id } = await install('zombiebuddy')
  await api.change(target, id, 'enable', true)
  assert.deepEqual((await launch())?.names, ['ZombieBuddy.jar'])
  await write(source, 'changed')
  await assert.rejects(launch(), /来源/)
  assert.ok((await api.list(target)).entries[0].issue)
  await api.change(target, id, 'disable', false)
  assert.equal(await launch(), null)
  await api.change(target, id, 'remove', true)
  assert.equal(await fs.readFile(source, 'utf8'), 'changed')
})

test('inspection rejects invalid archives, external class paths, newer JVM requirements, hardlinks and unsupported targets', async t => {
  const { api, target, config, jar, bin, input, inertJar } = await fixture(t)
  input.file = null
  assert.equal(await api.preview(target, 'jar'), null)
  input.file = jar
  await write(jar, 'not a jar')
  await assert.rejects(api.preview(target, 'jar'))
  await write(jar, await inertJar(undefined, 'Class-Path: other.jar\r\n'))
  await assert.rejects(api.preview(target, 'jar'), /类路径/)
  await write(jar, await inertJar(undefined, 'PreMain-class: other.Agent\r\n'))
  await assert.rejects(api.preview(target, 'jar'), /歧义/)
  await write(jar, await inertJar(zombiePremain))
  await assert.rejects(api.preview(target, 'jar'), /自动查找/)
  await write(jar, await inertJar())
  await fs.link(jar, jar + '.alias')
  await assert.rejects(api.preview(target, 'jar'), /独立普通文件/)
  await fs.unlink(jar + '.alias')
  await write(path.join(bin, '..', 'release'), 'JAVA_VERSION="1.7.0"\n')
  await assert.rejects(api.preview(target, 'jar'), /Java 8/)
  await assert.rejects(api.list('Steam'), /切换|选择/)
  config.StorageMode = 'ThinReference'
  await assert.rejects(api.list(target), /完整/)
  config.StorageMode = 'FullCopy'
  config.ShareInstallStatus = 'Quarantined'
  await assert.rejects(api.list(target), /完整/)
})

test('source drift, target switching, duplicate premain and running game invalidate operations', async t => {
  const { api, target, config, input, jar, inertJar, install, launch } = await fixture(t)
  const request = async () => (await api.preview(target, 'jar'))!.token
  const first = await request()
  await write(jar, await inertJar('fixture.NewAgent'))
  await assert.rejects(api.install(target, first, true), /来源/)
  const second = await request()
  config.BuildID = '2'
  await assert.rejects(api.install(target, second, true), /变化/)
  const third = await request()
  input.running = true
  await assert.rejects(api.install(target, third, true), /busy/)
  input.running = false
  const { id } = await install()
  await assert.rejects(api.preview(target, 'jar'), /已登记/)
  input.running = true
  await assert.rejects(api.change(target, id, 'enable', true), /busy/)
  assert.equal(await launch(), null)
  input.running = false
  await api.change(target, id, 'enable', true)
  config.BuildID = '3'
  assert.equal(await launch(), null)
  assert.deepEqual((await api.list(target)).entries, [])
})

test('launch rechecks agent content, existing JVM options, runtime dependencies and local receipts', async t => {
  const { api, target, config, bin, install, launch } = await fixture(t)
  const { id, copy, registry } = await install()
  config.LaunchArguments = ['-agentlib:other']
  await assert.rejects(api.change(target, id, 'enable', true), /外部/)
  config.LaunchArguments = []
  await api.change(target, id, 'enable', true)
  const previous = process.env.JDK_JAVA_OPTIONS
  try {
    process.env.JDK_JAVA_OPTIONS = '-Dexample=fixture'
    await assert.rejects(launch(), /Java 环境/)
  } finally {
    if (previous === undefined) delete process.env.JDK_JAVA_OPTIONS
    else process.env.JDK_JAVA_OPTIONS = previous
  }
  await fs.unlink(path.join(bin, 'java.dll'))
  await assert.rejects(launch(), /缺少/)
  await write(path.join(bin, 'java.dll'), 'restored')
  await write(copy, 'foreign replacement')
  await assert.rejects(launch(), /变化/)
  await api.change(target, id, 'disable', false)
  await api.change(target, id, 'remove', true)
  assert.equal(await fs.readFile(copy, 'utf8'), 'foreign replacement')
  await write(registry, '{}')
  await assert.rejects(launch(), /登记损坏/)
})
