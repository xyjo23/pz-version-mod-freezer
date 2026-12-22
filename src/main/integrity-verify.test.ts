import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MissingManifest, parseManifest, UnsafeIntegrityPath, verifyRoot } from './integrity-verify'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const header = '\uFEFF"RelativePath","Length","SHA256"\r\n'
const row = (file: string, data = 'ok') => '"' + file + '","' + Buffer.byteLength(data) + '","' + hash(data) + '"\r\n'

async function setup(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-verify-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.ok(path.basename(base).startsWith('vault-verify-'))
    await fs.rm(base, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = path.join(base, 'game')
  const manifest = path.join(base, 'game.sha256.csv')
  await fs.mkdir(root)
  const write = async (name: string, data = 'ok') => {
    const file = path.join(root, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
    return file
  }
  return { root, base, manifest, write, verify: () => verifyRoot(root, manifest) }
}

test('完整基线接受 BOM 和两种分隔符，拒绝缺失、错误标题、重复路径及越界', async t => {
  const { manifest } = await setup(t)
  await assert.rejects(parseManifest(manifest), MissingManifest)
  await fs.writeFile(manifest, header + row('media/中文.txt'))
  assert.deepEqual((await parseManifest(manifest)).rows, [
    { relativePath: path.join('media', '中文.txt'), bytes: 2, sha256: hash('ok').toUpperCase() }
  ])
  for (const invalid of ['bad\n' + row('a'), header + 'broken', header + row('A/b') + row('a\\B'),
    header + row('a').replace('"2"', '"9007199254740992"')]) {
    await fs.writeFile(manifest, invalid)
    await assert.rejects(parseManifest(manifest))
  }
  for (const name of ['../other', 'a/../other', 'drive:C', 'C:\\other', '/other', '\\\\server\\a', 'a//b',
    'a/./b', 'a\\..\\b', 'a/CON.txt', 'a/a. ', 'a/file:stream']) {
    await fs.writeFile(manifest, header + row(name))
    await assert.rejects(parseManifest(manifest), UnsafeIntegrityPath)
  }
})

test('工作数量有界，长任务不阻塞下一轮，三类异常均按清单顺序汇总', async t => {
  const { root, manifest, write, verify } = await setup(t)
  const files = Array.from({ length: 27 }, (_, index) => 'f' + index)
  await fs.writeFile(manifest, header + files.map(name => row(name)).join(''))
  for (const name of files.filter((_, i) => i % 3 !== 2)) await write(name, 'no')
  await write('extra-z')
  await write('extra-a')
  const open = fs.open
  let count = 0, peak = 0, started = 0, firstReleasedAt = 0
  t.mock.method(fs, 'open', async (file: string, flags: number) => {
    if (path.dirname(file) !== root) return open(file, flags)
    peak = Math.max(peak, ++count)
    started++
    const id = Number(path.basename(file).slice(1))
    try {
      if (id === 0) {
        for (let i = 0; i < 100 && started <= 8; i++) await delay(10)
        firstReleasedAt = started
      } else await delay(2)
      if (id % 3 === 1) throw Object.assign(new Error('fixture'), { code: 'EACCES' })
      return await open(file, flags)
    } finally { count-- }
  })
  const result = await verify()
  assert.equal(peak, 8)
  assert.ok(firstReleasedAt > peak)
  assert.equal(started, 18)
  assert.deepEqual(result, {
    checked: files.length,
    changed: files.filter((_, i) => i % 3 === 0),
    unreadable: files.filter((_, i) => i % 3 === 1),
    missing: files.filter((_, i) => i % 3 === 2),
    added: ['extra-a', 'extra-z']
  })
})

test('去重硬链接按实际字节重算 SHA-256，同长且恢复时间戳的变化仍会阻断', async t => {
  const { base, root, manifest, write, verify } = await setup(t)
  const large = 'a'.repeat(1024 * 1024 + 1)
  const file = await write('core.jar', large)
  const other = path.join(base, 'pool-object')
  await fs.link(file, other)
  await write('media/zero', '')
  await fs.writeFile(manifest, header + row('core.jar', large) + row('media\\zero', ''))
  const before = await fs.stat(file)
  assert.deepEqual(await verify(), { checked: 2, changed: [], added: [], unreadable: [], missing: [] })
  await fs.writeFile(other, large.slice(0, -1) + 'b')
  await fs.utimes(file, before.atime, before.mtime)
  assert.deepEqual((await verify()).changed, ['core.jar'])
  await fs.rename(root, path.join(base, 'moved'))
  assert.deepEqual((await verify()).missing, ['core.jar', path.join('media', 'zero')])
})

test('拒绝清单硬链接、目录联接和新增的未登记联接，不遍历指向的内容', async t => {
  const { root, base, manifest, verify } = await setup(t)
  const outside = path.join(base, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'hidden.txt'), 'ok')
  await fs.writeFile(manifest, header + row('nested/hidden.txt'))
  const alias = path.join(base, 'alias.csv')
  await fs.link(manifest, alias)
  await assert.rejects(verify(), UnsafeIntegrityPath)
  await fs.unlink(alias)
  const linked = path.join(root, 'nested')
  await fs.symlink(outside, linked, 'junction')
  await assert.rejects(verify(), UnsafeIntegrityPath)
  await assert.rejects(verifyRoot(linked, manifest), UnsafeIntegrityPath)
  await fs.writeFile(manifest, header)
  await assert.rejects(verify(), UnsafeIntegrityPath)
})

test('读取中移入的新文件仍列入新增项，目录变化不会沿用旧扫描结论', async t => {
  const { root, manifest, write, verify } = await setup(t)
  const file = await write('a')
  await fs.writeFile(manifest, header + row('a'))
  const open = fs.open
  t.mock.method(fs, 'open', async (name: string, flags: number) => {
    if (name === file) await fs.writeFile(path.join(root, 'new.bin'), 'new')
    return open(name, flags)
  })
  assert.deepEqual((await verify()).added, ['new.bin'])
})

test('开始计算后清单被更换，拒绝以旧基线报告通过', async t => {
  const { manifest, write, verify } = await setup(t)
  const file = await write('a')
  await fs.writeFile(manifest, header + row('a'))
  const open = fs.open
  t.mock.method(fs, 'open', async (name: string, flags: number) => {
    if (name === file) await fs.writeFile(manifest, header)
    return open(name, flags)
  })
  await assert.rejects(verify(), UnsafeIntegrityPath)
})
