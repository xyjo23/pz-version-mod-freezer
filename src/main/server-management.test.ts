import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { IncrementalTarget } from '../shared/incremental'
import { assertServerSettled, createServerManager } from './server-management'
import { assertSharedServerSettings, editSettings, newServerDraft, readSettings, serverLoadout, shareableServerSettings } from './server-config'

const original = '\uFEFF# keep\r\nRCONPassword=secretOne\r\nPassword=secretTwo\r\nCustom=private\r\nPVP = false  \r\nMods=\\one;\\two\r\nWorkshopItems=212;100\r\nMap=River;Muldraugh, KY\r\nUPnP=true\r\n'
const lua = 'SandboxVars = {\n Version = 6,\n Unknown = {ApiKey="private", Enabled=true}, -- keep\n DayLength = 3, ZombieConfig={PopulationMultiplier=2.5 -- tail\n} };\n'

const fixture = async (t: TestContext, populated = true) => {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-server-'))
  t.after(() => fs.rm(managerRoot, { recursive: true, force: true }))
  const root = path.join(managerRoot, 'frozen', 'play')
  const target: IncrementalTarget = { managerRoot, config: {
    ManagerRoot: managerRoot, FreezeRoot: root, GamePath: path.join(root, 'game'),
    CachePath: path.join(root, 'cache'), ManifestPath: path.join(root, 'manifests'),
    ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups'),
    Version: '42.21.0', StorageMode: 'Deduplicated', BuildID: '12345'
  } }
  const directory = path.join(root, 'cache', 'Server')
  const name = '测试 房间'
  const ini = path.join(directory, name + '.ini')
  const sandbox = path.join(directory, name + '_SandboxVars.lua')
  await fs.mkdir(target.config.GamePath, { recursive: true })
  await fs.mkdir(target.config.CachePath)
  if (populated) {
    await fs.mkdir(directory)
    await fs.writeFile(ini, original)
    await fs.writeFile(sandbox, lua)
  }
  const options = {
    target: async () => target, check: async () => {},
    inspect: async () => ({ UDP: [16261], profiles: [{ name: 'Public', enabled: 'True', inbound: 'Block' }] })
  }
  return { name, directory, ini, sandbox, target, root, options, api: createServerManager(options) }
}

test('只读取安全字段，保留密码、陌生字段、顺序、注释和 BOM，重启后可精确撤销', async t => {
  const { name, api, root, ini, sandbox, options } = await fixture(t)
  assert.deepEqual(await api.list(root), { names: [name], last: null })
  const draft = await api.read(root, name)
  assert.deepEqual(serverLoadout(draft), { modIds: ['one', 'two'], workshopIds: ['212', '100'], maps: ['River', 'Muldraugh, KY'] })
  draft.ini.PVP = 'true'
  draft.ini.Mods = '\\two;\\one'
  draft.sandbox.DayLength = '4'
  draft.sandbox['ZombieConfig.PopulationMultiplier'] = '0.8'
  draft.sandbox['ZombieConfig.RespawnHours'] = '15'
  draft.sandbox['Map.AllowMiniMap'] = 'true'
  const preview = await api.preview(root, draft)
  assert.equal(preview.changes.length, 6)
  assert.ok(preview.warnings.some(w => w.includes('UPnP')))
  assert.doesNotMatch(JSON.stringify([draft, preview]), /private|secret|Password|ApiKey/)
  draft.ini.PVP = 'false'
  const applied = await api.apply(root, preview.token)
  assert.equal(await fs.readFile(ini, 'utf8'), original.replace(' = false', ' = true').replace('\\one;\\two', '\\two;\\one'))
  const actual = await fs.readFile(sandbox, 'utf8')
  assert.match(actual, /0\.8, -- tail/)
  assert.match(actual, /ApiKey="private"/)
  assert.deepEqual((await api.read(root, name)).sandbox, draft.sandbox)
  assert.ok(!applied.backupPath.startsWith(root))
  assert.equal(await fs.readFile(path.join(applied.backupPath, 'before.ini'), 'utf8'), original)
  assert.doesNotMatch(await fs.readFile(path.join(applied.backupPath, 'edit.json'), 'utf8'), /secret|private/)
  await assert.rejects(api.apply(root, preview.token), /失效/)
  const restart = createServerManager(options)
  assert.equal((await restart.list(root)).last?.id, applied.id)
  await restart.undo(root, applied.id)
  assert.equal(await fs.readFile(ini, 'utf8'), original)
  assert.equal(await fs.readFile(sandbox, 'utf8'), lua)
  await assert.rejects(restart.undo(root, applied.id), /没有匹配/)
})

