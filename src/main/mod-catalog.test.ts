import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import test, { type TestContext } from 'node:test'

import { ZipFile } from 'yazl'

import type { GameIdentity } from '../shared/types'
import { buildModCatalog, persistModCatalog } from './mod-catalog'
import { discoverLocalMods } from './mod-resolver'
import { buildModCenterSnapshot } from './mod-center-model'
import { verifyRoot } from './integrity-verify'
import { ScanDigests } from './scan-digests'
import { compatibilityFiles } from './compatibility-files'

const write = async (filePath: string, contents: string | Buffer): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, contents)
}

test('旧版仅在安装清单保留，MOD 中心用目标版本建立依赖和重复来源统计', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-catalog-candidates-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await write(path.join(root, 'WS100__Old', 'mod.info'), 'id=Library\nrequire=Legacy')
  await write(path.join(root, 'WS200__New', 'common', 'mod.info'), 'id=Library')
  await write(path.join(root, 'Car', '42', 'mod.info'), 'id=Car\nrequire=Library')
  const mods = await discoverLocalMods(root, identity.version)
  for (const mod of mods) mod.record.active = true
  const catalog = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath: path.join(root, 'catalog.json'), game: identity, mods })
  const center = buildModCenterSnapshot(catalog)
  const old = center.mods.find((m) => m.workshopId === '100')!
  const current = center.mods.find((m) => m.workshopId === '200')!
  assert.equal(catalog.completeness, 'complete')
  assert.equal(center.mods.length, 3)
  assert.equal(center.summary.activeMods, 2)
  assert.equal(center.summary.duplicateModIds, 0)
  assert.equal(center.summary.missingDependencies, 0)
  assert.deepEqual(catalog.indexes.byModId.Library, [current.catalogId])
  assert.deepEqual(catalog.indexes.byWorkshopId['100'], [old.catalogId])
  assert.deepEqual(old.dependencies.requiredBy, [])
  assert.deepEqual(current.dependencies.requiredBy.map((m) => m.modId), ['Car'])
  assert(old.flags.unresolved && !old.active && !current.flags.unresolved && current.active)
})

const writeJar = async (filePath: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const zip = new ZipFile()
  zip.addBuffer(Buffer.from('Manifest-Version: 1.0\r\n\r\n'), 'META-INF/MANIFEST.MF')
  zip.end()
  await pipeline(zip.outputStream, createWriteStream(filePath))
}

const identity: GameIdentity = {
  version: '42.22.2', revision: 'fixture-revision', buildId: 'fixture-build', jarSha256: 'GAME-JAR', status: 'verified',
  source: 'binary', cachedVersion: '42.22.2', cachedRevision: 'fixture-revision', evidence: ['fixture']
}

const scanFixture = async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-catalog-scan-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const modsRoot = path.join(root, 'mods')
  const content = path.join(modsRoot, 'Sample', '42', 'item.txt')
  const manifest = path.join(root, 'mods.csv')
  await write(path.join(modsRoot, 'Sample', '42', 'mod.info'), 'id=Sample\n')
  await write(content, 'old')
  const digest = createHash('sha256').update('old').digest('hex')
  await write(manifest, '"RelativePath","Length","SHA256"\n"Sample/42/item.txt","3","' + digest + '"\n')
  const mods = await discoverLocalMods(modsRoot, identity.version)
  const verify = (scan: ScanDigests) => verifyRoot(modsRoot, manifest, scan)
  const build = (scan?: ScanDigests) => buildModCatalog({
    game: identity, mods, catalogPath: path.join(root, 'catalog.json'), source: 'Frozen', sourceLabel: 'test', scan
  })
  return { content, verify, build }
}

