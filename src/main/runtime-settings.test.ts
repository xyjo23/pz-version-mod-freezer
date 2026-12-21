import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { createRuntimePreview, heapGuidance, heapIssue, type RuntimeChange } from '../shared/runtime-settings'
import type { FreezeConfig } from '../shared/types'
import { agentArguments } from './experimental-agents'
import { createRuntimeSettings, runtimeLaunchArguments } from './runtime-settings'

const save = { action: 'save', initialMb: 512, maximumMb: 4096 } as const
const second = { action: 'save', initialMb: 1024, maximumMb: 8192 } as const

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-runtime-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const base = path.join(root, 'app data')
  const target = path.join(root, 'frozen', 'synthetic')
  const game = path.join(target, 'game')
  const file = path.join(game, 'ProjectZomboid64.json')
  const original = JSON.stringify({ vmArgs: ['-Dtest=true', '-Xmx10g', '-Xms256m'] })
  const cache = path.join(target, 'cache with spaces')
  const config: FreezeConfig = {
    ManagerRoot: root, FreezeRoot: target, StorageMode: 'FullCopy', Version: '42.23.0', BuildID: '1',
    GamePath: game, CachePath: cache, ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups')
  }
  await fs.mkdir(path.join(game, 'jre64'), { recursive: true })
  await fs.writeFile(file, original)
  await fs.writeFile(path.join(game, 'jre64', 'release'), 'JAVA_VERSION="25.0.5.1"\n')
  const machine = { totalMb: 16384, availableMb: 8192, env: {} as NodeJS.ProcessEnv }
  const state = { activeSource: 'Frozen' as 'Frozen' | 'Steam', config, isHealthy: true }
  const create = () => createRuntimeSettings({ base, snapshot: async () => state, hardware: () => machine })
  const api = create()
  const inspect = () => api.inspect(target)
  const apply = async (change: RuntimeChange) => api.apply(target, (await inspect()).revision, change)
  const launch = () => runtimeLaunchArguments(base, config, machine)
  const records = async () => {
    const location = path.join(base, 'runtime-settings')
    const [folder] = await fs.readdir(location)
    return { current: path.join(location, folder, 'heap.json'), backup: path.join(location, folder, 'heap.previous.json') }
  }
  return { api, create, inspect, apply, launch, records, state, machine, target, config, file, original, cache, base }
}

test('recommendation respects system reserve and stays valid from small to high-memory machines', () => {
  for (const total of [2048, 3071, 3072, 4096, 7981, 8192, 16104, 16384, 32768, 65536]) {
    const { ceilingMb, recommended } = heapGuidance(total)
    assert.ok(total - ceilingMb >= Math.max(2048, total / 4))
    if (!recommended) assert.ok(ceilingMb < 1024)
    else {
      assert.equal(heapIssue(recommended, ceilingMb), null)
      assert.ok(recommended.maximumMb <= Math.min(10240, total / 2))
    }
  }
})

test('read-only inspection, explicit save, undo, reset, recovery and no-op keep the game JSON intact', async t => {
  const { inspect, api, create, apply, target, base, launch, original, file, cache } = await fixture(t)
  const start = await inspect()
  assert.equal(start.current, null)
  assert.equal(start.backup, null)
  assert.deepEqual(start.defaults, { initialMb: 256, maximumMb: 10240 })
  assert.equal(start.javaVersion, '25.0.5.1')
  assert.deepEqual(start.recommended, { initialMb: 2048, maximumMb: 8192 })
  assert.deepEqual(await launch(), ['-cachedir=' + cache])
  await assert.rejects(fs.stat(base), /ENOENT/)
  await assert.rejects(apply({ action: 'restore' }), /备份/)
  const first = await apply(save)
  assert.equal(first.backup?.heap, null)
  assert.deepEqual(await create().inspect(target), first)
  assert.deepEqual(await apply(save), first)
  await assert.rejects(api.apply(target, start.revision, second), /变化/)
  const next = await apply(second)
  assert.deepEqual(next.backup?.heap, first.current)
  const back = await apply({ action: 'restore' })
  assert.deepEqual(back.current, first.current)
  assert.deepEqual(back.backup?.heap, next.current)
  const reset = await apply({ action: 'reset' })
  assert.equal(reset.current, null)
  assert.deepEqual(reset.backup?.heap, first.current)
  assert.deepEqual(await launch(), ['-cachedir=' + cache])
  assert.deepEqual((await apply({ action: 'restore' })).current, first.current)
  assert.equal(await fs.readFile(file, 'utf8'), original)
  assert.deepEqual(await fs.readdir(path.dirname(target)), ['synthetic'])
})