test('空目录只在应用时创建文件，默认不公开或映射端口，可撤销创建', async t => {
  const { name, root, api, directory, ini, sandbox, target } = await fixture(t, false)
  target.config.StorageMode = 'FullCopy'
  const draft = newServerDraft(name)
  draft.sandbox.StarterKit = 'true'
  const preview = await api.preview(root, draft)
  await assert.rejects(fs.stat(directory), /ENOENT/)
  const result = await api.apply(root, preview.token)
  const current = await fs.readFile(ini, 'utf8')
  for (const key of ['UPnP', 'Public', 'Open']) assert.ok(current.includes(key + '=false'))
  assert.match(await fs.readFile(sandbox, 'utf8'), /Version = 6/)
  await assert.rejects(api.preview(root, draft), /同名/)
  await api.undo(root, result.id)
  assert.deepEqual(await fs.readdir(directory), [])
  assert.match(editSettings(draft, '', '', '41.78.16').sandbox, /VERSION = 5/)
})

test('中断标记阻止启动，重启后只回滚部分写入的配置对', async t => {
  const { target, name, api, root, options, ini, sandbox } = await fixture(t)
  await assertServerSettled(target.config)
  const draft = await api.read(root, name)
  draft.ini.PVP = 'true'
  draft.sandbox.DayLength = '6'
  const result = await api.apply(root, (await api.preview(root, draft)).token)
  await assertServerSettled(target.config)
  // Simulate termination after replacing the INI and before replacing Lua.
  const receipt = path.join(path.dirname(result.backupPath), 'latest.json')
  await fs.copyFile(path.join(result.backupPath, 'edit.json'), receipt)
  await fs.writeFile(sandbox, lua)
  await assert.rejects(assertServerSettled(target.config), /中断/)
  await assertServerSettled({ ...target.config, StorageMode: 'ThinReference' })
  const restart = createServerManager(options)
  assert.ok((await restart.list(root)).last?.pending)
  await assert.rejects(restart.preview(root, newServerDraft('another')), /未完成/)
  await restart.undo(root, result.id)
  assert.equal(await fs.readFile(ini, 'utf8'), original)
  assert.equal(await fs.readFile(sandbox, 'utf8'), lua)
  await assertServerSettled(target.config)
})

test('本机备份或收据被改动时拒绝撤销', async t => {
  const { target, name, api, root, ini } = await fixture(t)
  const draft = await api.read(root, name)
  draft.ini.PVP = 'true'
  const result = await api.apply(root, (await api.preview(root, draft)).token)
  await fs.appendFile(path.join(result.backupPath, 'before.ini'), '\r\nPassword=changed')
  await assert.rejects(api.undo(root, result.id), /备份/)
  const receipt = path.join(path.dirname(result.backupPath), 'latest.json')
  await fs.writeFile(receipt, '{ "id": "../escape" }')
  await assert.rejects(api.undo(root, result.id), /记录/)
  await assert.rejects(assertServerSettled(target.config), /记录/)
  assert.equal(await fs.readFile(ini, 'utf8'), original.replace(' = false', ' = true'))
})

test('拒绝目标身份漂移、预览后的密码变化、游戏运行中写入以及撤销时覆盖新内容', async t => {
  const { name, root, api, ini, sandbox, options, target } = await fixture(t)
  const draft = await api.read(root, name)
  draft.ini.PVP = 'true'
  const plan = () => api.preview(root, draft)
  const p1 = await plan()
  target.config.BuildID = '9999'
  await assert.rejects(api.apply(root, p1.token), /身份/)
  target.config.BuildID = '12345'
  const p2 = await plan()
  await fs.appendFile(ini, 'Password=changed\n')
  await assert.rejects(api.apply(root, p2.token), /变化/)
  await fs.writeFile(ini, original)
  let calls = 0
  const guarded = createServerManager({ ...options, check: async () => { if (++calls === 2) throw new Error('运行中') } })
  await assert.rejects(guarded.apply(root, (await guarded.preview(root, draft)).token), /运行中/)
  assert.equal(await fs.readFile(ini, 'utf8'), original)
  const { id } = await api.apply(root, (await plan()).token)
  await fs.appendFile(sandbox, '-- external')
  await assert.rejects(api.undo(root, id), /变化/)
  assert.match(await fs.readFile(ini, 'utf8'), /PVP = true/)
})

