import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { ZipFile } from 'yazl'
import type { IncrementalTarget } from '../shared/incremental'
import type { DownloadTask } from '../shared/mod-download'
import type { ModRepairOptions, ModRepairScan } from '../shared/mod-repair'
import type { FreezeVersionSummary } from '../shared/types'
import { assertPackagesSettled, extendBaseline, fingerprintTree, sha } from './incremental-files'
import { createModRepair } from './mod-repair'
import type { RepairServices } from './mod-repair-sources'

async function write(file: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

const csv = Buffer.from('\uFEFF"RelativePath","Length","SHA256"\r\n')
const manifest = (root: string) => path.join(root, 'manifests', 'mods.sha256.csv')
const folder = (root: string, name: string) => path.join(root, 'cache', 'mods', name)
const info = (root: string, name: string) => path.join(folder(root, name), '42', 'mod.info')
const file = (root: string, name: string) => path.join(folder(root, name), '42', 'media', 'example.lua')
const read = (file: string) => fs.readFile(file, 'utf8')
const issue = (scan: ModRepairScan, id: string) => scan.issues.find(row => row.modId === id)!
const request = (scan: ModRepairScan, ids: string[], options: ModRepairOptions = {}) => ({
  options, selected: ids.map(id => issue(scan, id).id), choices: {} as Record<string, string>, revision: scan.revision
})
async function baseline(root: string) {
  const names = (await fs.readdir(folder(root, ''), { withFileTypes: true })).filter(row => row.isDirectory())
  const original = extendBaseline(csv, await Promise.all(names.map(async ({ name }) =>
    ({ name, tree: await fingerprintTree(folder(root, name)) }))))
  await write(manifest(root), original)
  return original
}

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-repair-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('vault-repair-'))
    await fs.rm(base, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = path.join(base, 'frozen', 'home')
  const donor = path.join(base, 'frozen', 'donor')
  const world = path.join(home, 'cache', 'Saves', 'Sandbox', 'Demo')
  const save = path.join(world, 'mods.txt')
  const defaults = folder(home, 'default.txt')
  const input: IncrementalTarget = { managerRoot: base, config: {
    ManagerRoot: base, FreezeRoot: home, GamePath: path.join(home, 'game'), CachePath: path.join(home, 'cache'),
    ReportPath: path.join(home, 'reports'), BackupPath: path.join(home, 'backups'), ManifestPath: path.join(home, 'manifests'),
    StorageMode: 'FullCopy', Version: '42.23.0', BuildID: '999'
  } }
  await fs.mkdir(input.config.GamePath, { recursive: true })
  await write(defaults, 'mods\n{\n mod = \\Addon,\n mod = Damaged,\n}\n')
  await write(save, 'mod=OnlyHere,\n')
  for (const root of [home, donor]) {
    await write(info(root, 'Damaged'), 'id=Damaged')
    await write(file(root, 'Damaged'), '-- original')
  }
  await write(info(donor, 'Addon'), 'id=Addon\nrequire=BaseLib')
  await write(info(donor, 'BaseLib'), 'id=BaseLib')
  await write(info(donor, 'OnlyHere'), 'id=OnlyHere')
  await baseline(donor)
  const original = await baseline(home)
  await write(file(home, 'Damaged'), '-- corrupt')
  const version: FreezeVersionSummary = { id: 'donor', name: 'donor', version: '42.23.0', buildId: '999', isActive: false,
    freezeRoot: donor, origin: 'Managed', isHealthy: true, cachePath: path.join(donor, 'cache') }
  const services: RepairServices = {
    base, versions: async () => [version], target: async expected => { assert.equal(expected, home); return input },
    check: async () => {}, checkThin: async () => {}, after: async () => undefined
  }
  const api = createModRepair(services)
  const preview = async (ids: string[], options: ModRepairOptions = {}) =>
    api.preview(home, request(await api.scan(home, options), ids, options))
  const apply = async () => {
    const plan = await preview(['Addon', 'Damaged'])
    assert.ok(plan.token)
    return api.apply(home, plan.token, true)
  }
  return { base, home, donor, world, save, defaults, services, api, preview, apply, version, original }
}

