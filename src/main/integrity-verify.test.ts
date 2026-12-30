import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { InterruptedVerification, MissingManifest, parseManifest, UnsafeIntegrityPath, verifyRoot } from './integrity-verify'
import { ScanDigests } from './scan-digests'
import { batchEnd, scanConcurrency, ScanPool } from './scan-pool'
import { assertScanDrained, isScanDraining, watchScan } from './scan-activity'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const header = '\uFEFF"RelativePath","Length","SHA256"\r\n'
const row = (file: string, data = 'ok') => '"' + file + '","' + Buffer.byteLength(data) + '","' + hash(data) + '"\r\n'

test('有界并发与按字节分批不会跳过大文件、空文件或最后一组', () => {
  assert.deepEqual([2, 8, 12, 16, 64].map(scanConcurrency), [4, 6, 9, 12, 12])
  assert.equal(batchEnd(0, 64, undefined, 8), 8)
  assert.equal(batchEnd(8, 64, undefined, 8), 15)
  assert.equal(batchEnd(63, 64, undefined, 8), 64)
  const sizes = [1, 2, 10, 1, 7, 30, ...Array(34).fill(0)].map(n => n * 1024 * 1024)
  const groups: number[] = []
  for (let i = 0; i < sizes.length;) {
    const end = batchEnd(i, sizes.length, sizes)
    assert(end > i)
    groups.push(end - i)
    i = end
  }
  assert.deepEqual(groups, [2, 1, 2, 1, 32, 2])
})

test('仅保存本轮校验通过的根级游戏 JAR，常规和线程路径均保留新鲜摘要', async t => {
  const { root, manifest, write } = await setup(t)
  const jar = await write('projectzomboid.jar')
  const other = await write('media/projectzomboid.jar')
  await fs.writeFile(manifest, header + row('projectzomboid.jar') + row('media/projectzomboid.jar'))
  for (const threshold of [Infinity, 1]) {
    await fs.writeFile(jar, 'ok')
    const scan = new ScanDigests(threshold)
    await verifyRoot(root, manifest, scan, 'game')
    assert(scan.has(jar))
    assert(!scan.has(other))
    assert.match(scan.timings[0], /逐文件校验/)
    if (threshold === 1) assert.match(scan.timings[1], /共读取 4 字节/)
    const next = new ScanDigests(threshold)
    await fs.writeFile(jar, 'no')
    assert.deepEqual((await verifyRoot(root, manifest, next, 'game')).changed, ['projectzomboid.jar'])
    assert.equal(next.pending, 0)
  }
})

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

test('本轮游戏覆盖索引只使用最终实际目录，未登记和缺失项不按清单推断', async t => {
  const { root, manifest, write } = await setup(t)
  const file = await write('media/tracked.lua')
  await fs.writeFile(manifest, header + row('media/tracked.lua') + row('missing.lua'))
  const open = fs.open
  t.mock.method(fs, 'open', async (name: string, flags: number) => {
    if (name === file) await write('media/New.lua')
    return open(name, flags)
  })
  const scan = new ScanDigests()
  const result = await verifyRoot(root, manifest, scan, 'game')
  assert.deepEqual(result.added, [path.join('media', 'New.lua')])
  assert.deepEqual(result.missing, ['missing.lua'])
  assert.equal(scan.has(file), false)
  assert.equal(scan.gameContains(root, 'media/tracked.lua'), true)
  assert.equal(scan.gameContains(root, 'media/New.lua'), true)
  assert.equal(scan.gameContains(root, path.join('media', 'new.lua')), process.platform === 'win32')
  assert.equal(scan.gameContains(root, 'missing.lua'), false)
  assert.equal(scan.gameContains(root + '-other', 'media/New.lua'), undefined)
  assert.equal(new ScanDigests().gameContains(root, 'media/New.lua'), undefined)
})