test('每次启动检查仅共享本轮已核实的 MOD 摘要，未登记文件仍按内容计算', async t => {
  const { verify, build, content } = await scanFixture(t)
  const scan = new ScanDigests()
  await fs.utimes(content, 1600000010, 1600000010.4568)
  assert.equal((await verify(scan)).checked, 1)
  const fromIntegrity = await build(scan)
  assert.deepEqual(scan.summary(), { reused: 1, bytes: 3 })
  assert.equal(fromIntegrity.mods[0].content.files.find(f => f.sourcePath === content)?.modifiedAt, (await fs.stat(content)).mtime.toISOString())
  const fresh = await build()
  assert.equal(fromIntegrity.catalogDigest, fresh.catalogDigest)
  assert.deepEqual(fromIntegrity.mods, fresh.mods)
  const before = await fs.stat(content)
  await write(content, 'new')
  await fs.utimes(content, before.atime, before.mtime)
  const next = new ScanDigests()
  assert.equal((await verify(next)).changed.length, 1)
  assert.notEqual((await build(next)).catalogDigest, fresh.catalogDigest)
  assert.equal(next.summary().reused, 0)
})

test('线程复核只采用本轮有效摘要，未登记文件逐个读取，替换文件后阻断', async t => {
  const { verify, build, content } = await scanFixture(t)
  for (let i = 0; i < 64; i++) await write(path.join(path.dirname(content), i + '.lua'), 'return ' + i)
  const scan = new ScanDigests(1)
  await verify(scan)
  const result = await build(scan)
  const fresh = await build()
  assert.equal(result.catalogDigest, fresh.catalogDigest)
  assert.deepEqual(result.mods, fresh.mods)
  assert.deepEqual(scan.threaded, { verified: 1, catalog: 1, fallbacks: 0 })
  assert(result.methodology.some(line => line.includes('无可复用摘要') && line.includes('65 个')))
  assert.deepEqual(scan.summary(), { reused: 1, bytes: 3 })
  assert.equal(scan.pending, 0)
  const next = new ScanDigests(1)
  await verify(next)
  const before = await fs.stat(content)
  await fs.rename(content, content + '.old')
  await write(content, 'new')
  await fs.utimes(content, before.atime, before.mtime)
  await assert.rejects(build(next), /MOD 文件发生变化/)
  assert.equal(next.threaded.catalog, 0)
  assert.equal(next.threaded.fallbacks, 0)
})

test('多个小 MOD 共享线程池时顺序、摘要和未登记文件与逐项扫描相同', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-many-small-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const modsRoot = path.join(root, 'mods')
  const manifest = path.join(root, 'mods.csv')
  const lines = ['"RelativePath","Length","SHA256"']
  for (let i = 0; i < 12; i++) {
    const dir = 'Small-' + i + '/42/'
    await write(path.join(modsRoot, dir, 'mod.info'), 'id=Small' + i + '\n')
    const data = 'value-' + i
    await write(path.join(modsRoot, dir, 'script.txt'), data)
    lines.push('"' + dir + 'script.txt","' + data.length + '","' + createHash('sha256').update(data).digest('hex') + '"')
  }
  await write(manifest, lines.join('\n') + '\n')
  const mods = await discoverLocalMods(modsRoot, identity.version)
  const build = (scan?: ScanDigests) => buildModCatalog({
    game: identity, mods, catalogPath: path.join(root, 'catalog.json'), source: 'Frozen', sourceLabel: 'test', scan
  })
  const scan = new ScanDigests(2)
  assert.equal((await verifyRoot(modsRoot, manifest, scan)).checked, 12)
  const result = await build(scan)
  const fresh = await build()
  assert.deepEqual(result.mods, fresh.mods)
  assert.equal(result.catalogDigest, fresh.catalogDigest)
  assert.deepEqual(scan.threaded, { verified: 12, catalog: 12, fallbacks: 0 })
  assert.equal(scan.summary().reused, 12)
  assert.equal(scan.pending, 0)
})