test('选择世界或默认清单、定向按 ID 查询，多级前置自动补缺，保持存档和配置字节不变', async t => {
  const { home, donor, defaults, world, save, api, preview } = await fixture(t)
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nrequire=Deep')
  await write(info(donor, 'Deep'), 'id=Deep')
  await baseline(donor)
  const scan = await api.scan(home, { contextPath: world })
  assert.deepEqual(scan.contexts.map(row => row.path), [world])
  assert.equal(issue(scan, 'OnlyHere').kind, 'missing')
  assert.equal(issue(scan, 'Addon'), undefined)
  assert.equal(issue(scan, 'Damaged').kind, 'damaged')
  await assert.rejects(api.scan(home, { contextPath: donor }), /世界清单/)
  const settings = { modId: 'Addon' }
  const targeted = await api.scan(home, settings)
  assert.equal(issue(targeted, 'Damaged'), undefined)
  assert.deepEqual(issue(targeted, 'Deep').requiredBy, ['BaseLib'])
  const plan = await preview(['Addon'], settings)
  assert.deepEqual(plan.items.map(item => [item.modId, item.dependency]), [['Addon', false], ['BaseLib', true], ['Deep', true]])
  assert.ok(plan.token)
  const prior = await read(defaults)
  await assert.rejects(api.apply(home, plan.token, false), /确认/)
  await api.apply(home, plan.token, true)
  await assert.rejects(api.apply(home, plan.token, true), /失效/)
  assert.equal(await read(info(home, 'Deep')), 'id=Deep')
  assert.equal(await read(save), 'mod=OnlyHere,\n')
  assert.equal(await read(defaults), prior)
  assert.equal(await read(file(home, 'Damaged')), '-- corrupt')
  assert.deepEqual((await api.scan(home, settings)).issues, [])
})

async function alternatives(base: string, services: RepairServices, metadata: Record<string, string>) {
  const root = path.join(base, 'world-snapshots', 'alt', 'payload')
  for (const [id, extra] of Object.entries(metadata)) await write(info(root, id), 'id=' + id + '\n' + extra)
  await baseline(root)
  services.snapshots = async () => [{ root, label: '备用环境' }]
  return root
}

test('推荐方案递归绕开缺失分支，显示实际前置链，用户确认后仍走既有事务与撤销', async t => {
  const { base, services, donor, api, home, defaults, save, original } = await fixture(t)
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nrequire=Deep')
  await write(info(donor, 'Deep'), 'id=Deep')
  await baseline(donor)
  await alternatives(base, services, { BaseLib: 'require=Unavailable' })
  const options = { modId: 'Addon' }
  const scan = await api.scan(home, options)
  const lib = issue(scan, 'BaseLib')
  assert.deepEqual(issue(scan, 'Deep').path, ['Addon', 'BaseLib', 'Deep'])
  assert.equal(lib.recommended, null)
  assert.equal(new Set(lib.choices.map(row => row.digest)).size, 2)
  assert.ok(lib.choices.every(choice => choice.bytes && choice.files))
  const requestData = request(scan, ['Addon'], options)
  assert.equal((await api.preview(home, requestData)).token, null)
  const advice = scan.advice!
  assert.deepEqual(advice.selected, [issue(scan, 'Addon').id])
  assert.equal(advice.choices[lib.id], lib.choices.find(row => row.label.startsWith('冻结版'))!.id)
  assert.deepEqual(advice.items.map(item => item.chain), [['Addon'], ['Addon', 'BaseLib'], ['Addon', 'BaseLib', 'Deep']])
  requestData.choices[lib.id] = lib.choices.find(row => row.label.includes('备用环境'))!.id
  const unavailable = await api.preview(home, requestData)
  assert.equal(unavailable.token, null)
  assert.match(unavailable.blockers.join(), /Addon → BaseLib → Unavailable/)
  const prior = await read(defaults)
  const plan = await api.preview(home, { ...requestData, selected: advice.selected, choices: advice.choices })
  assert.ok(plan.token)
  assert.deepEqual(plan.items, advice.items)
  await assert.rejects(read(info(home, 'Addon')), /ENOENT/)
  const result = await api.apply(home, plan.token, true)
  assert.equal(await read(info(home, 'Deep')), 'id=Deep')
  await assert.rejects(read(info(home, 'Unavailable')), /ENOENT/)
  await api.undo(home, result.receipt.id)
  assert.equal(await read(defaults), prior)
  assert.equal(await read(save), 'mod=OnlyHere,\n')
  assert.deepEqual(await fs.readFile(manifest(home)), original)
})

