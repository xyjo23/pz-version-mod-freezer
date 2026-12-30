import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { ZipFile } from 'yazl'

import type { IncrementalTarget } from '../shared/incremental'
import type { ManagedMod, PackageApi, PackagePlan } from '../shared/mod-package'
import { sha } from './incremental-files'
import { createModDownloads } from './mod-download-service'
import { createPackageManager } from './mod-package-service'

type Mod = { id: string; revision?: string; requires?: string; script?: boolean }

const write = async (file: string, data: string | Buffer) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function fixture(t: TestContext) {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-install-'))
  t.after(async () => {
    assert.equal(path.dirname(managerRoot), path.resolve(os.tmpdir()))
    assert.ok(path.basename(managerRoot).startsWith('vault-install-'))
    await fs.rm(managerRoot, { recursive: true, force: true, maxRetries: 4 })
  })
  const root = path.join(managerRoot, 'frozen', 'play')
  const active: IncrementalTarget = { managerRoot, config: {
    ManagerRoot: managerRoot, FreezeRoot: root, GamePath: path.join(root, 'game'),
    CachePath: path.join(root, 'cache'), ManifestPath: path.join(root, 'manifests'),
    ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups'),
    Version: '42.21.0', StorageMode: 'FullCopy', BuildID: '12345'
  } }
  const mods = path.join(root, 'cache', 'mods')
  const baseline = path.join(root, 'manifests', 'mods.sha256.csv')
  const preexisting = path.join('keep', '42', 'mod.info')
  const original = '\uFEFF"RelativePath","Length","SHA256"\r\n"' + preexisting + '","7","' + sha('id=base') + '"\r\n'
  await fs.mkdir(active.config.GamePath, { recursive: true })
  await write(path.join(mods, preexisting), 'id=base')
  await write(baseline, original)
  const profile = path.join(managerRoot, 'profile')
  const selected = path.join(managerRoot, 'input', 'Demo.zip')
  const unavailable = async (): Promise<never> => { throw new Error('禁止访问外部来源') }
  const { api: downloads, packageFor } = createModDownloads({
    root: profile, steam: unavailable, openExternal: unavailable, request: unavailable, pickZip: async () => selected
  })
  const state = { running: false, shared: false, repositoryId: '' }
  const workshop = path.join(managerRoot, 'mock', 'steamapps', 'workshop')
  const manager = (): PackageApi => createPackageManager({
    base: profile,
    steam: async () => ({ steamPath: null, workshopPath: path.join(workshop, 'content', '108600') }),
    downloads: downloads.list,
    packageFor: async (id: string) => {
      const result = await packageFor(id)
      if (state.repositoryId) Object.assign(result.task, {
        source: 'GitHub', repository: 'org/demo', repositoryId: state.repositoryId, assetId: '111'
      })
      return result
    },
    target: async (expected: string) => {
      if (expected !== root) throw new Error('目标已变化')
      return active
    },
    check: async () => { if (state.running) throw new Error('游戏占用中') },
    checkThin: async () => { if (state.shared) throw new Error('薄版本占用中') },
    after: async () => undefined
  })
  async function archive(...items: Mod[]) {
    const zip = new ZipFile()
    for (const item of items) {
      const prefix = 'Contents/mods/' + item.id + '/42/'
      const info = 'name=Test ' + item.id + '\nid=' + item.id + (item.requires ? '\nrequire=' + item.requires : '') + '\n'
      zip.addBuffer(Buffer.from(info), prefix + 'mod.info')
      zip.addBuffer(Buffer.from(item.revision ?? 'v1'), prefix + 'revision.txt')
      if (item.script) zip.addBuffer(Buffer.from('-- fixture only'), prefix + 'media/lua/main.lua')
    }
    zip.end()
    await write(selected, await buffer(zip.outputStream))
    const task = await downloads.importZip()
    assert.equal(task?.status, 'completed')
    return task
  }
  const api = manager()
  const preview = async (...items: Mod[]) => api.inspect(root, (await archive(...items)).id)
  const install = (plan: PackagePlan, trusted = true, ids = plan.items.map(item => item.id)) =>
    api.install(root, plan.token, ids, trusted)
  const installed = () => api.installed(root)
  const revision = (mod: ManagedMod) => path.resolve(mods, mod.directory, '42', 'revision.txt')
  async function unchanged() {
    assert.deepEqual(await fs.readdir(mods), ['keep'])
    assert.equal(await fs.readFile(path.join(mods, preexisting), 'utf8'), 'id=base')
    assert.equal(await fs.readFile(baseline, 'utf8'), original)
    assert.deepEqual(await installed(), [])
  }
  return { api, manager, archive, preview, install, installed, revision, unchanged, packageFor, state, root, mods, baseline, workshop }
}

