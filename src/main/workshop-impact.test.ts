import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import type { FreezeVersionSummary } from '../shared/types'
import { workshopImpact } from './workshop-impact'

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-workshop-impact-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('pz-workshop-impact-'))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  async function version(name: string) {
    const freezeRoot = path.join(root, 'frozen', name)
    const cachePath = path.join(freezeRoot, 'cache')
    await fs.mkdir(path.join(cachePath, 'mods'), { recursive: true })
    const summary: FreezeVersionSummary = {
      id: name, freezeRoot, name, managerRoot: root, cachePath, version: '42.21', origin: 'Managed',
      isHealthy: true, storageMode: 'FullCopy', isActive: true
    }
    return {
      summary, cachePath,
      async write(relative: string, value: string) {
        const file = path.join(cachePath, relative)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, value)
        return file
      }
    }
  }
  return { root, version }
}

test('先合并各版本冻结目录的历史 Mod ID，再核对其他版本、默认清单、世界与服务器，结果无凭据和绝对路径', async t => {
  const { version, root } = await fixture(t)
  const a = await version('长期生存')
  const b = await version('测试版本')
  const config = 'Password=private-secret\nMods=Other;\\OldId\nWorkshopItems=12345;456'
  const server = await a.write('Server/联机.ini', config)
  await a.write('mods/default.txt', '\uFEFFmods\n{\n  mod = \\OldId,\r\n}\n')
  await a.write('Saves/Sandbox/河畔镇/mods.txt', 'mods\n{\nmod = +NewId,\n}\n')
  await b.write('mods/WS123__Demo/42/mod.info', 'id = "OldId"')
  await b.write('mods/WS123__Demo/42.21/mod.info', 'id=\\NewId')
  await b.write('mods/loaded.txt', 'Other\n\\NewId')
  await b.write('Server/大本营.ini', 'WorkshopItems=456;123\nMods=Other')
  const { warn, detail } = await workshopImpact([a.summary, b.summary], '123', [])
  assert.equal(warn, true)
  for (const expected of ['长期生存', '测试版本', '冻结 MOD', 'default.txt', '存档「河畔镇」', '服务器「联机」 · Mods',
    'loaded.txt', '服务器「大本营」 · WorkshopItems', '未核验']) assert.ok(detail.includes(expected), detail)
  assert.doesNotMatch(detail, /private-secret|Password|未完整核验|没有可核对的 Mod ID/)
  assert.equal(detail.includes(root), false)
  assert.equal(await fs.readFile(server, 'utf8'), config)
})

test('项目号和 Mod ID 需逐项匹配，忽略注释、同前缀项目、无关 INI 字段，不承诺绝对安全', async t => {
  const { version } = await fixture(t)
  const a = await version('独立测试')
  await a.write('mods/WS1234__Demo/mod.info', 'id=Unrelated')
  await a.write('mods/default.txt', 'mods\n{\nmod=Unrelated,\n}')
  await a.write('Saves/Sandbox/World/mods.txt', 'mods\n{\nmod=\\ABCD,\n}')
  await a.write('Server/Server.ini', '# WorkshopItems=123\nWorkshopItems=1234;234\nMods=ABC2;XABC\nName=ABC')
  const result = await workshopImpact([a.summary], '123', ['ABC'])
  assert.equal(result.warn, false, result.detail)
  assert.match(result.detail, /未发现直接引用/)
  assert.match(result.detail, /未核验/)
  assert.doesNotMatch(result.detail, /安全|无影响|无风险/)
  await a.write('Saves/Sandbox/World/mods.txt', 'mods { mod = \\ABC, mod=Other, }')
  const match = await workshopImpact([a.summary], '123', ['ABC'])
  assert.equal(match.warn, true)
  assert.match(match.detail, /存档「World」/)
})

test('找不到本机 ID 仍可按服务器 WorkshopItems 识别，缺少版本与未登记范围给出警告', async t => {
  const { version } = await fixture(t)
  const a = await version('旧版')
  await a.write('Server/服一.ini', 'WorkshopItems = 321;123')
  const result = await workshopImpact([a.summary], '123', [])
  assert.equal(result.warn, true)
  assert.match(result.detail, /服一/)
  assert.match(result.detail, /没有可核对的 Mod ID/)
  assert.equal((await workshopImpact([], '123', ['Any'])).warn, true)
  await assert.rejects(workshopImpact([a.summary], '../', []), /工坊项目号/)
})

test('外部目录、目录联接、硬链接、缺失存档清单和过大文件均不按完整核验处理', async t => {
  const { version } = await fixture(t)
  const a = await version('受管版本')
  const b = await version('库外版本')
  const hidden = await b.write('Server/越界.ini', 'WorkshopItems=123\n')
  await b.write('Saves/Sandbox/不应读取/mods.txt', 'mod=\\ABC,')
  await fs.symlink(path.join(b.cachePath, 'Server'), path.join(a.cachePath, 'Server'), 'junction')
  await fs.link(hidden, path.join(a.cachePath, 'mods', 'default.txt'))
  await a.write('mods/loaded.txt', 'ABC\n' + 'X'.repeat(1048576))
  await fs.mkdir(path.join(a.cachePath, 'Saves', 'Sandbox', '损坏世界'), { recursive: true })
  const { warn, detail } = await workshopImpact([a.summary, { ...b.summary, origin: 'External' },
    { ...a.summary, cachePath: b.cachePath, name: '错配缓存' }], '123', ['ABC'])
  assert.equal(warn, true)
  for (const expected of ['未完整核验的版本', '受管版本', '库外版本', '错配缓存']) assert.ok(detail.includes(expected), detail)
  assert.doesNotMatch(detail, /越界|不应读取|default\.txt|loaded\.txt/)
  assert.equal(await fs.readFile(hidden, 'utf8'), 'WorkshopItems=123\n')
})