test('从已安装上游追踪缺失前置，定向修复也排除与该上游冲突的候选', async t => {
  const { api, home, donor, base, services } = await fixture(t)
  await write(info(home, 'Parent'), 'id=Parent\nrequire=Bridge')
  await write(info(home, 'Bridge'), 'id=Bridge\nrequire=BaseLib')
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nincompatible=Parent')
  await baseline(donor)
  const options = { modId: 'Parent' }
  const blocked = await api.scan(home, options)
  assert.deepEqual(blocked.advice!.selected, [])
  assert.match(blocked.advice!.skipped.join(), /不兼容/)
  await alternatives(base, services, { BaseLib: 'name=compatible' })
  const scan = await api.scan(home, options)
  assert.deepEqual(scan.advice!.items.map(item => item.chain), [['Parent', 'Bridge', 'BaseLib']])
  assert.match(scan.advice!.items[0].source, /备用环境/)
})

test('同优先级但内容不同的候选保留手动选择，独立项目仍可推荐', async t => {
  const { api, home, base, services } = await fixture(t)
  await alternatives(base, services, { Addon: 'require=BaseLib\nname=other' })
  const scan = await api.scan(home, {})
  assert.deepEqual(scan.advice!.selected, [issue(scan, 'Damaged').id])
  assert.match(scan.advice!.skipped.join(), /Addon.*手动选择/)
  const pick = request(scan, ['Addon'])
  const addon = issue(scan, 'Addon')
  pick.choices[addon.id] = addon.choices.find(row => row.label.includes('备用环境'))!.id
  const manual = await api.preview(home, pick)
  assert.ok(manual.token)
  assert.deepEqual(manual.items.map(row => row.modId), ['Addon', 'BaseLib'])
})

test('推荐避开循环和不必要的附加分支，改源后不沿用旧建议', async t => {
  const { donor, base, services, api, home } = await fixture(t)
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nrequire=Addon')
  await baseline(donor)
  const options = { modId: 'Addon' }
  const broken = await api.scan(home, options)
  assert.match(broken.advice!.skipped.join(), /循环.*Addon → BaseLib → Addon/)
  const root = await alternatives(base, services, { Addon: 'name=standalone' })
  const scan = await api.scan(home, options)
  const advice = scan.advice!
  assert.deepEqual(advice.items.map(row => row.modId), ['Addon'])
  await write(info(root, 'Addon'), 'id=Addon\nname=changed')
  await baseline(root)
  await assert.rejects(api.preview(home, { ...request(scan, ['Addon'], options), choices: advice.choices }), /过期/)
})

test('同版来源优先减少额外目录，避免把另一候选的本机前置分支加入推荐', async t => {
  const { base, services, api, home } = await fixture(t)
  await write(info(home, 'BaseLib'), 'id=BaseLib\nrequire=OnlyHere')
  await alternatives(base, services, { Addon: 'name=standalone' })
  const result = await api.scan(home, { modId: 'Addon' })
  assert.deepEqual(issue(result, 'OnlyHere').path, ['Addon', 'BaseLib', 'OnlyHere'])
  assert.deepEqual(result.advice!.items.map(item => item.modId), ['Addon'])
  assert.match(result.advice!.items[0].source, /备用环境/)
  assert.equal(result.advice!.limited, false)
})