test('不能触及 Steam、薄版本、孤立沙盒、越界路径和硬链接', async t => {
  const { api, root, target, ini, directory } = await fixture(t)
  await assert.rejects(api.list('Steam'))
  await assert.rejects(api.list(root + '-other'))
  target.config.StorageMode = 'ThinReference'
  await assert.rejects(api.list(root))
  target.config.StorageMode = 'FullCopy'
  for (const name of ['../escape', 'CON', 'x:stream', '.ini', 'bad/', 'x.']) await assert.rejects(api.preview(root, newServerDraft(name)))
  await fs.writeFile(path.join(directory, 'solo_SandboxVars.lua'), lua)
  await assert.rejects(api.preview(root, newServerDraft('solo')), /独立沙盒/)
  await fs.link(ini, path.join(directory, 'other.ini'))
  await assert.rejects(api.read(root, 'other'), /链接/)
})

test('拒绝 Lua 动态语句、重复字段、注入、无效条目及机密写入', () => {
  for (const raw of ['doFile("path")', 'SandboxVars = { X = call() }', 'SandboxVars = { A=1, A=2 }',
    'SandboxVars = { DayLength=3+1 }', 'SandboxVars = {} -- tail\nreturn call()', 'SandboxVars = {} -- tail\rcall()',
    'SandboxVars = { X = [[secret]] }']) {
    assert.throws(() => readSettings('', raw))
  }
  assert.throws(() => readSettings('PVP=true\npvp=false', ''))
  for (const [key, value] of [['Password', 'a'], ['RCONPassword', 'b'], ['PVP', 'x'], ['Mods', 'A;\\A'],
    ['WorkshopItems', 'xyz'], ['PublicName', 'ok\r\nPassword=x'], ['UDPPort', '16261'], ['DefaultPort', '70000'], ['Map', '../folder']]) {
    const draft = newServerDraft('ok')
    draft.ini[key] = value
    assert.throws(() => editSettings(draft, '', '', '42.21.0'), key)
  }
})

test('共享只含允许的非机密选项，保留地图逗号，空的本地清单有确定的默认值', () => {
  const draft = readSettings(original + 'PublicName=private\nRCONPort=27015\n', lua)
  assert.deepEqual(shareableServerSettings(draft), {
    ini: { Mods: '\\one;\\two', WorkshopItems: '212;100', Map: 'River;Muldraugh, KY', PVP: 'false' },
    sandbox: { DayLength: '3', 'ZombieConfig.PopulationMultiplier': '2.5' }
  })
  assert.deepEqual(shareableServerSettings({ ini: {}, sandbox: {} }).ini, { Mods: '', WorkshopItems: '', Map: 'Muldraugh, KY' })
  for (const key of ['UPnP', 'Host', 'Password', 'Public', 'Open', 'RCONPort', 'DoLuaChecksum', 'PublicName', 'PublicDescription', 'Account']) {
    assert.throws(() => assertSharedServerSettings({ ini: { [key]: 'true' }, sandbox: {} }))
  }
  assert.throws(() => assertSharedServerSettings({ ini: {}, sandbox: { DayLength: 'os.exit()' } }))
})

test('本机预检区分占用、未观察到监听、未知和防火墙策略，不写配置', async t => {
  const { root, api, options, directory } = await fixture(t, false)
  const draft = newServerDraft('test')
  draft.ini.RCONPort = '27015'
  const report = await api.preflight(root, draft)
  assert.deepEqual(report.ports.map(p => p.state), ['busy', 'free', 'unknown'])
  assert.ok(report.firewall.some(line => /公用.*已启用.*阻止/.test(line)))
  const unavailable = createServerManager({ ...options, inspect: async () => { throw new Error('no permission') } })
  const noAccess = await unavailable.preflight(root, draft)
  assert.ok(noAccess.ports.every(p => p.state === 'unknown'))
  assert.ok(noAccess.firewall.every(p => p.includes('状态未知')))
  await assert.rejects(fs.stat(directory), /ENOENT/)
})