test('两次目录遍历均限制并发并检查最后一批目录', async t => {
  const { root, manifest, write, verify } = await setup(t)
  const names = Array.from({ length: 11 }, (_, i) => 'dir' + i + '/sub/mod.lua')
  await fs.writeFile(manifest, header + names.map(name => row(name)).join(''))
  for (const name of names) await write(name)
  const readdir = fs.readdir
  let inFlight = 0, peak = 0, visits = 0
  t.mock.method(fs, 'readdir', async (name: string, options: { withFileTypes: true }) => {
    if (!name.startsWith(root)) return readdir(name, options)
    peak = Math.max(peak, ++inFlight)
    visits++
    try {
      await delay(1)
      return await readdir(name, options)
    } finally { inFlight-- }
  })
  assert.deepEqual(await verify(), { checked: names.length, missing: [], changed: [], unreadable: [], added: [] })
  assert.equal(peak, 4)
  assert.equal(visits, (1 + names.length * 2) * 2)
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

test('线程校验与常规模式按同一顺序汇总，跨批读取和同长硬链接修改都逐字节检查', async t => {
  const { root, manifest, base, write, verify } = await setup(t)
  const large = 'a'.repeat(1024 * 1024 + 1)
  const file = await write('core.jar', large)
  const alias = path.join(base, 'alias')
  await fs.link(file, alias)
  const before = await fs.stat(file)
  const names = Array.from({ length: 66 }, (_, i) => '中文/' + i + '.lua')
  await write('empty', '')
  await write('extra')
  for (const [i, name] of names.entries()) await write(name, i % 13 ? 'ok' : 'no')
  await fs.writeFile(manifest, header + row('core.jar', large) + row('empty', '') + row('missing') + names.map(name => row(name)).join(''))
  const scan = new ScanDigests(1)
  const result = await verifyRoot(root, manifest, scan)
  assert.deepEqual(result, await verify())
  assert.deepEqual(scan.threaded, { verified: names.length + 2, catalog: 0, fallbacks: 0 })
  assert.equal(scan.pending, scan.threaded.verified - result.changed.length)
  assert.equal(scan.has(file), true)
  assert.equal(scan.has(path.join(root, names[0])), false)
  await fs.writeFile(alias, large.slice(0, -1) + 'b')
  await fs.utimes(file, before.atime, before.mtime)
  const next = new ScanDigests(1)
  assert.deepEqual((await verifyRoot(root, manifest, next, 'game')).changed, ['core.jar', ...result.changed])
  assert.equal(next.threaded.verified, names.length + 2)
  assert.equal(next.pending, 0)
  assert.equal(next.gameContains(root, 'extra'), true)
})

test('线程不可启动时完整降级，处理文件时无响应、中断或批次异常则拒绝放行', { timeout: 10_000 }, async t => {
  const { root, base, manifest, write } = await setup(t)
  await write('test.lua', 'no')
  await fs.writeFile(manifest, header + row('test.lua'))
  const worker = path.join(base, 'worker.cjs')
  const open = ScanPool.open
  t.mock.method(ScanPool, 'open', (scan: ScanDigests) => open(scan, worker, 200))
  const fallback = new ScanDigests(1)
  assert.deepEqual((await verifyRoot(root, manifest, fallback)).changed, ['test.lua'])
  assert.deepEqual(fallback.threaded, { verified: 0, catalog: 0, fallbacks: 1 })
  for (const failure of ['undefined', 'process.exit(2)', 'parentPort.postMessage([])', 'parentPort.postMessage([""])']) {
    await fs.writeFile(worker, [
      "const { parentPort } = require('node:worker_threads')",
      'parentPort.on("message", ({files}) => files.length ? ' + failure + ' : parentPort.postMessage([]))'
    ].join('\n'))
    const scan = new ScanDigests(1)
    await assert.rejects(verifyRoot(root, manifest, scan), InterruptedVerification)
    assert.equal(scan.threaded.fallbacks, 0)
  }
})

test('线程返回等长批次也需逐项验证状态、八个版本字段和不同阶段所需的摘要', async t => {
  const { base } = await setup(t)
  const worker = path.join(base, 'bad-row.cjs')
  await fs.writeFile(worker, [
    "const { parentPort } = require('node:worker_threads')",
    'const version = {dev:1n, ino:2n, size:3n, mtimeNs:4n, ctimeNs:5n, birthtimeNs:6n, nlink:1n, mode:7n}',
    'const valid = {version, sha256:"a".repeat(64)}',
    'const cases = {status:"ok", empty:null, badType:{...valid, version:{...version, ino:2}},',
    '  short:{version, sha256:"a"}, hex:{version, sha256:"g".repeat(64)}, absent:{version, sha256:null}, valid}',
    'parentPort.on("message", ({files}) => parentPort.postMessage(files.map(id => cases[id])))'
  ].join('\n'))
  const pool = await ScanPool.open(new ScanDigests(1), worker)
  assert(pool)
  try {
    let accepted = 0
    for (const id of ['status', 'empty', 'badType', 'short', 'hex', 'absent', 'valid']) {
      const hashing = id !== 'valid'
      await assert.rejects(pool.run([hashing ? 'valid' : 'absent', id], hashing, () => { accepted++ }), /结果格式错误/)
    }
    assert.equal(accepted, 0)
  } finally { await pool.close() }
})

test('实际文件进度延长等待，关闭线程长时间未完成时检查仍能返回', { timeout: 6000 }, async t => {
  const { base } = await setup(t)
  const worker = path.join(base, 'slow.cjs')
  await fs.writeFile(worker, [
    "const { parentPort } = require('node:worker_threads')",
    'parentPort.on("message", ({files}) => {',
    '  if (!files.length) return parentPort.postMessage([])',
    '  let progress = 0',
    '  const timer = setInterval(() => {',
    '    if (++progress <= 4) return parentPort.postMessage(progress)',
    '    clearInterval(timer)',
    '    parentPort.postMessage(["missing"])',
    '  }, 100)',
    '})'
  ].join('\n'))
  const pool = await ScanPool.open(new ScanDigests(1), worker, 350)
  assert(pool)
  try {
    const results: unknown[] = []
    await pool.run(['slow'], true, (_, row) => results.push(row))
    assert.deepEqual(results, ['missing'])
    const terminate = Worker.prototype.terminate
    t.mock.method(Worker.prototype, 'terminate', function (this: Worker) {
      void terminate.call(this)
      return new Promise<number>(() => {})
    })
  } finally { await pool.close() }
})

test('并发目录中一组拒绝后不再交付迟到行，另一组继续且不重复', async t => {
  const { base } = await setup(t)
  const worker = path.join(base, 'timed.cjs')
  await fs.writeFile(worker, [
    "const { parentPort } = require('node:worker_threads')",
    'parentPort.on("message", ({files}) => {',
    '  const send = () => parentPort.postMessage(files.map(() => "missing"))',
    '  if (!files.length || files.includes("first")) send()',
    '  else setTimeout(send, 80)',
    '})'
  ].join('\n'))
  const pool = await ScanPool.open(new ScanDigests(1), worker)
  assert(pool)
  try {
    const valid = new Set<number>()
    let late = false, rejected = false
    const failure = assert.rejects(pool.run(['first', ...Array(29).fill('slow')], true, index => {
      if (!index) throw new Error('discard')
      if (rejected) late = true
    }), /discard/).then(() => { rejected = true })
    const other = pool.run(Array(24).fill('slow'), false, index => {
      assert(!valid.has(index))
      valid.add(index)
    })
    await Promise.all([failure, other])
    assert.equal(valid.size, 24)
    assert.equal(late, false)
  } finally { await pool.close() }
})

test('即使枚举完成后路径变成目录联接，线程也拒绝读取目标内容', async t => {
  const { base, root } = await setup(t)
  const outside = path.join(base, 'other')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'file'), 'content')
  const link = path.join(root, 'link')
  await fs.symlink(outside, link, 'junction')
  const pool = await ScanPool.open(new ScanDigests(1))
  assert(pool)
  try {
    const results: unknown[] = []
    await pool.run([path.join(link, 'file'), path.join(root, 'gone')], true, (index, result) => { results[index] = result })
    assert.deepEqual(results, ['unreadable', 'missing'])
  } finally { await pool.close() }
})