test('候选组合过多时保留手动选择，未比较的分支不会被自动推荐', async t => {
  const { home, donor, base, services, api } = await fixture(t)
  const names = Array.from({ length: 7 }, (_, i) => 'Shared' + i)
  const variants: Record<string, string> = {}
  await write(info(donor, 'Addon'), 'id=Addon\nrequire=' + names.join(','))
  for (const id of names) {
    await write(info(donor, id), 'id=' + id)
    variants[id] = 'name=alternate ' + id
  }
  await baseline(donor)
  await alternatives(base, services, variants)
  const options = { modId: 'Addon' }
  const scan = await api.scan(home, options)
  assert.equal(scan.advice!.limited, true)
  assert.deepEqual(scan.advice!.selected, [])
  assert.deepEqual(scan.advice!.choices, {})
  const explicit = request(scan, ['Addon'], options)
  for (const name of names) {
    const item = issue(scan, name)
    explicit.choices[item.id] = item.choices[0].id
  }
  assert.ok((await api.preview(home, explicit)).token)
})

test('批量修复保留原基线，重开后撤销整批，未选目录不变', async t => {
  const { home, api, services, apply, original } = await fixture(t)
  const result = await apply()
  const saved = await fs.readFile(manifest(home))
  assert.deepEqual(saved.subarray(0, original.length), original)
  assert.equal(await read(file(home, 'Damaged')), '-- original')
  assert.equal((await api.scan(home, {})).issues.length, 0)
  const other = createModRepair(services)
  const id = (await other.scan(home, {})).last!.id
  assert.equal(id, result.receipt.id)
  assert.equal((await other.undo(home, id)).receipt.status, 'undone')
  assert.deepEqual(await fs.readFile(manifest(home)), original)
  assert.equal(await read(file(home, 'Damaged')), '-- corrupt')
  await assert.rejects(read(info(home, 'Addon')), /ENOENT/)
  await assert.rejects(read(info(home, 'BaseLib')), /ENOENT/)
  await assert.rejects(api.undo(home, id), /过期/)
})

test('来源歧义须明确选择，历史快照可作为同版来源，拒绝未列出的路径或候选', async t => {
  const { base, home, donor, api, services } = await fixture(t)
  const root = path.join(base, 'world-snapshots', 'demo', 'payload')
  await fs.cp(donor, root, { recursive: true })
  services.snapshots = async () => [{ root, label: 'Demo' }]
  const scan = await api.scan(home, {})
  const addon = issue(scan, 'Addon')
  assert.equal(addon.choices.length, 2)
  assert.equal(addon.recommended, null)
  assert.equal(new Set(addon.choices.map(row => row.digest)).size, 1)
  assert.ok(scan.advice?.choices[addon.id])
  const pick = request(scan, ['Addon'])
  assert.equal((await api.preview(home, pick)).token, null)
  pick.choices[addon.id] = '../bad'
  await assert.rejects(api.preview(home, pick), /有效来源/)
  for (const id of ['Addon', 'BaseLib']) {
    const row = issue(scan, id)
    pick.choices[row.id] = row.choices.find(choice => choice.label.includes('快照'))!.id
  }
  const plan = await api.preview(home, pick)
  assert.ok(plan.items.every(item => item.source.includes('快照')))
  assert.ok(plan.token)
})