test('缺失依赖匹配按目标游戏版本核验本机清单与已下载的包，不写入或自动信任新来源', async t => {
  const { api, archive, preview, install, unchanged, workshop, root, baseline } = await fixture(t)
  const lib = await archive({ id: 'Library', script: true })
  const relative = (id: string, layer: string) => path.join(workshop, 'content', '108600', id, 'mods', 'A', layer, 'mod.info')
  await write(relative('1', '42'), 'id=Library')
  await write(relative('2', '42.23'), 'id=Future')
  await write(relative('3', '42'), 'id=Same')
  await write(relative('4', '42'), 'id=Stale')
  const installed = [1, 2, 3, 4].map(id => '"' + id + '" { "manifest" "40" }').join(' ')
  await write(path.join(workshop, 'appworkshop_108600.acf'), '"AppWorkshop" { "appid" "108600" "WorkshopItemsInstalled" { ' +
    installed + ' } "WorkshopItemDetails" { ' + installed.replace('"4" { "manifest" "40"', '"4" { "manifest" "41"') + ' } }')
  const plan = await preview({ id: 'addon', requires: 'bridge' }, { id: 'bridge', requires: 'Library,Future;Same,Stale,base' }, { id: 'other' })
  const addon = plan.items.find(row => row.modId === 'addon')!
  const bridge = plan.items.find(row => row.modId === 'bridge')!
  assert.deepEqual(bridge.missing, ['Library', 'Future', 'Same', 'Stale'])
  assert.deepEqual(addon.bundled, ['bridge'])
  assert.match(addon.blocker!, /包内依赖/)
  await assert.rejects(api.dependencies(root, 'fake'), /预览/)
  await assert.rejects(api.dependencies(root + 'other', plan.token), /预览/)
  const { matches, notes } = await api.dependencies(root, plan.token)
  assert.ok(notes.some(note => note.includes('工坊')))
  assert.deepEqual(matches.map(r => [r.modId, r.origin.source === 'ZIP' ? r.origin.task.id : r.origin.workshopId]),
    [['Library', '1'], ['Same', '3'], ['Library', lib.id]])
  assert.ok(!JSON.stringify(matches).includes('steamapps'))
  await unchanged()
  await fs.appendFile(baseline, '\r\n')
  await assert.rejects(api.dependencies(root, plan.token), /变化/)
  await assert.rejects(install(plan), /变化/)
})

test('本地 ZIP 安装、同 ID 更新、重启、回滚与归档卸载保持受管记录和基线一致', async t => {
  const { api, manager, preview, install, installed, revision, packageFor, mods, root, baseline } = await fixture(t)
  const first = await preview({ id: 'demo', requires: 'base' })
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0].modId, 'demo')
  assert.equal(first.items[0].blocker, null)
  const receipt = await install(first, false)
  assert.ok((await fs.stat(receipt.receiptPath)).isFile())
  const [initial] = await installed()
  assert.equal(initial.task.sha256, first.task.sha256)
  assert.equal(await fs.readFile(revision(initial), 'utf8'), 'v1')
  assert.ok((await fs.readFile(baseline, 'utf8')).includes(sha('v1')))
  const next = await preview({ id: 'demo', revision: 'v2' })
  assert.equal(next.items[0].update?.id, initial.id)
  await install(next, false)
  const restarted = manager()
  const [updated] = await restarted.installed(root)
  assert.equal(updated.task.sha256, next.task.sha256)
  assert.ok(updated.previous)
  assert.equal(await fs.readFile(revision(updated), 'utf8'), 'v2')
  assert.ok((await fs.readFile(baseline, 'utf8')).includes(sha('v2')))
  await restarted.change(root, updated.id, 'rollback')
  const [restored] = await restarted.installed(root)
  assert.equal(restored.task.sha256, first.task.sha256)
  assert.equal(await fs.readFile(revision(restored), 'utf8'), 'v1')
  assert.ok((await fs.readFile(baseline, 'utf8')).includes(sha('v1')))
  await restarted.change(root, restored.id, 'uninstall')
  assert.deepEqual(await restarted.installed(root), [])
  assert.deepEqual(await fs.readdir(mods), ['keep'])
  assert.ok(!(await fs.readFile(baseline, 'utf8')).includes('revision.txt'))
  assert.equal((await packageFor(first.task.id)).task.sha256, first.task.sha256)
  await assert.rejects(api.change(root, '../keep', 'uninstall'))
})