test('清单按原始字节核对，发现后被替换的未登记 mod.info 不能沿用旧 ID', async t => {
  const { verify, build, content } = await scanFixture(t)
  const scan = new ScanDigests()
  await verify(scan)
  const manifest = path.join(path.dirname(content), 'mod.info')
  const before = await fs.stat(manifest)
  await write(manifest, 'id=Simple\n')
  await fs.utimes(manifest, before.atime, before.mtime)
  await assert.rejects(build(scan), /mod.info 已变化/)
})

test('发现后版本层新增同内容 mod.info 也不能沿用 common 清单来源', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-catalog-layer-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await write(path.join(root, 'Sample', 'common', 'mod.info'), 'id=Sample')
  await write(path.join(root, 'Sample', '42', 'file.txt'), 'test')
  const mods = await discoverLocalMods(root, identity.version)
  await write(path.join(root, 'Sample', '42', 'mod.info'), 'id=Sample')
  await assert.rejects(buildModCatalog({
    game: identity, mods, catalogPath: path.join(root, 'catalog.json'), source: 'Frozen', sourceLabel: 'test', scan: new ScanDigests()
  }), /来源层已变化/)
})

test('线程池逐文件读取未登记项，重新检查能发现大小相同且恢复时间戳的内容变化', async t => {
  const { verify, build, content } = await scanFixture(t)
  const folder = path.dirname(content)
  for (let i = 0; i < 64; i++) await write(path.join(folder, i + '.lua'), 'return ' + i)
  const file = path.join(folder, '0.lua')
  const before = await fs.stat(file)
  const first = new ScanDigests(1)
  await verify(first)
  const result = await build(first)
  const second = new ScanDigests(1)
  await verify(second)
  await write(file, 'return 1')
  await fs.utimes(file, before.atime, before.mtime)
  const update = await build(second)
  assert.notEqual(update.catalogDigest, result.catalogDigest)
  assert.deepEqual(update.mods, (await build()).mods)
})

test('校验后同长文件被替换并恢复时间戳，也不能复用原始摘要', async t => {
  const { verify, build, content } = await scanFixture(t)
  const scan = new ScanDigests()
  await verify(scan)
  const before = await fs.stat(content)
  await fs.rename(content, content + '.old')
  await write(content, 'new')
  await fs.utimes(content, before.atime, before.mtime)
  await assert.rejects(build(scan), /MOD 文件发生变化/)
  assert.equal(scan.summary().reused, 0)
})

test('兼容性使用本轮生效文件和摘要，保留覆盖层、未登记文件和同 ID 多来源', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-overlap-scan-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const modsRoot = path.join(root, 'mods')
  for (const source of ['A', 'B']) {
    await write(path.join(modsRoot, source, '42', 'mod.info'), 'id=Duplicate')
    await write(path.join(modsRoot, source, 'common', 'media', 'lua', 'item.lua'), 'common')
    await write(path.join(modsRoot, source, '42', 'media', 'lua', 'Item.lua'), source)
  }
  const mods = await discoverLocalMods(modsRoot, identity.version)
  const catalog = await buildModCatalog({ source: 'Frozen', sourceLabel: 'test', catalogPath: path.join(root, 'unused.json'), game: identity, mods })
  const first = catalog.mods[0]
  const mod = mods.find(m => m.record.rootPath === first.rootPath)!
  const fresh = await compatibilityFiles(mod)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].sourcePath, path.join(first.rootPath, '42', 'media', 'lua', 'Item.lua'))
  assert.deepEqual(await compatibilityFiles(mod, catalog.mods[1]), fresh)
  const partial = { ...first, content: { ...first.content, unreadable: [{ path: 'missing', error: 'fixture' }] } }
  assert.deepEqual(await compatibilityFiles(mod, partial), fresh)
  const readdir = t.mock.method(fs, 'readdir', () => { throw new Error('目录已完成扫描') })
  const files = await compatibilityFiles(mod, first)
  assert.equal(readdir.mock.callCount(), 0)
  readdir.mock.restore()
  assert.equal(files.length, 1)
  assert.equal(files[0].sourcePath, fresh[0].sourcePath)
  assert.equal(files[0].relativePath, 'media/lua/Item.lua')
  assert.equal(files[0].sha256, createHash('sha256').update(path.basename(first.rootPath)).digest('hex').toUpperCase())
})