test('不同构建、来源漂移、额外用户文件、管理包、版本限制和依赖丢失均不能静默修复', async t => {
  const { home, donor, version, api, preview } = await fixture(t)
  version.buildId = 'old'
  assert.ok(issue(await api.scan(home, {}), 'Addon').blocker)
  version.buildId = '999'
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nversionMin=43.0')
  await baseline(donor)
  const plan = await preview(['Addon'])
  assert.equal(plan.token, null)
  assert.match(plan.blockers.join(), /BaseLib/)
  await write(info(donor, 'Addon'), 'id=Addon')
  await write(path.join(folder(home, 'Damaged'), 'notes.txt'), 'mine')
  let result = await api.scan(home, {})
  assert.ok(issue(result, 'Addon').blocker)
  assert.match(issue(result, 'Damaged').blocker!, /基线之外/)
  await write(info(home, 'PV_CUSTOM'), 'id=Owned')
  await baseline(home)
  await write(info(home, 'PV_CUSTOM'), 'id=Owned\nname=Drift')
  result = await api.scan(home, {})
  assert.match(issue(result, 'Owned').blocker!, /下载管理器/)
})

test('无 mod.info 或整目录缺失时，通过基线内容识别恢复，避免重复追加', async t => {
  const { home, original, api, preview, base } = await fixture(t)
  await fs.rename(folder(home, 'Damaged'), path.join(base, 'gone'))
  const plan = await preview(['Damaged'])
  assert.equal(plan.items[0].action, 'restore')
  assert.equal(plan.items[0].luaFiles, 1)
  await api.apply(home, plan.token!, true)
  assert.deepEqual(await fs.readFile(manifest(home)), original)
  assert.equal(await read(file(home, 'Damaged')), '-- original')
})

test('预览过期、薄版引用、启动游戏与链接均阻止实际提交', async t => {
  const { api, home, donor, services, preview, original } = await fixture(t)
  const plan = await preview(['Addon'])
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nname=modified')
  await assert.rejects(api.apply(home, plan.token!, true), /过期/)
  await baseline(donor)
  services.checkThin = async () => { throw new Error('薄版引用') }
  assert.match((await preview(['Addon'])).blockers.join(), /薄版引用/)
  services.checkThin = async () => {}
  const again = await preview(['Addon'])
  services.check = async () => { throw new Error('游戏已启动') }
  await assert.rejects(api.apply(home, again.token!, true), /游戏已启动/)
  await fs.symlink(folder(donor, 'Addon'), folder(home, 'link'), 'junction')
  await assert.rejects(api.scan(home, {}), /链接/)
  assert.deepEqual(await fs.readFile(manifest(home)), original)
})

test('撤销前整批校验，任一目录或基线漂移均不移动其他文件', async t => {
  const { api, home, apply } = await fixture(t)
  const { receipt } = await apply()
  await write(file(home, 'Damaged'), '-- user')
  await assert.rejects(api.undo(home, receipt.id), /修改/)
  assert.equal(await read(info(home, 'BaseLib')), 'id=BaseLib')
  await write(file(home, 'Damaged'), '-- original')
  await fs.appendFile(manifest(home), '\r\n')
  await assert.rejects(api.undo(home, receipt.id), /基线/)
  assert.equal(await read(info(home, 'Addon')), 'id=Addon\nrequire=BaseLib')
})

test('批量写入后发现同 ID 竞态时整体回滚，保留外部新增内容', async t => {
  const { api, home, services, preview, original } = await fixture(t)
  const plan = await preview(['Addon', 'Damaged'])
  let checks = 0
  services.check = async () => {
    if (++checks === 2) await write(info(home, 'Unrelated'), 'id=BaseLib')
  }
  await assert.rejects(api.apply(home, plan.token!, true), /已自动回滚/)
  await assertPackagesSettled(home)
  assert.deepEqual(await fs.readFile(manifest(home)), original)
  assert.equal(await read(file(home, 'Damaged')), '-- corrupt')
  assert.equal(await read(info(home, 'Unrelated')), 'id=BaseLib')
  await assert.rejects(read(info(home, 'Addon')), /ENOENT/)
  await assert.rejects(read(info(home, 'BaseLib')), /ENOENT/)
})