test('Lua 包需显式信任，需同时选择包内依赖，可跳过未选择的无关项', async t => {
  const { api, root, preview, install, installed, unchanged } = await fixture(t)
  const entries: Mod[] = [{ id: 'addon', requires: 'library', script: true }, { id: 'library' }, { id: 'extra' }]
  const plan = await preview(...entries)
  assert.equal(plan.luaFiles, 1)
  await assert.rejects(install(plan, false), /Lua|信任/i)
  await unchanged()
  const partial = await preview(...entries)
  const addon = partial.items.find(item => item.modId === 'addon')!
  assert.ok(addon.requires.includes('library'))
  await assert.rejects(install(partial, true, [addon.id]), /依赖/)
  await unchanged()
  const complete = await preview(...entries)
  await install(complete, true, complete.items.filter(item => item.modId !== 'extra').map(item => item.id))
  const selected = await installed()
  assert.deepEqual(selected.map(item => item.modId).sort(), ['addon', 'library'])
  await assert.rejects(api.change(root, selected.find(row => row.modId === 'library')!.id, 'uninstall'), /依赖/)
  await assert.rejects(install(complete), /预览已过期/)
})

test('拒绝缺失依赖、已有非受管 ID、伪造选择、过期票据与预览后替换 ZIP', async t => {
  const { api, root, preview, install, unchanged, packageFor } = await fixture(t)
  await assert.rejects(async () => install(await preview({ id: 'demo', requires: 'missing' })))
  await assert.rejects(async () => install(await preview({ id: 'base' })))
  await assert.rejects(install(await preview({ id: 'demo' }), true, ['../keep']))
  await assert.rejects(api.install(root, 'not-a-token', ['demo'], true))
  const plan = await preview({ id: 'demo' })
  await fs.appendFile((await packageFor(plan.task.id)).path, 'changed')
  await assert.rejects(install(plan))
  await unchanged()
})

test('重复摘要不能覆盖已有安装，用户修改后的内容不得更新或卸载', async t => {
  const { api, preview, install, installed, revision, root, baseline } = await fixture(t)
  const first = await preview({ id: 'demo' })
  await install(first)
  const [mod] = await installed()
  await assert.rejects(async () => install(await api.inspect(root, first.task.id)))
  const before = await fs.readFile(baseline, 'utf8')
  const update = await preview({ id: 'demo', revision: 'v2' })
  await fs.writeFile(revision(mod), 'user edit')
  await assert.rejects(install(update))
  await assert.rejects(api.change(root, mod.id, 'uninstall'))
  assert.equal(await fs.readFile(revision(mod), 'utf8'), 'user edit')
  assert.equal(await fs.readFile(baseline, 'utf8'), before)
})

test('预览后游戏启动或薄版本占用时拒绝写入和替换，现有内容保持原状', async t => {
  const { api, preview, install, installed, revision, state, unchanged, root } = await fixture(t)
  const first = await preview({ id: 'demo' })
  state.running = true
  await assert.rejects(install(first), /游戏占用/)
  state.running = false
  await unchanged()
  await install(await preview({ id: 'demo' }))
  const [mod] = await installed()
  const next = await preview({ id: 'demo', revision: 'v2' })
  state.shared = true
  await assert.rejects(install(next), /薄版本占用/)
  await assert.rejects(api.change(root, mod.id, 'uninstall'), /薄版本占用/)
  assert.equal(await fs.readFile(revision(mod), 'utf8'), 'v1')
})

test('同名公开仓库更换身份或改为本地来源都不能接管原 GitHub 安装', async t => {
  const { preview, install, installed, revision, state } = await fixture(t)
  state.repositoryId = '31'
  await install(await preview({ id: 'demo' }))
  const [initial] = await installed()
  assert.equal(initial.task.repositoryId, '31')
  for (const identity of ['32', '']) {
    state.repositoryId = identity
    const plan = await preview({ id: 'demo', revision: 'v2' })
    assert.match(plan.items[0].blocker!, /来源/)
    await assert.rejects(install(plan), /来源/)
  }
  assert.equal(await fs.readFile(revision(initial), 'utf8'), 'v1')
  assert.deepEqual(await installed(), [initial])
})

