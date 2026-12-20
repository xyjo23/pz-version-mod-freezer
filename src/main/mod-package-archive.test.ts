import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { ZipFile } from 'yazl'

import { withPackage } from './mod-package-archive'

type Item = [name: string, data?: string | Buffer, mode?: number, compress?: boolean]
const manifest: Item = ['demo/mod.info', 'id=Demo\nname=Demo\n']
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').toUpperCase()

async function zip(...entries: Item[]) {
  const archive = new ZipFile()
  for (const [name, data = '', mode = 0o100644, compress = false] of entries) {
    if (name.endsWith('/')) archive.addEmptyDirectory(name)
    else archive.addBuffer(Buffer.from(data), name, { mode, compress })
  }
  archive.end()
  return buffer(archive.outputStream)
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-archive-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('pz-archive-'))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const base = path.join(root, 'staging')
  const file = path.join(root, 'download.zip')
  await fs.mkdir(base)
  async function clean() {
    assert.deepEqual(await fs.readdir(base), [])
    assert.deepEqual((await fs.readdir(root)).sort(), ['download.zip', 'staging'])
  }
  async function reject(bytes: Buffer, error: RegExp, expected = digest(bytes)) {
    await fs.writeFile(file, bytes)
    let called = false
    await assert.rejects(withPackage(base, file, expected, async () => { called = true }), error)
    assert.equal(called, false)
    await clean()
  }
  return { file, base, clean, reject }
}

test('dependency metadata mode retains version folders and rejects executable or changed ZIPs without extracting code', async t => {
  const { file, base, clean } = await fixture(t)
  const bytes = await zip(manifest, ['demo/42/media/lua/main.lua', '-- withheld'])
  await fs.writeFile(file, bytes)
  await withPackage(base, file, digest(bytes), async root => {
    assert.deepEqual(await fs.readdir(path.join(root, 'mod-0', '42')), [])
    assert.ok((await fs.stat(path.join(root, 'mod-0', 'mod.info'))).isFile())
  }, 'metadata')
  await clean()
  const bad = await zip(manifest, ['demo/payload.exe', 'no'])
  await fs.writeFile(file, bad)
  await assert.rejects(withPackage(base, file, digest(bad), async () => {}, 'metadata'), /可执行/)
  await assert.rejects(withPackage(base, file, digest(bytes), async () => {}, 'metadata'), /替换/)
  await clean()
})

test('inspects only independent MOD roots, groups build variants, and removes temporary files', async t => {
  const { file, base, clean } = await fixture(t)
  const bytes = await zip(
    ['repo/README.md', 'outside'],
    ['repo/123456789/A/'],
    ['repo/123456789/A/42/mod.info', 'id=First'],
    ['repo/123456789/A/42.12/mod.info', 'id=First'],
    ['repo/123456789/A/common/media/lua/main.LUA', 'return true', undefined, true],
    ['repo/B/mod.info', 'id=Second'],
    ['repo/B/media/lua/中文.lua', 'return false'],
    ['repo/B/empty.txt']
  )
  await fs.writeFile(file, bytes)
  const result = await withPackage(base, file, digest(bytes), async (dir, count) => {
    assert.equal(path.dirname(dir), base)
    assert.deepEqual((await fs.readdir(dir)).sort(), ['mod-0', 'mod-1'])
    const read = (name: string) => fs.readFile(path.join(dir, name), 'utf8')
    assert.equal(await read('mod-0/42/mod.info'), 'id=First')
    assert.equal(await read('mod-0/42.12/mod.info'), 'id=First')
    assert.equal(await read('mod-0/common/media/lua/main.LUA'), 'return true')
    assert.equal(await read('mod-1/mod.info'), 'id=Second')
    assert.equal(await read('mod-1/media/lua/中文.lua'), 'return false')
    assert.equal(await read('mod-1/empty.txt'), '')
    return count
  })
  assert.equal(result, 2)
  assert.deepEqual(await fs.readFile(file), bytes)
  await clean()
})

test('removes staging even when downstream preview rejects a valid root-level MOD', async t => {
  const { file, base, clean } = await fixture(t)
  const bytes = await zip(['mod.info', 'id=Demo'])
  await fs.writeFile(file, bytes)
  await assert.rejects(withPackage(base, file, digest(bytes), async dir => {
    assert.equal(await fs.readFile(path.join(dir, 'mod-0/mod.info'), 'utf8'), 'id=Demo')
    throw new Error('preview cancelled')
  }), /preview cancelled/)
  await clean()
})