test('仅同轮启动检查复用线程，分项统计独立，确认时重读相同长度的已改文件', async t => {
  const { root, manifest, write } = await setup(t)
  const file = await write('sample')
  await fs.writeFile(manifest, header + row('sample'))
  const opens = t.mock.method(ScanPool, 'open')
  const closes = t.mock.method(ScanPool.prototype, 'close')
  const pass = () => watchScan(async () => {
    const scan = new ScanDigests(1)
    const first = await verifyRoot(root, manifest, scan, 'game')
    const second = await verifyRoot(root, manifest, scan)
    assert.deepEqual(first, second)
    assert.equal(scan.threaded.verified, 2)
    assert.match(scan.timings[1], /共读取 2 字节/)
    assert.match(scan.timings[3], /共读取 2 字节/)
    return second
  })
  assert.deepEqual((await pass()).changed, [])
  assert.equal(opens.mock.callCount(), 1)
  assert.equal(closes.mock.callCount(), 1)
  const before = await fs.stat(file)
  await fs.writeFile(file, 'no')
  await fs.utimes(file, before.atime, before.mtime)
  assert.deepEqual((await pass()).changed, ['sample'])
  assert.equal(opens.mock.callCount(), 2)
  assert.equal(closes.mock.callCount(), 2)
})