test('候选间相互冲突、循环依赖和其他 MOD 占用原目录时明确拦截', async t => {
  const { home, donor, preview, api } = await fixture(t)
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nrequire=Addon')
  await baseline(donor)
  assert.match((await preview(['Addon'])).blockers.join(), /循环/)
  await write(info(donor, 'BaseLib'), 'id=BaseLib\nincompatible=Addon')
  await baseline(donor)
  assert.match((await preview(['Addon'])).blockers.join(), /不兼容/)
  await write(info(home, 'Damaged'), 'id=EntirelyDifferent')
  assert.match(issue(await api.scan(home, {}), 'Damaged').blocker!, /其他 MOD/)
  assert.equal(await read(info(home, 'Damaged')), 'id=EntirelyDifferent')
})

test('中断现场可重启恢复，包括原目录已移出、新目录未移入和部分撤销', async t => {
  const { services, home, apply, original } = await fixture(t)
  const { receipt } = await apply()
  const root = receipt.path
  const marker = path.join(root, '..', 'pending.json')
  await fs.copyFile(path.join(root, 'record.json'), marker)
  await fs.rename(folder(home, 'Damaged'), path.join(root, 'incoming', 'Damaged'))
  await fs.rename(folder(home, 'BaseLib'), path.join(root, 'incoming', 'BaseLib'))
  await assert.rejects(assertPackagesSettled(home), /未完成/)
  const other = createModRepair(services)
  const scan = await other.scan(home, {})
  assert.equal(scan.last?.status, 'pending')
  await assert.rejects(other.undo(home, receipt.id), /未完成/)
  await assert.rejects(other.recover(home, 'wrong'), /过期/)
  const result = await other.recover(home, receipt.id)
  assert.equal(result.receipt.status, 'undone')
  await assertPackagesSettled(home)
  assert.equal(await read(file(home, 'Damaged')), '-- corrupt')
  assert.deepEqual(await fs.readFile(manifest(home)), original)
  await assert.rejects(read(info(home, 'Addon')), /ENOENT/)
})

test('仅显式勾选后使用离线工坊与校验过的本地 ZIP，不改订阅或下载包', async t => {
  const { base, services, home, api, preview } = await fixture(t)
  const workshop = path.join(base, 'test-workshop')
  const workshopPath = path.join(workshop, 'content', '108600')
  const acf = path.join(workshop, 'appworkshop_108600.acf')
  const item = '"123456789" { "manifest" "987654321" }'
  const raw = '"AppWorkshop" { "appid" "108600" "WorkshopItemsInstalled" { ' + item + ' } "WorkshopItemDetails" { ' + item + ' } }'
  await write(acf, raw)
  await write(path.join(workshopPath, '123456789', 'mods', 'Addon', '42', 'mod.info'), 'id=Addon\nrequire=BaseLib')
  const zip = new ZipFile()
  zip.addBuffer(Buffer.from('id=BaseLib'), 'lib/42/mod.info')
  zip.addBuffer(Buffer.from('-- safe fixture'), 'lib/42/sample.lua')
  zip.end()
  const bytes = await buffer(zip.outputStream)
  const archive = path.join(base, 'verified.zip')
  await write(archive, bytes)
  const task: DownloadTask = { id: 'task', name: 'demo.zip', source: 'Local', status: 'completed', sha256: sha(bytes),
    received: bytes.length, total: bytes.length, createdAt: '', error: null }
  services.versions = async () => []
  services.steam = async () => ({ workshopPath, steamPath: null })
  services.downloads = async () => [task]
  services.packageFor = async () => ({ path: archive, task })
  assert.equal((await preview(['Addon'])).token, null)
  const plan = await preview(['Addon'], { workshop: true, archives: true })
  assert.ok(plan.token, plan.blockers.join() + plan.warnings.join())
  assert.equal(plan.items[1].luaFiles, 1)
  await api.apply(home, plan.token, true)
  assert.equal(await read(info(home, 'WS123456789__Addon')), 'id=Addon\nrequire=BaseLib')
  assert.equal(await read(info(home, plan.items[1].directory)), 'id=BaseLib')
  assert.equal(await read(acf), raw)
  assert.deepEqual(await fs.readFile(archive), bytes)
})
