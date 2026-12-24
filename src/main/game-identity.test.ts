import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { ZipFile } from 'yazl'
import { readGameIdentity } from './game-identity'
import { verifyRoot } from './integrity-verify'
import { ScanDigests } from './scan-digests'

const fixture = import(new URL('../../scripts/fixture-identity.mjs', import.meta.url).href) as Promise<{
  fixtureIdentity(): Promise<Buffer>
}>
const jarName = 'projectzomboid.jar'
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').toUpperCase()

async function setup(t: TestContext, data: Buffer) {
  const temp = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp, 'vault-identity-'))
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temp)
    assert.ok(path.basename(root).startsWith('vault-identity-'))
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 })
  })
  const game = path.join(root, 'game')
  const jar = path.join(game, jarName)
  const manifest = path.join(root, 'game.sha256.csv')
  await fs.mkdir(game)
  await fs.writeFile(jar, data)
  await fs.utimes(jar, 1000, 1000)
  await fs.writeFile(path.join(root, 'version.txt'), '42.21.0')
  await fs.writeFile(manifest, '"RelativePath","Length","SHA256"\n"' + jarName + '","' + data.length + '","' + hash(data) + '"\n')
  const verify = async (threshold = Infinity) => {
    const scan = new ScanDigests(threshold)
    const result = await verifyRoot(game, manifest, scan, 'game')
    assert.equal(result.checked, 1)
    assert.deepEqual(result.unreadable, [])
    assert.equal(scan.has(jar), true)
    return scan
  }
  return { game, root, jar, verify }
}

test('游戏核心只复用本轮真实校验过的摘要，常规与线程路径均按需读取跨页目录', async t => {
  // Repack the fixture's sole compressed class as a stored entry after a
  // large unrelated asset and more than one page of central directory data.
  const original = await (await fixture).fixtureIdentity()
  assert.equal(original.readUInt16LE(8), 8)
  const core = inflateRawSync(original.subarray(30 + original.readUInt16LE(26) + original.readUInt16LE(28)))
  const zip = new ZipFile()
  zip.addBuffer(Buffer.alloc(3 * 1024 * 1024), 'asset.bin', { compress: false })
  for (let i = 0; i < 620; i++) zip.addBuffer(Buffer.alloc(0), String(i) + 'x'.repeat(900), { compress: false })
  zip.addBuffer(core, 'zombie/core/Core.class', { compress: false })
  zip.end({ comment: 'fixture', forceZip64Format: false })
  const bytes = await buffer(zip.outputStream)
  const { game, root, verify } = await setup(t, bytes)
  const direct = await readGameIdentity(game, '1', root)
  assert.equal(direct.status, 'verified')
  assert.equal(direct.jarSha256, hash(bytes))
  for (const threshold of [Infinity, 1]) {
    const scan = await verify(threshold)
    assert.equal(scan.threaded.verified, threshold === 1 ? 1 : 0)
    const reads: number[] = []
    const inspection = { scan, onReuse: (read: number) => { reads.push(read) } }
    assert.deepEqual(await readGameIdentity(game, '1', root, inspection), direct)
    assert.equal(scan.pending, 0)
    assert.deepEqual(await readGameIdentity(game, '1', root, inspection), direct)
    assert.equal(reads.length, 1)
    assert.ok(reads[0] > 0 && reads[0] < bytes.length / 3)
  }
})

test('小型压缩游戏核心可以复核，文件被替换或删除时拒绝使用旧摘要或版本缓存', async t => {
  const bytes = await (await fixture).fixtureIdentity()
  const { game, root, jar, verify } = await setup(t, bytes)
  const direct = await readGameIdentity(game, '1', root)
  assert.equal(direct.status, 'verified')
  assert.deepEqual(await readGameIdentity(game, '1', root, { scan: await verify() }), direct)
  const changed = await verify()
  const missing = await verify()
  const replacement = Buffer.from(bytes)
  replacement[10] ^= 1
  await fs.rename(jar, path.join(root, 'previous.jar'))
  await fs.writeFile(jar, replacement)
  await fs.utimes(jar, 1000, 1000)
  await assert.rejects(readGameIdentity(game, '1', root, { scan: changed }), /游戏核心无法复核/)
  assert.throws(() => changed.assertStable())
  assert.equal((await readGameIdentity(game, '1', root, { scan: new ScanDigests() })).jarSha256, hash(replacement))
  await fs.unlink(jar)
  await assert.rejects(readGameIdentity(game, '1', root, { scan: missing }), /游戏核心无法复核/)
  assert.equal((await readGameIdentity(game, '1', root)).status, 'cache-only')
})