test('heap overrides occur once on the VM side of -- and coexist with Agent and application options', async t => {
  const { config, launch, cache, apply } = await fixture(t)
  config.LaunchArguments = ['-nosteam', '-debug', '-cachedir=old']
  await apply(save)
  assert.deepEqual(await launch(), ['-Xms512m', '-Xmx4096m', '--', '-debug', '-cachedir=' + cache])
  config.LaunchArguments = ['-Xms64m', '-XX:MaxHeapSize=512m', '-Dkeep=abc', '--', '-debug', '-Xmx4G']
  const args = await launch()
  assert.deepEqual(args, ['-Dkeep=abc', '-Xms512m', '-Xmx4096m', '--', '-debug', '-cachedir=' + cache])
  const options = ['-javaagent:local file.jar']
  assert.deepEqual(agentArguments({ options, names: [], bin: '', digest: '' }, args), [...options, ...args])
  await apply({ action: 'reset' })
  assert.deepEqual(await launch(), [...config.LaunchArguments, '-cachedir=' + cache])
})

test('per-version opt-in distinguishes thin copies, re-created versions and switched/Steam targets', async t => {
  const { target, state, config, inspect, apply, launch, api } = await fixture(t)
  const first = await apply(save)
  config.StorageMode = 'Deduplicated'
  assert.deepEqual((await inspect()).current, first.current)
  config.StorageMode = 'ThinReference'
  config.FreezeRoot = path.join(path.dirname(target), 'thin')
  await assert.rejects(inspect(), /切换/)
  assert.equal((await api.inspect(config.FreezeRoot)).current, null)
  assert.ok(!(await launch()).includes('-Xmx4096m'))
  const thin = await api.inspect(config.FreezeRoot)
  await api.apply(config.FreezeRoot, thin.revision, second)
  assert.ok((await launch()).includes('-Xmx8192m'))
  config.FreezeRoot = target
  config.StorageMode = 'FullCopy'
  assert.ok((await launch()).includes('-Xmx4096m'))
  config.Created = 'new'
  assert.equal((await inspect()).current, null)
  await assert.rejects(api.apply(target, first.revision, second), /变化/)
  state.activeSource = 'Steam'
  await assert.rejects(inspect(), /切换/)
  state.activeSource = 'Frozen'
  state.isHealthy = false
  await assert.rejects(inspect(), /不可用/)
})

test('IPC rejects malformed settings, stale limits and conflicting environment overrides, including on launch', async t => {
  const { machine, apply, launch, base } = await fixture(t)
  for (const bad of [null, { action: 'custom' }, { ...save, initialMb: -1 }, { ...save, maximumMb: 1023 },
    { ...save, maximumMb: 12289 }, { ...save, initialMb: 8192 }, { ...save, maximumMb: NaN },
    { ...save, initialMb: 512.5 }, { ...save, maximumMb: '4096m -Dtest=1' }]) {
    await assert.rejects(apply(bad as RuntimeChange))
  }
  await assert.rejects(fs.stat(base), /ENOENT/)
  await apply(second)
  machine.totalMb = 8192
  await assert.rejects(launch(), /最大堆内存/)
  machine.totalMb = 16384
  machine.env._JAVA_OPTIONS = '-Dtest=foo "-Xmx128m"'
  await assert.rejects(launch(), /_JAVA_OPTIONS/)
  await assert.rejects(apply(save), /_JAVA_OPTIONS/)
  await apply({ action: 'reset' })
  assert.ok(!(await launch()).includes('-Xmx8192m'))
  await assert.rejects(apply({ action: 'restore' }), /_JAVA_OPTIONS/)
})

test('corrupt preferences block custom launch and recover from the separate previous file without trusting links', async t => {
  const { records, apply, inspect, launch, file, original } = await fixture(t)
  const first = await apply(save)
  await apply(second)
  const { current, backup } = await records()
  await fs.writeFile(current, '{')
  assert.match((await inspect()).issue!, /损坏/)
  await assert.rejects(launch(), /损坏/)
  assert.deepEqual((await apply({ action: 'restore' })).current, first.current)
  assert.ok((await launch()).includes('-Xmx4096m'))
  await fs.writeFile(backup, '{}')
  assert.match((await inspect()).backupIssue!, /损坏/)
  await assert.rejects(apply({ action: 'restore' }), /备份/)
  await fs.unlink(current)
  await fs.link(file, current)
  await assert.rejects(inspect(), /链接/)
  await assert.rejects(launch(), /链接/)
  assert.equal(await fs.readFile(file, 'utf8'), original)
})

test('browser-only preview isolates versions and reproduces backup and stale selection behavior', async () => {
  const api = createRuntimePreview()
  const original = await api.inspect('a')
  await api.apply('a', original.revision, save)
  assert.equal((await api.inspect('b')).current, null)
  await assert.rejects(api.apply('a', original.revision, second), /变化/)
  const current = await api.inspect('a')
  assert.equal((await api.apply('a', current.revision, { action: 'restore' })).current, null)
})
