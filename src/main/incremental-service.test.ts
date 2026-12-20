import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'

import type { IncrementalSource, IncrementalTarget } from '../shared/incremental'
import { sha } from './incremental-files'
import { applyIncremental, previewIncremental, rollbackIncremental } from './incremental-service'

const write = async (file: string, data: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

const fixture = async (t: TestContext) => {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-incremental-'))
  t.after(() => fs.rm(managerRoot, { recursive: true, force: true }))
  const root = path.join(managerRoot, 'frozen', 'play')
  const target: IncrementalTarget = { managerRoot, config: {
    ManagerRoot: managerRoot, FreezeRoot: root, GamePath: path.join(root, 'game'),
    CachePath: path.join(root, 'cache'), ManifestPath: path.join(root, 'manifests'),
    ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups'),
    Version: '42.21.0', StorageMode: 'FullCopy', BuildID: '12345'
  } }
  const source: IncrementalSource = { kind: 'Workshop', modsPath: path.join(managerRoot, 'fake-workshop') }
  const mods = path.join(root, 'cache', 'mods')
  const baseline = path.join(root, 'manifests', 'mods.sha256.csv')
  const preexisting = path.join('keep', '42', 'mod.info')
  const original = `\uFEFF"RelativePath","Length","SHA256"\r\n"${preexisting}","7","${sha('id=base')}"\r\n`
  await fs.mkdir(target.config.GamePath, { recursive: true })
  await write(path.join(mods, preexisting), 'id=base')
  await write(baseline, original)
  const add = async (id: string, name: string, info: string, layer = '42') => {
    const folder = path.join(source.modsPath, id, 'mods', name)
    await write(path.join(folder, layer, 'mod.info'), info)
    return folder
  }
  return { target, source, mods, root, baseline, original, add }
}

test('游戏在扫描后启动时，提交和撤销都应在移动文件前停止', async (t) => {
  const { target, source, mods, baseline, original, add } = await fixture(t)
  await add('11', 'First', 'id=first')
  const plan = await previewIncremental(target, source)
  const ids = plan.items.map(item => item.id)
  const interrupted = async () => { throw new Error('游戏已启动') }
  await assert.rejects(applyIncremental(target, source, ids, plan.token, interrupted), /游戏已启动/)
  assert.deepEqual(await fs.readdir(mods), ['keep'])
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
  assert.equal((await previewIncremental(target, null)).last, null)
  const applied = await applyIncremental(target, source, ids, plan.token)
  await assert.rejects(rollbackIncremental(target, applied.id, interrupted), /游戏已启动/)
  assert.equal((await previewIncremental(target, null)).last?.status, 'Applied')
  assert.equal(await fs.readFile(path.join(mods, 'WS11__First', '42', 'mod.info'), 'utf8'), 'id=first')
})

test('选择性复制工坊 MOD，保留原有内容与订阅目录；撤销精确恢复原基线', async (t) => {
  const { target, source, mods, original, baseline, add, root } = await fixture(t)
  const first = await add('11', 'First', 'id=first\nrequire=base,second')
  await write(path.join(first, '42', 'media', 'main.lua'), 'script')
  await fs.mkdir(path.join(first, 'empty'))
  await add('22', 'Second', 'id=second', 'common')
  await add('33', 'Another', 'id=another')
  const save = path.join(root, 'cache', 'Saves', 'Sandbox', 'world', 'mods.txt')
  await write(save, 'base')
  const plan = await previewIncremental(target, source)
  const ids = plan.items.filter((item) => item.modId !== 'another').map((item) => item.id)
  assert.equal(plan.items.length, 3)
  assert.equal(plan.items.find((item) => item.modId === 'first')?.files, 2)
  const receipt = await applyIncremental(target, source, ids, plan.token)
  assert.equal(receipt.status, 'Applied')
  assert.equal(receipt.files, 3)
  const copy = path.join(mods, 'WS11__First', '42', 'media', 'main.lua')
  assert.equal(await fs.readFile(copy, 'utf8'), 'script')
  assert.equal((await fs.stat(copy)).nlink, 1)
  assert.ok((await fs.stat(path.join(mods, 'WS11__First', 'empty'))).isDirectory())
  assert.equal((await fs.readdir(mods)).length, 3)
  const updated = await fs.readFile(baseline, 'utf8')
  assert.ok(updated.startsWith(original))
  assert.ok(updated.includes(`"${path.relative(mods, copy)}","6","${sha('script')}"`))
  assert.equal((await previewIncremental(target, null)).last?.id, receipt.id)
  await assert.rejects(applyIncremental(target, source, ids, plan.token), /过期/)
  const undo = await rollbackIncremental(target, receipt.id)
  assert.equal(undo.status, 'RolledBack')
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
  assert.deepEqual(await fs.readdir(mods), ['keep'])
  assert.equal(await fs.readFile(path.join(first, '42', 'media', 'main.lua'), 'utf8'), 'script')
  assert.equal(await fs.readFile(save, 'utf8'), 'base')
  await assert.rejects(rollbackIncremental(target, receipt.id), /已经撤销/)
})

test('按目标版本判定 B42 来源，重复 ID、重名、失效版本和真正歧义都被阻断', async (t) => {
  const { target, source, add } = await fixture(t)
  await add('10', 'root', 'id=tsarslib', '')
  await add('12', 'b42', 'id=tsarslib', '42.17')
  await add('13', 'future', 'id=future', '42.22')
  await add('14', 'same', 'id=base')
  await add('15', 'one', 'id=dup')
  await add('16', 'two', 'id=dup')
  await add('17', 'max', 'id=max\nversionMax=42.20')
  const { token, items } = await previewIncremental(target, source)
  assert.deepEqual(items.filter((item) => !item.blocker).map((item) => item.workshopId), ['12'])
  const duplicate = items.find((item) => item.workshopId === '15')!
  await assert.rejects(applyIncremental(target, source, [duplicate.id], token), /同名/)
})

test('依赖缺失、同时选择互斥项、预览后源内容变化和伪造选择均不写目标', async (t) => {
  const { target, source, mods, add, baseline, original } = await fixture(t)
  await add('11', 'needs', 'id=needs\nrequire=other')
  const folder = await add('12', 'other', 'id=other\nincompatible=conflict')
  await write(path.join(folder, 'common', 'data.bin'), 'data')
  await add('13', 'conflict', 'id=conflict')
  const { items, token } = await previewIncremental(target, source)
  const by = (id: string) => items.find((item) => item.modId === id)!.id
  await assert.rejects(applyIncremental(target, source, [by('needs')], token), /依赖/)
  await assert.rejects(applyIncremental(target, source, [by('other'), by('conflict')], token), /互斥/)
  await assert.rejects(applyIncremental(target, source, ['../outside'], token), /预览中/)
  await write(path.join(folder, 'common', 'data.bin'), 'edit')
  await assert.rejects(applyIncremental(target, source, [by('other')], token), /过期/)
  assert.deepEqual(await fs.readdir(mods), ['keep'])
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
})

test('拒绝撤销后来修改、新增文件、已漂移基线和篡改收据，整批预检避免部分移走', async (t) => {
  const { target, source, mods, baseline, add } = await fixture(t)
  await add('10', 'first', 'id=first')
  await add('11', 'second', 'id=second')
  const { items, token } = await previewIncremental(target, source)
  const receipt = await applyIncremental(target, source, items.map((item) => item.id), token)
  const file = path.join(mods, receipt.names[1], '42', 'extra')
  await write(file, 'user')
  await assert.rejects(rollbackIncremental(target, receipt.id), /修改/)
  assert.equal(await fs.readFile(file, 'utf8'), 'user')
  assert.equal((await fs.readdir(mods)).length, 3)
  await fs.unlink(file)
  const after = await fs.readFile(baseline)
  await fs.appendFile(baseline, '\n')
  await assert.rejects(rollbackIncremental(target, receipt.id), /基线/)
  await fs.writeFile(baseline, after)
  const record = JSON.parse(await fs.readFile(receipt.path, 'utf8'))
  record.transaction.additions[0].name = '..'
  await fs.writeFile(receipt.path, JSON.stringify(record))
  await assert.rejects(rollbackIncremental(target, receipt.id), /收据/)
  assert.equal((await fs.readdir(mods)).length, 3)
})

test('冻结版来源保留目录名，拒绝旧事务及已存在目标路径', async (t) => {
  const { target, mods } = await fixture(t)
  const source: IncrementalSource = { kind: 'Frozen', modsPath: path.join(target.managerRoot, 'frozen', 'other', 'cache', 'mods') }
  for (const folder of ['WS123__mod', 'custom', 'keep']) {
    await write(path.join(source.modsPath, folder, '42', 'mod.info'), `id=${folder}`)
  }
  const apply = async (name: string) => {
    const { token, items } = await previewIncremental(target, source)
    const item = items.find((value) => value.modId === name)!
    return applyIncremental(target, source, [item.id], token)
  }
  await assert.rejects(apply('keep'), /名称/)
  const earlier = await apply('WS123__mod')
  const last = await apply('custom')
  await assert.rejects(rollbackIncremental(target, earlier.id), /最近/)
  await rollbackIncremental(target, last.id)
  assert.ok((await fs.readdir(mods)).includes('WS123__mod'))
})

test('拒绝薄版、跨库、目录联接和已丢失但仍登记在基线中的目录', async (t) => {
  const { target, source, mods, add } = await fixture(t)
  const folder = await add('11', 'test', 'id=test')
  await assert.rejects(previewIncremental({ ...target, config: { ...target.config, StorageMode: 'ThinReference' } }, source), /完整冻结/)
  await assert.rejects(previewIncremental({ ...target, managerRoot: path.dirname(target.managerRoot) }, source), /完整冻结/)
  await fs.symlink(mods, path.join(folder, 'alias'), 'junction')
  await assert.rejects(previewIncremental(target, source), /链接/)
  await fs.unlink(path.join(folder, 'alias'))
  await fs.rename(path.join(mods, 'keep'), path.join(target.managerRoot, 'moved'))
  const other: IncrementalSource = { kind: 'Frozen', modsPath: path.join(target.managerRoot, 'local') }
  await write(path.join(other.modsPath, 'keep', '42', 'mod.info'), 'id=replacement')
  assert.match((await previewIncremental(target, other)).items[0].blocker!, /基线/)
  await fs.symlink(target.managerRoot, path.join(target.config.FreezeRoot, 'reports'), 'junction')
  await assert.rejects(previewIncremental(target, source), /联接/)
})

test('模拟目录提交中断，可按原事务标识安全撤回', async (t) => {
  const { target, source, add, mods, baseline, original } = await fixture(t)
  await add('11', 'first', 'id=first')
  await add('22', 'second', 'id=second')
  const { items, token } = await previewIncremental(target, source)
  const receipt = await applyIncremental(target, source, items.map((item) => item.id), token)
  const record = JSON.parse(await fs.readFile(receipt.path, 'utf8'))
  record.transaction.status = 'Prepared'
  record.digest = sha(JSON.stringify(record.transaction))
  await fs.writeFile(receipt.path, JSON.stringify(record, null, 2))
  await fs.rename(path.join(mods, receipt.names[0]), path.join(path.dirname(receipt.path), 'payload', receipt.names[0]))
  await fs.writeFile(baseline, original)
  const interrupted = await previewIncremental(target, source)
  assert.equal(interrupted.last?.status, 'Prepared')
  assert.equal(interrupted.items.length, 0)
  await assert.rejects(applyIncremental(target, source, [items[0].id], token), /未完成/)
  await rollbackIncremental(target, receipt.id)
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
  assert.deepEqual(await fs.readdir(mods), ['keep'])
})

test('阻止回撤被存档、依赖、服务器、主菜单或其他版本硬链接使用的 MOD，不写清单', async (t) => {
  const { target, source, add, mods, root, baseline, original } = await fixture(t)
  await add('11', 'library', 'id=lib')
  await write(path.join(mods, 'consumer', 'common', 'mod.info'), 'id=consumer\nrequire=lib')
  const { items, token } = await previewIncremental(target, source)
  const receipt = await applyIncremental(target, source, [items[0].id], token)
  const rollback = () => rollbackIncremental(target, receipt.id)
  for (const [filename, contents] of [
    ['Saves/Sandbox/slot/mods.txt', 'VERSION = 1,\nmods\n{\n  mod = \\lib,\n}\n'],
    ['Saves/Apocalypse/slot/mods.txt', 'mod=consumer,'],
    ['Server/test.ini', '\uFEFFMods=base;lib\r\nWorkshopItems=11'],
    ['mods/default.txt', 'mod = lib,'],
    ['mods/loaded.txt', 'lib']
  ]) {
    const file = path.join(root, 'cache', filename)
    await write(file, contents)
    await assert.rejects(rollback(), /正在使用 lib/)
    assert.equal(await fs.readFile(file, 'utf8'), contents)
    await fs.unlink(file)
  }
  const outside = path.join(target.managerRoot, 'other.mod.info')
  await fs.link(path.join(mods, 'WS11__library', '42', 'mod.info'), outside)
  await assert.rejects(rollback(), /硬链接/)
  await fs.unlink(outside)
  await rollback()
  assert.equal(await fs.readFile(baseline, 'utf8'), original)
})

test('纯预览不创建目标 MOD 目录或报告目录，阻断重复执行及预览后目录被替换为联接', async (t) => {
  const { target, source, mods, add, root } = await fixture(t)
  await add('11', 'test', 'id=test')
  const moved = path.join(target.managerRoot, 'original-mods')
  await fs.rename(mods, moved)
  const { token, items } = await previewIncremental(target, source)
  await assert.rejects(fs.access(mods), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(root, 'reports')), { code: 'ENOENT' })
  const apply = () => applyIncremental(target, source, [items[0].id], token)
  await fs.symlink(moved, mods, 'junction')
  await assert.rejects(apply(), /联接/)
  assert.deepEqual(await fs.readdir(moved), ['keep'])
  await fs.unlink(mods)
  const results = await Promise.allSettled([apply(), apply()])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1)
})