test('回滚前检查归档内容，备份已被改动时保持现有版本和基线', async t => {
  const { api, preview, install, installed, root, revision, baseline } = await fixture(t)
  await install(await preview({ id: 'demo' }))
  const receipt = await install(await preview({ id: 'demo', revision: 'v2' }))
  const [updated] = await installed()
  const before = await fs.readFile(baseline)
  const backup = path.join(path.dirname(receipt.receiptPath), 'old', updated.directory, '42', 'revision.txt')
  assert.equal(await fs.readFile(backup, 'utf8'), 'v1')
  await fs.writeFile(backup, 'modified')
  await assert.rejects(api.change(root, updated.id, 'rollback'), /修改|替换/)
  assert.deepEqual(await fs.readFile(baseline), before)
  assert.equal(await fs.readFile(revision(updated), 'utf8'), 'v2')
  assert.deepEqual(await installed(), [updated])
})

test('提交安装记录失败时按反序恢复多项替换、文件基线和账本', async t => {
  const { root, preview, install, installed, revision, baseline, mods } = await fixture(t)
  await install(await preview({ id: 'a' }, { id: 'b' }))
  const originals = await installed()
  const before = await fs.readFile(baseline)
  const ledger = path.join(root, 'reports', 'mod-packages', 'installed.json')
  const rename = fs.rename
  const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === ledger) throw new Error('模拟账本写入失败')
    return rename(from, to)
  })
  const next = await preview({ id: 'a', revision: 'x' }, { id: 'b', revision: 'y' }, { id: 'c' })
  await assert.rejects(install(next), /模拟账本写入失败/)
  fault.mock.restore()
  assert.deepEqual(await installed(), originals)
  assert.deepEqual(await fs.readFile(baseline), before)
  assert.equal((await fs.readdir(mods)).length, 3)
  for (const mod of originals) assert.equal(await fs.readFile(revision(mod), 'utf8'), 'v1')
})

test('存档仍在启用时阻止移动，事务中断后禁止继续写入', async t => {
  const { root, api, preview, install, installed, revision } = await fixture(t)
  await install(await preview({ id: 'demo' }))
  const [original] = await installed()
  await write(path.join(root, 'cache', 'Saves', 'Sandbox', 'Test', 'mods.txt'), 'mods\n{\n mod = demo,\n}')
  await assert.rejects(api.change(root, original.id, 'uninstall'), /正在使用/)
  await assert.rejects(install(await preview({ id: 'demo', revision: 'v2' })), /正在使用/)
  await write(path.join(root, 'reports', 'mod-packages', 'pending.json'), '{}')
  await assert.rejects(preview({ id: 'extra' }), /未完成/)
  assert.equal(await fs.readFile(revision(original), 'utf8'), 'v1')
})

test('包内循环与自引用在预览就会阻止，循环上游保持阻止，无关候选可单独安装', async t => {
  const { api, preview, install, installed, unchanged } = await fixture(t)
  const items = [{ id: 'A', requires: 'B' }, { id: 'B', requires: 'A' }, { id: 'C', requires: 'A' }, { id: 'D' }, { id: 'X', requires: 'X' }]
  const plan = await preview(...items)
  const entry = (id: string) => plan.items.find(item => item.modId === id)!
  for (const name of ['A', 'B', 'C', 'X']) assert.match(entry(name).blocker!, /循环/)
  assert.equal(entry('D').blocker, null)
  await assert.rejects(api.selection('invalid', [entry('D').id]), /过期/)
  await assert.rejects(api.selection(plan.token, ['invalid']), /预览内/)
  assert.match((await api.selection(plan.token, [entry('A').id, entry('B').id]))!, /循环/)
  assert.equal(await api.selection(plan.token, [entry('D').id]), null)
  await assert.rejects(install(plan), /循环/)
  await unchanged()
  const fresh = await preview(...items)
  await install(fresh, false, [fresh.items.find(item => item.modId === 'D')!.id])
  assert.deepEqual((await installed()).map(item => item.modId), ['D'])
})

test('各自可用的更新组合产生环路时勾选预检与提交复检一致，也能取消其中一项', async t => {
  const { api, preview, install, installed, revision } = await fixture(t)
  await install(await preview({ id: 'A' }, { id: 'B' }))
  const plan = await preview({ id: 'A', requires: 'B', revision: 'v2' }, { id: 'B', requires: 'A', revision: 'v2' })
  const ids = plan.items.map(item => item.id)
  assert.deepEqual(plan.items.map(item => item.blocker), [null, null])
  assert.equal(await api.selection(plan.token, [ids[0]]), null)
  assert.match((await api.selection(plan.token, ids))!, /循环/)
  assert.equal(await api.selection(plan.token, [ids[1]]), null)
  await assert.rejects(install(plan), /循环/)
  await assert.rejects(api.selection(plan.token, ids), /过期/)
  for (const mod of await installed()) assert.equal(await fs.readFile(revision(mod), 'utf8'), 'v1')
})