test('rejects both a mismatched package digest and bad entry CRC under a matching digest', async t => {
  const { reject } = await fixture(t)
  const bytes = await zip(manifest, ['demo/media/file.txt', 'sample payload'])
  await reject(bytes, /已被替换/, digest(Buffer.from('different package')))
  const offset = bytes.indexOf('sample payload')
  assert.ok(offset >= 0)
  bytes[offset] ^= 1
  await reject(bytes, /数据校验失败/)
})

test('rejects traversal and absolute or Windows-specific paths before inspection', async t => {
  const { reject } = await fixture(t)
  // yazl refuses unsafe names. Replace both copies in-place without changing ZIP offsets.
  for (const name of ['demo/../bad.lua', '/demo/bad.lua', 'C:/demo/bad.lua', 'demo\\bad.lua']) {
    const placeholder = 'x'.repeat(name.length)
    const bytes = await zip(manifest, [placeholder])
    const local = bytes.indexOf(placeholder)
    const central = bytes.lastIndexOf(placeholder)
    assert.ok(local >= 0 && central > local)
    bytes.write(name, local)
    bytes.write(name, central)
    await reject(bytes, /invalid relative path|absolute path|invalid characters|无效的 MOD 文件名/i)
  }
  for (const name of ['demo/nul.txt', 'demo/a.txt:alt', 'demo/folder./file', 'demo/space /file']) {
    await reject(await zip(manifest, [name]), /无效的 MOD 文件名/)
  }
})

test('blocks case and Unicode aliases, duplicate entries, and file/directory collisions in either order', async t => {
  const { reject } = await fixture(t)
  for (const names of [
    ['demo/MOD.INFO'], ['demo/mod.info'], ['Demo/b.txt'],
    ['demo/é.txt', 'demo/e\u0301.txt'],
    ['demo/media', 'demo/media/a.txt'], ['demo/media/a.txt', 'demo/media']
  ]) {
    await reject(await zip(manifest, ...names.map((n): Item => [n])), /重名|大小写/)
  }
})

test('blocks executables, nested archives, misleading names, symlinks and special files', async t => {
  const { reject } = await fixture(t)
  for (const name of ['demo/a.DlL', 'demo/a.bat', 'demo/readme.jar', 'demo/sub.ZIP', 'external.7z', 'demo/a\u202etxt']) {
    await reject(await zip(manifest, [name]), /可执行内容|嵌套包|不支持的文件名/)
  }
  for (const mode of [0o120777, 0o010644]) {
    await reject(await zip(manifest, ['demo/link', 'mod.info', mode]), /链接|特殊文件/)
  }
  const bytes = await zip(manifest)
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.ok(central > 0)
  const attributes = central + 38
  bytes.writeUInt16LE(bytes.readUInt16LE(attributes) | 0x400, attributes) // FILE_ATTRIBUTE_REPARSE_POINT
  await reject(bytes, /重解析点/)
})

test('refuses a hard-linked archive even when the digest matches', async t => {
  const { file, base, clean } = await fixture(t)
  const bytes = await zip(manifest)
  await fs.writeFile(file, bytes)
  const linked = file + '.copy'
  await fs.link(file, linked)
  await assert.rejects(withPackage(base, linked, digest(bytes), async () => assert.fail('unexpected preview')), /已被替换/)
  assert.deepEqual(await fs.readFile(file), bytes)
  await fs.unlink(linked)
  await clean()
})

test('rejects invalid ZIP, missing manifest, nested MOD roots and excessive directory depth', async t => {
  const { reject } = await fixture(t)
  await reject(Buffer.from('not a ZIP'), /zip|central directory/i)
  await reject(await zip(['demo/README.md']), /未找到 mod.info/)
  await reject(await zip(manifest, ['demo/child/42/mod.info']), /嵌套的 MOD 根目录/)
  await reject(await zip(manifest, ['demo/' + 'a/'.repeat(32) + 'name']), /目录过深/)
})

test('rejects oversized metadata and extreme compression ratios without unpacking', async t => {
  const { reject } = await fixture(t)
  await reject(await zip(['mod.info', Buffer.alloc(1024 ** 2 + 1), undefined, true]), /mod.info 过大/)
  await reject(await zip(manifest, ['demo/data.txt', Buffer.alloc(5 * 1024 ** 2), undefined, true]), /压缩率异常/)
})