test('工作线程预热后枚举失败或检查取消均释放线程，取消后直到关闭完成才解锁', async t => {
  const { root, manifest, write, base } = await setup(t)
  await write('sample')
  await fs.writeFile(manifest, header + row('sample'))
  const closes = t.mock.method(ScanPool.prototype, 'close')
  const link = path.join(root, 'junction')
  await fs.symlink(base, link, 'junction')
  await assert.rejects(watchScan(() => verifyRoot(root, manifest, new ScanDigests(1))), UnsafeIntegrityPath)
  assert.equal(closes.mock.callCount(), 1)
  await fs.unlink(link)
  const controller = new AbortController()
  await assert.rejects(watchScan(() => verifyRoot(root, manifest, new ScanDigests(1)), {
    signal: controller.signal, id: 'abort-after-prewarm',
    notify: status => { if (status.checked === 0 && status.total === 1) controller.abort() }
  }), /已取消/)
  assert.throws(assertScanDrained, /等待磁盘/)
  for (let i = 0; i < 200 && isScanDraining(); i++) await delay(20)
  assertScanDrained()
  assert.equal(closes.mock.callCount(), 2)
})

test('慢批次占用一个线程时，其他小目录由空闲线程完成', { timeout: 10_000 }, async t => {
  const { base } = await setup(t)
  const worker = path.join(base, 'blocked.cjs')
  const unblock = path.join(base, 'unblock')
  await fs.writeFile(worker, [
    "const { parentPort } = require('node:worker_threads')",
    "const fs = require('node:fs')",
    'parentPort.on("message", ({files}) => {',
    '  const send = () => parentPort.postMessage(files.map(() => "missing"))',
    '  if (!files.length || files[0] === "quick") return send()',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(files[0])) return',
    '    clearInterval(timer)',
    '    send()',
    '  }, 10)',
    '})'
  ].join('\n'))
  const pool = await ScanPool.open(new ScanDigests(1), worker, 3000)
  assert(pool)
  try {
    const order: string[] = []
    const slow = pool.run([unblock], true, () => order.push('slow'))
    const fast = pool.run(['quick'], true, () => order.push('fast')).then(() => fs.writeFile(unblock, ''))
    await Promise.all([slow, fast])
    assert.deepEqual(order, ['fast', 'slow'])
  } finally { await pool.close() }
})

test('阶段之间空闲线程退出时，即使新批次只需一个线程也必须阻断', async t => {
  const post = t.mock.method(Worker.prototype, 'postMessage')
  const pool = await ScanPool.open(new ScanDigests(1))
  assert(pool)
  try {
    const idle = post.mock.calls[0].this as Worker
    await idle.terminate()
    let accepted = false
    await assert.rejects(pool.run(['unused'], true, () => { accepted = true }), /线程已退出/)
    assert.equal(accepted, false)
  } finally { await pool.close() }
})
