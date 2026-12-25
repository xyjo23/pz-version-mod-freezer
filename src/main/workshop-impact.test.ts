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
  const missing = await workshopImpact([a.summary], '123', ['ABC'])
  assert.equal(missing.warn, true, '缺少引用项的 mod.info 时不能排除间接依赖')
  assert.deepEqual(missing.versions, [])
  assert.match(missing.detail, /可能漏检间接依赖/)
  await a.write('mods/WS234__Another/42/mod.info', 'id=ABC2')
  await a.write('mods/Local/42/mod.info', 'id=XABC')
  await a.write('mods/World/42/mod.info', 'id=ABCD')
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

test('同工坊号跨历史版和新版本层，按版本内 require 反查世界、默认清单和服务器间接依赖', async t => {
  const { version, root } = await fixture(t)
  const old = await version('旧载入')
  const current = await version('新副本')
  const archive = await version('历史备份')
  current.summary.version = '42.23'
  old.summary.isActive = archive.summary.isActive = false
  await old.write('mods/WS123__History/42/mod.info', 'id=OldLibrary')
  await current.write('mods/123/mods/New/42.23/mod.info', 'id=NewLibrary')
  await current.write('mods/WS222__Bridge/common/mod.info', 'id=Bridge\nrequire=Other; \\OldLibrary')
  await current.write('mods/Local/42/mod.info', 'id=Other')
  await current.write('mods/WS333__Addon/42/mod.info', 'id=Addon\nrequire=Bridge, Other\nrequire=+Extra')
  await current.write('mods/Extra/42/mod.info', 'id=Extra\nrequire=Addon')
  await current.write('mods/default.txt', 'mods { mod=Addon, }')
  await current.write('Saves/Sandbox/世界甲/mods.txt', 'mods { mod=\\Addon, }')
  await current.write('Server/测试.ini', 'Password=hidden-value\nWorkshopItems=333\nMods=Addon')
  await archive.write('mods/loaded.txt', 'NewLibrary')
  const result = await workshopImpact([archive.summary, current.summary, old.summary], '123', ['NowLibrary'], 'installed')
  assert.equal(result.warn, true)
  assert.deepEqual(result.incomplete, [])
  assert.deepEqual(result.modIds.sort(), ['NewLibrary', 'NowLibrary', 'OldLibrary'])
  assert.equal(result.versions.length, 3)
  const reasons = result.versions.find(v => v.target === current.summary.freezeRoot)!.reasons.join('\n')
  for (const hint of ['存档「世界甲」 · 可能间接依赖', 'default.txt · 可能间接依赖', '服务器「测试」 · Mods · 可能间接依赖',
    '服务器「测试」 · WorkshopItems · 可能间接依赖', 'Addon → Bridge → OldLibrary']) assert.ok(reasons.includes(hint), reasons)
  assert.match(result.versions.find(v => v.target === archive.summary.freezeRoot)!.reasons.join(''), /loaded\.txt/)
  assert.ok(!result.detail.includes(root))
  assert.doesNotMatch(JSON.stringify(result), /hidden-value|Password/)
})

test('各版本的声明不拼成跨版本链，循环和建议顺序不等于依赖', async t => {
  const { version } = await fixture(t)
  const left = await version('一')
  const right = await version('二')
  await left.write('mods/Addon/42/mod.info', 'id=Addon\nrequire=Bridge')
  await left.write('mods/Bridge/42/mod.info', 'id=Bridge\nrequire=Addon\nloadModAfter=Library\n#require=Library')
  await left.write('mods/default.txt', 'mods { mod=Addon, }')
  await right.write('mods/Bridge/42/mod.info', 'id=Bridge\nrequire=Library')
  const result = await workshopImpact([left.summary, right.summary], '123', ['Library'])
  assert.equal(result.warn, true)
  assert.deepEqual(result.versions.map(v => v.target), [right.summary.freezeRoot])
  assert.match(result.detail, /未确认启用/)
  assert.doesNotMatch(result.detail, /Addon|default\.txt/)
})

test('只清点已知受管库的未登记同级目录，不读内容；本机信号不足或状态过期时警告', async t => {
  const { version } = await fixture(t)
  const visible = await version('登记版本')
  const hidden = await version('机密目录')
  await hidden.write('mods/WS123__Secret/42/mod.info', 'id=SecretName')
  await hidden.write('Server/机密服务器.ini', 'WorkshopItems=123\nPassword=hidden')
  const incomplete = await workshopImpact([visible.summary], '123', ['Base'], 'installed')
  assert.equal(incomplete.warn, true)
  assert.deepEqual(incomplete.versions, [])
  assert.match(incomplete.detail, /另有 1 个目录/)
  assert.doesNotMatch(JSON.stringify(incomplete), /机密|SecretName|Password/)
  const versions = [visible.summary, { ...hidden.summary, shareInstallStatus: 'Quarantined' as const }]
  const quarantined = await workshopImpact(versions, '123', ['Base'], 'installed')
  assert.equal(quarantined.warn, true)
  assert.doesNotMatch(JSON.stringify(quarantined), /机密服务器|SecretName|Password/)
  for (const state of [null, 'not-found', 'details-only', 'needs-update', 'unknown'] as const) {
    const result = await workshopImpact([visible.summary], '123', ['Base'], state)
    assert.ok(result.warn && result.incomplete.some(gap => gap.includes('工坊文件')))
    assert.doesNotMatch(result.detail, /安全|无风险|无影响/)
  }
})

test('相对段、重复来源和异常声明进入未完整核验，不打印原始异常内容', async t => {
  const { root, version } = await fixture(t)
  const managed = await version('样例')
  await managed.write('mods/A/42/mod.info', 'id=Same\nrequire=key=private')
  await managed.write('mods/B/42/mod.info', 'id=Same')
  await managed.write('mods/default.txt', 'mods { mod=Same, }')
  const otherRoot = path.join(root, 'frozen') + path.sep + '..'
  const result = await workshopImpact([managed.summary,
    { ...managed.summary, freezeRoot: otherRoot, cachePath: path.join(root, 'cache'), name: '错误版本' }
  ], '123', ['Base'], 'installed')
  assert.ok(result.warn && result.incomplete.length >= 2)
  assert.match(result.detail, /错误版本/)
  assert.doesNotMatch(result.detail, /private|安全|无风险|无影响/)
})

test('同名本地 MOD 仅提示待确认，异常清单不当作已核验', async t => {
  const { version } = await fixture(t)
  const current = await version('本地别名')
  await current.write('mods/local/42/mod.info', 'id=Library')
  await current.write('mods/default.txt', 'mods { mod: Unknown, }')
  const impact = await workshopImpact([current.summary], '123', ['Library'], 'installed')
  assert.equal(impact.warn, true)
  assert.match(impact.detail, /同名 Mod ID，来源未确认/)
  assert.match(impact.detail, /未完整核验/)
  assert.doesNotMatch(impact.detail, /安全|无风险|无影响/)
})