test('首次完整性检查通过后撤销读取权限，目录不采用缓存结果', async t => {
  const { verify, build, content } = await scanFixture(t)
  const scan = new ScanDigests()
  await verify(scan)
  const open = fs.open
  t.mock.method(fs, 'open', async (file: string, flags: number) => {
    if (file === content) throw Object.assign(new Error('fixture'), { code: 'EACCES' })
    return open(file, flags)
  })
  await assert.rejects(build(scan), /MOD 文件发生变化/)
  assert.equal(scan.summary().reused, 0)
  const result = await build()
  assert.equal(result.completeness, 'partial')
  assert.equal(result.summary.unreadable, 1)
})

test('校验后复核期间文件被更换，不能通过重试掩盖变化', async t => {
  const { verify, build, content } = await scanFixture(t)
  const scan = new ScanDigests()
  await verify(scan)
  const lstat = fs.lstat
  let replaced = false
  t.mock.method(fs, 'lstat', async (file: string, options: { bigint: true }) => {
    if (file === content && !replaced) {
      replaced = true
      await fs.rename(content, content + '.old')
      await write(content, 'new')
    }
    return lstat(file, options)
  })
  await assert.rejects(build(scan), /MOD 文件发生变化/)
  assert.equal(replaced, true)
})

test('统一数据库记录 B42 生效层、文件哈希、二进制和依赖索引', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-catalog-'))
  try {
    const modsRoot = path.join(root, 'mods')
    const versioned = path.join(modsRoot, 'WS111__Versioned')
    await write(path.join(versioned, 'common', 'media', 'lua', 'shared.lua'), 'return "common"')
    await write(path.join(versioned, '42.22', 'media', 'lua', 'shared.lua'), 'return "selected"')
    await writeJar(path.join(versioned, '42.22', 'lib', 'example.jar'))
    await write(path.join(versioned, '42.22', 'classes', 'Example.class'), Buffer.from([0xca, 0xfe, 0xba, 0xbe]))
    await write(path.join(versioned, '42.22', 'native', 'helper.dll'), Buffer.from([0x4d, 0x5a]))
    await write(path.join(versioned, '42.22', 'mod.info'), [
      'name=Versioned Catalog Fixture',
      'id=Catalog.Example',
      'require=Catalog.Base',
      'loadModAfter=Catalog.Base'
    ].join('\n'))
    await write(path.join(modsRoot, 'Base', 'common', 'mod.info'), 'name=Base\nid=Catalog.Base')
    await write(path.join(modsRoot, 'Base', 'common', 'media', 'scripts', 'items.txt'), 'module Base {}')

    const mods = await discoverLocalMods(modsRoot, identity.version)
    for (const mod of mods) mod.record.active = true
    const catalogPath = path.join(root, 'reports', 'mod-catalog.json')
    const first = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath, game: identity, mods })
    const versionedEntry = first.mods.find((mod) => mod.modId === 'Catalog.Example')
    assert(versionedEntry)
    assert.equal(first.completeness, 'complete')
    assert.equal(versionedEntry.version.selected, '42.22')
    assert.equal(versionedEntry.content.layerOverrides.some((entry) => entry.relativePath === 'media/lua/shared.lua'), true)
    assert.deepEqual(versionedEntry.content.jars, ['lib/example.jar'])
    assert.deepEqual(versionedEntry.content.classes, ['classes/Example.class'])
    assert.deepEqual(versionedEntry.content.nativeBinaries, ['native/helper.dll'])
    assert.equal(versionedEntry.content.files.find((file) => file.relativePath === 'media/lua/shared.lua')?.sourcePath, path.join(versioned, '42.22', 'media', 'lua', 'shared.lua'))
    assert.equal(versionedEntry.content.files.every((file) => /^[A-F0-9]{64}$/.test(file.sha256)), true)
    assert.deepEqual(first.indexes.byModId['Catalog.Example'], [versionedEntry.catalogId])
    assert.deepEqual(first.indexes.requiredBy['Catalog.Base'], [versionedEntry.catalogId])
    assert.equal(first.summary.jars, 1)
    assert.equal(first.summary.javaArchivesAnalyzed, 1)
    assert.equal(first.summary.javaArchiveErrors, 0)
    assert.equal(first.summary.classes, 1)
    assert.equal(first.summary.nativeBinaries, 1)

    await persistModCatalog(first)
    const persisted = JSON.parse(await fs.readFile(catalogPath, 'utf8')) as typeof first
    assert.equal(persisted.catalogDigest, first.catalogDigest)
    const second = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath, game: identity, mods })
    assert.equal(second.catalogDigest, first.catalogDigest, 'Unchanged content must produce a stable logical digest.')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('相同大小和修改时间不能掩盖内容变化', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-catalog-content-'))
  try {
    const modsRoot = path.join(root, 'mods')
    const contentPath = path.join(modsRoot, 'Example', 'media', 'lua', 'value.lua')
    await write(path.join(modsRoot, 'Example', 'mod.info'), 'name=Example\nid=Catalog.SameMetadata')
    await write(contentPath, 'alpha')
    const original = await fs.stat(contentPath)
    const mods = await discoverLocalMods(modsRoot, identity.version)
    const first = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath: path.join(root, 'catalog.json'), game: identity, mods })
    await write(contentPath, 'bravo')
    await fs.utimes(contentPath, original.atime, original.mtime)
    const second = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath: path.join(root, 'catalog.json'), game: identity, mods })
    assert.notEqual(second.catalogDigest, first.catalogDigest)
    assert.notEqual(second.mods[0].content.contentDigest, first.mods[0].content.contentDigest)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('重复 Mod ID 在索引中保留全部来源而不是覆盖', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-catalog-duplicate-'))
  try {
    const modsRoot = path.join(root, 'mods')
    await write(path.join(modsRoot, 'A', 'common', 'mod.info'), 'name=A\nid=Catalog.Duplicate')
    await write(path.join(modsRoot, 'B', 'common', 'mod.info'), 'name=B\nid=Catalog.Duplicate')
    const mods = await discoverLocalMods(modsRoot, identity.version)
    const catalog = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath: path.join(root, 'catalog.json'), game: identity, mods })
    assert.equal(catalog.indexes.byModId['Catalog.Duplicate'].length, 2)
    assert.equal(catalog.summary.duplicateModIds, 1)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('MOD 根目录联接不会把文件扫描带到目录外', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-mod-catalog-link-'))
  try {
    const modsRoot = path.join(root, 'mods')
    const outside = path.join(root, 'outside-mod')
    await write(path.join(outside, 'mod.info'), 'name=Linked\nid=Catalog.Linked')
    await write(path.join(outside, 'media', 'lua', 'outside.lua'), 'return true')
    await fs.mkdir(modsRoot, { recursive: true })
    try {
      await fs.symlink(outside, path.join(modsRoot, 'Linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      context.skip(`当前环境不能创建测试目录联接：${(error as NodeJS.ErrnoException).code ?? 'unknown'}`)
      return
    }
    const mods = await discoverLocalMods(modsRoot, identity.version)
    const catalog = await buildModCatalog({ source: 'Frozen', sourceLabel: 'fixture', catalogPath: path.join(root, 'catalog.json'), game: identity, mods })
    assert.equal(catalog.completeness, 'partial')
    assert.equal(catalog.summary.skippedLinks, 1)
    assert.equal(catalog.mods[0].content.files.length, 0)
    assert.equal(catalog.mods[0].content.skippedLinks[0], path.join(modsRoot, 'Linked'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
