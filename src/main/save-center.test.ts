import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { openPromise } from 'yauzl'
import { ZipFile } from 'yazl'
import type { SaveContext } from '../shared/save-center'
import {
  applySaveRestore, applySaveZipImport, createAutoBackup, createSaveBackup, exportSaveZip,
  interruptedSaveSwitches, listSaveCenter, previewSaveRestore, previewSaveZipImport, worldPrefix
} from './save-center'

const inside = (folder: string): string => path.join(folder, 'Saves', 'Sandbox', '我的世界')

const fixture = async (t: TestContext) => {
  const managerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-vault-save-test-'))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(managerRoot)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(managerRoot).startsWith('pz-vault-save-test-'))
    await fs.rm(managerRoot, { force: true, recursive: true })
  })
  const cachePath = path.join(managerRoot, 'frozen', 'test-01', 'cache')
  const ctx: SaveContext = { managerRoot, cachePath, version: '42.21.0', buildId: '25485521', source: 'Frozen', managed: true }
  const save = inside(cachePath)
  const player = path.join(save, 'players.db')
  const other = path.join(cachePath, 'Saves', 'Sandbox', '另一个世界')
  await fs.mkdir(path.join(save, 'chunks', 'empty'), { recursive: true })
  await fs.mkdir(other)
  await fs.writeFile(player, 'old player')
  await fs.writeFile(path.join(save, 'chunks', 'world.bin'), Buffer.alloc(1024 * 1024 + 1, 5))
  await fs.writeFile(path.join(other, 'players.db'), 'unrelated')
  const select = async () => (await listSaveCenter(ctx)).saves.find((s) => s.name === '我的世界')!.id
  const backup = async () => {
    const result = await createSaveBackup(ctx, await select())
    const item = (await listSaveCenter(ctx)).backups.find((b) => b.kind === 'manual')!
    return { item, root: result.path }
  }
  return { ctx, save, player, other, backup, select }
}

const zipFixture = async (t: TestContext) => {
  const source = await fixture(t)
  const id = await source.select()
  const dir = path.join(source.ctx.managerRoot, '自选目录')
  const file = path.join(dir, '单世界另存.zip')
  await fs.mkdir(dir)
  const write = (dest = file, check = async () => {}) => exportSaveZip(source.ctx, id, dest, [], check)
  return { ...source, id, dir, file, write }
}

test('ZIP streams one selected world under its mode, including empty files and directories without adding snapshot history', async t => {
  const { ctx, save, player, other, file, dir, id } = await zipFixture(t)
  await fs.writeFile(path.join(save, '空.txt'), '')
  const stages = new Set<string>()
  const result = await exportSaveZip(ctx, id, file, [], async () => {}, step => { stages.add(step.phase) })
  assert.equal(result.path, file)
  assert.ok([...stages].some(value => value.startsWith('扫描存档 · 0 个文件')))
  assert.ok(stages.has('压缩世界存档'))
  assert.ok(stages.has('回读 ZIP 并核对存档摘要'))
  assert.ok([...stages].some(value => value.startsWith('复查原始内容 · 计算摘要 · 3 / 3')))
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)])
  const zip = await openPromise(file, { autoClose: false, lazyEntries: true, strictFileNames: true })
  try {
    const names: string[] = []
    for await (const entry of zip.eachEntry()) {
      assert.ok(entry.fileName.startsWith('Saves/Sandbox/我的世界/'))
      const name = entry.fileName.slice('Saves/Sandbox/我的世界/'.length)
      names.push(name)
      if (!name.endsWith('/')) assert.deepEqual(await buffer(await zip.openReadStreamPromise(entry)), await fs.readFile(path.join(save, name)))
    }
    assert.deepEqual(names, ['chunks/', 'chunks/empty/', 'chunks/world.bin', 'players.db', '空.txt'])
  } finally { zip.close() }
  assert.equal((await listSaveCenter(ctx)).backups.length, 0)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  assert.equal(await fs.readFile(path.join(other, 'players.db'), 'utf8'), 'unrelated')
})

test('ZIP refuses redirected destinations, protected roots, wrong suffixes, stale save IDs and path traversal', async t => {
  const { ctx, save, other, dir, file, write, id } = await zipFixture(t)
  for (const pathName of [save, other, ctx.cachePath, path.join(ctx.managerRoot, 'save-backups'), path.join(dir, 'steamapps')]) {
    await assert.rejects(write(path.join(pathName, 'test.zip')), /目录以外/)
  }
  await assert.rejects(exportSaveZip(ctx, id, file, [dir], async () => {}), /目录以外/)
  await assert.rejects(write(file + '.exe'), /新 ZIP/)
  await assert.rejects(write('relative.zip'), /新 ZIP/)
  await assert.rejects(write(dir + path.sep + '..' + path.sep + 'other.zip'), /新 ZIP/)
  await assert.rejects(write(path.join(dir, 'NUL.zip')), /不安全/)
  const junction = path.join(dir, 'redirect')
  await fs.symlink(other, junction, 'junction')
  await assert.rejects(write(path.join(junction, 'test.zip')), /链接/)
  await fs.unlink(junction)
  await fs.rename(save, save + '-moved')
  await fs.mkdir(save)
  await assert.rejects(write(), /找不到/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.deepEqual(await fs.readdir(other), ['players.db'])
})

test('ZIP stops on linked content, exhausted space and game activity at either boundary', async t => {
  const { other, save, player, file, dir, write } = await zipFixture(t)
  const alias = path.join(save, 'alias')
  await fs.link(path.join(other, 'players.db'), alias)
  await assert.rejects(write(), /链接/)
  await fs.unlink(alias)
  await fs.symlink(other, alias, 'junction')
  await assert.rejects(write(), /链接/)
  await fs.unlink(alias)
  for (const boundary of [1, 2]) {
    let count = 0
    await assert.rejects(write(file, async () => {
      if (++count === boundary) throw new Error('游戏已启动')
    }), /游戏已启动/)
    assert.equal(count, boundary)
  }
  t.mock.method(fs, 'statfs', async () => ({ bsize: 4096, bavail: 1 }))
  await assert.rejects(write(), /空间不足/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('ZIP does not commit a changed source or clobber a destination created during publication', async t => {
  const { dir, file, player, write } = await zipFixture(t)
  const statfs = fs.statfs
  const change = t.mock.method(fs, 'statfs', async (dir: string) => {
    await fs.writeFile(player, 'new player')
    return statfs(dir)
  })
  await assert.rejects(write(), /摘要校验失败/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'new player')
  change.mock.restore()
  const link = fs.link
  t.mock.method(fs, 'link', async (src: string, dest: string) => {
    await fs.writeFile(dest, 'other existing data', { flag: 'wx' })
    return link(src, dest)
  })
  await assert.rejects(write(), /拒绝覆盖/)
  await assert.rejects(write(), /拒绝覆盖/)
  assert.equal(await fs.readFile(file, 'utf8'), 'other existing data')
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)])
})

test('a read error during ZIP compression closes the output and removes staging without altering the changed source', async t => {
  const { dir, player, write } = await zipFixture(t)
  const statfs = fs.statfs
  t.mock.method(fs, 'statfs', async (dir: string) => {
    await fs.writeFile(player, 'different length')
    return statfs(dir)
  })
  await assert.rejects(write(), /导出期间/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'different length')
})

test('ZIP handles removable storage without links and removes failed copies only', async t => {
  const { dir, file, write } = await zipFixture(t)
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }) })
  const lstat = fs.lstat
  let damaged = false
  const corrupt = t.mock.method(fs, 'lstat', async (target: string, options: { bigint: true }) => {
    if (!damaged && target === file && (await lstat(target).catch(() => null))?.isFile()) {
      damaged = true
      await fs.truncate(file, 3)
    }
    return lstat(target, options)
  })
  await assert.rejects(write())
  assert.ok(damaged)
  assert.deepEqual(await fs.readdir(dir), [])
  corrupt.mock.restore()
  await write()
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)])
  assert.ok((await fs.stat(file)).size > 100)
})

test('ZIP propagates a real output stream failure during compression and closes staging', async t => {
  const { dir, player, write } = await zipFixture(t)
  const open = fs.open
  let injected = false
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.partial')) {
      const output = handle.createWriteStream.bind(handle)
      t.mock.method(handle, 'createWriteStream', (options: Parameters<typeof output>[0]) => {
        const stream = output(options)
        stream.once('pipe', () => setImmediate(() => {
          injected = true
          stream.destroy(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
        }))
        return stream
      })
    }
    return handle
  })
  await assert.rejects(write(), { code: 'ENOSPC' })
  assert.ok(injected)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('ZIP detects late changes in a nested source directory even during the last game-state check', async t => {
  const { dir, save, file, write } = await zipFixture(t)
  let checks = 0
  const addition = path.join(save, 'chunks', 'empty', 'later.bin')
  await assert.rejects(write(file, async () => {
    if (++checks === 2) await fs.writeFile(addition, 'created after scan')
  }), /变化/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(addition, 'utf8'), 'created after scan')
})

test('ZIP fallback must not remove a file that replaced its exclusive copy before verification', async t => {
  const { dir, file, write } = await zipFixture(t)
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }) })
  const lstat = fs.lstat
  let swapped = false
  t.mock.method(fs, 'lstat', async (target: string, options: { bigint: true }) => {
    if (!swapped && target === file && (await lstat(target).catch(() => null))?.isFile()) {
      swapped = true
      await fs.rename(file, file + '.away')
      await fs.writeFile(file, 'another owner', { flag: 'wx' })
    }
    return lstat(target, options)
  })
  await assert.rejects(write())
  assert.ok(swapped)
  assert.equal(await fs.readFile(file, 'utf8'), 'another owner')
  assert.equal((await fs.readdir(dir)).some(name => name.endsWith('.partial')), false)
})

test('ZIP retains unrelated files substituted at the staging path or after publication', async t => {
  const { dir, file, write } = await zipFixture(t)
  let checks = 0
  let temporary = ''
  await assert.rejects(write(file, async () => {
    if (++checks !== 2) return
    temporary = path.join(dir, (await fs.readdir(dir)).find(name => name.endsWith('.partial'))!)
    await fs.rename(temporary, temporary + '.moved')
    await fs.writeFile(temporary, 'keep staging replacement', { flag: 'wx' })
  }), /变化/)
  assert.equal(await fs.readFile(temporary, 'utf8'), 'keep staging replacement')
  await assert.rejects(fs.lstat(file), { code: 'ENOENT' })
  const link = fs.link
  t.mock.method(fs, 'link', async (source: string, target: string) => {
    await link(source, target)
    await fs.unlink(target)
    await fs.writeFile(target, 'keep target replacement', { flag: 'wx' })
  })
  await assert.rejects(write(), /变化/)
  assert.equal(await fs.readFile(file, 'utf8'), 'keep target replacement')
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.endsWith('.partial')), [path.basename(temporary)])
})

test('ZIP rejects source file replacement with identical contents at the game-state check', async t => {
  const { dir, player, file, write, ctx, save } = await zipFixture(t)
  let checks = 0
  await assert.rejects(write(file, async () => {
    if (++checks !== 2) return
    await fs.rename(player, path.join(ctx.managerRoot, 'moved-player'))
    await fs.writeFile(path.join(save, 'players.db'), 'old player')
  }), /变化/)
  assert.deepEqual(await fs.readdir(dir), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('late launch blocks save replacement before the original is moved', async (t) => {
  const { ctx, player, backup } = await fixture(t)
  const { item } = await backup()
  await fs.writeFile(player, 'latest')
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const interrupted = async () => { throw new Error('游戏已启动') }
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token, interrupted), /游戏已启动/)
  assert.equal(await fs.readFile(player, 'utf8'), 'latest')
  assert.equal((await listSaveCenter(ctx)).backups.length, 1)
})

test('manual snapshots capture just the selected save and preserve nested files and empty directories', async (t) => {
  const { ctx, player, other, backup } = await fixture(t)
  const { root, item } = await backup()
  assert.equal(item.canCopy, true)
  assert.equal(item.canReplace, true)
  assert.equal(item.files, 2)
  assert.equal(item.bytes, 1024 * 1024 + 11)
  assert.deepEqual(await fs.readdir(path.join(root, 'Saves', 'Sandbox')), ['我的世界'])
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'files.json'), 'utf8'))
  assert.match(manifest.files[0].sha256, /^[a-f0-9]{64}$/)
  await fs.writeFile(player, 'after snapshot')
  const plan = await previewSaveRestore(ctx, item.id, 'copy')
  assert.equal(plan.added, 2)
  assert.equal(plan.removed, 0)
  const result = await applySaveRestore(ctx, item.id, 'copy', plan.token)
  assert.equal(result.path, plan.targetPath)
  assert.equal(await fs.readFile(path.join(result.path, 'players.db'), 'utf8'), 'old player')
  assert.deepEqual(await fs.readdir(path.join(result.path, 'chunks', 'empty')), [])
  assert.equal(await fs.readFile(player, 'utf8'), 'after snapshot')
  assert.equal(await fs.readFile(path.join(other, 'players.db'), 'utf8'), 'unrelated')
  await assert.rejects(applySaveRestore(ctx, item.id, 'copy', plan.token), /预览/)
  const again = await previewSaveRestore(ctx, item.id, 'copy')
  assert.notEqual(again.targetPath, plan.targetPath)
})

test('whole-save restore previews removed, changed, added and unchanged files, and the pre-restore backup is recoverable', async (t) => {
  const { ctx, player, save, backup } = await fixture(t)
  const missing = path.join(save, 'missing.bin')
  const added = path.join(save, 'extra.bin')
  await fs.writeFile(missing, 'before')
  const { item } = await backup()
  await fs.writeFile(player, 'new player')
  await fs.unlink(missing)
  await fs.writeFile(added, 'after')
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  assert.deepEqual([plan.changed, plan.added, plan.removed, plan.unchanged], [1, 1, 1, 1])
  const restored = await applySaveRestore(ctx, item.id, 'replace', plan.token)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  assert.equal(await fs.readFile(missing, 'utf8'), 'before')
  await assert.rejects(fs.access(added))
  assert.equal(await fs.readFile(path.join(inside(restored.safetyBackupPath!), 'extra.bin'), 'utf8'), 'after')
  const safety = (await listSaveCenter(ctx)).backups.find((s) => s.kind === 'safety')!
  const undo = await previewSaveRestore(ctx, safety.id, 'replace')
  await applySaveRestore(ctx, safety.id, 'replace', undo.token)
  assert.equal(await fs.readFile(player, 'utf8'), 'new player')
  assert.equal(await fs.readFile(added, 'utf8'), 'after')
  await assert.rejects(fs.access(missing))
})

test('a failed directory switch rolls the original back without deleting uncommitted data', async (t) => {
  const { ctx, player, save, backup } = await fixture(t)
  const { item } = await backup()
  await fs.writeFile(player, 'preserve')
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const rename = fs.rename
  let failed = false
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === save && !failed) {
      failed = true
      throw new Error('injected sharing violation')
    }
    return rename(from, to)
  })
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token), /原存档已回滚/)
  assert.equal(failed, true)
  assert.equal(await fs.readFile(player, 'utf8'), 'preserve')
  const center = await listSaveCenter(ctx)
  assert.deepEqual(center.backups.map((b) => b.kind), ['manual'])
  assert.match(center.warnings.join(' '), /未提交/)
})

test('preview binds the backup, action, version and target contents and rejects even same-length drift', async (t) => {
  const { ctx, player, backup } = await fixture(t)
  const { item } = await backup()
  const first = await previewSaveRestore(ctx, item.id, 'replace')
  await assert.rejects(applySaveRestore(ctx, item.id, 'copy', first.token), /预览/)
  const next = await previewSaveRestore(ctx, item.id, 'replace')
  await fs.writeFile(player, 'new player')
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', next.token), /预览/)
  assert.equal(await fs.readFile(player, 'utf8'), 'new player')
  await assert.rejects(previewSaveRestore({ ...ctx, version: '42.22.0' }, item.id, 'replace'), /身份/)
  await assert.rejects(previewSaveRestore({ ...ctx, buildId: 'changed' }, item.id, 'replace'), /身份/)
  await assert.rejects(previewSaveRestore(ctx, '../../escape', 'copy'))
  await assert.rejects(createSaveBackup(ctx, '../../escape'))
  const copy = await previewSaveRestore(ctx, item.id, 'copy')
  await fs.mkdir(copy.targetPath)
  await assert.rejects(applySaveRestore(ctx, item.id, 'copy', copy.token), /预览/)
  assert.deepEqual(await fs.readdir(copy.targetPath), [])
})

test('altered backups, hash lists and summary metadata cannot be used silently', async (t) => {
  const { ctx, player, backup } = await fixture(t)
  const { item, root } = await backup()
  const preview = await previewSaveRestore(ctx, item.id, 'replace')
  const stored = path.join(inside(root), 'players.db')
  await fs.writeFile(stored, 'new player')
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', preview.token), /校验失败/)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  await fs.writeFile(stored, 'old player')
  await fs.appendFile(path.join(root, 'files.json'), ' ')
  await assert.rejects(previewSaveRestore(ctx, item.id, 'copy'), /清单校验失败/)
  await fs.appendFile(path.join(root, 'backup.json'), ' ')
  const center = await listSaveCenter(ctx)
  assert.equal(center.backups.length, 0)
  assert.match(center.warnings.join(' '), /元数据校验失败/)
})

test('migration snapshots list every save, never follow metadata paths, permit copy only and reject input drift', async (t) => {
  const { ctx, player } = await fixture(t)
  const migration = path.join(ctx.managerRoot, 'save-backups', 'sample_steam_42.20.0')
  await fs.mkdir(inside(migration), { recursive: true })
  const old = path.join(inside(migration), 'players.db')
  await fs.writeFile(old, 'migration')
  await fs.mkdir(path.join(migration, 'Saves', 'Sandbox', 'B'))
  await fs.writeFile(path.join(migration, 'Saves', 'Sandbox', 'B', 'players.db'), 'B')
  await fs.writeFile(path.join(migration, 'backup.json'), JSON.stringify({
    schemaVersion: 1, sourceLabel: 'steam_42.20.0', sourceCache: '../../not-actual-cache', createdAt: new Date().toISOString()
  }))
  const versionBackups = path.join(ctx.cachePath, '..', 'backups')
  await fs.mkdir(versionBackups)
  await fs.writeFile(path.join(versionBackups, 'cache-snapshot_legacy.zip'), 'ZIP')
  const { backups } = await listSaveCenter(ctx)
  assert.equal(backups.length, 3)
  const legacy = backups.find((s) => s.kind === 'legacy')!
  await assert.rejects(previewSaveRestore(ctx, legacy.id, 'copy'))
  const backup = backups.find((s) => s.name === '我的世界')!
  assert.equal(backup.kind, 'migration')
  assert.equal(backup.canReplace, false)
  await assert.rejects(previewSaveRestore(ctx, backup.id, 'replace'))
  const before = await previewSaveRestore(ctx, backup.id, 'copy')
  await fs.writeFile(old, 'changed')
  await assert.rejects(applySaveRestore(ctx, backup.id, 'copy', before.token), /预览/)
  const next = await previewSaveRestore(ctx, backup.id, 'copy')
  const copy = await applySaveRestore(ctx, backup.id, 'copy', next.token)
  assert.equal(await fs.readFile(path.join(copy.path, 'players.db'), 'utf8'), 'changed')
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('unmanaged and Steam-like fixtures may be backed up but cannot be restore destinations', async (t) => {
  const { ctx, player } = await fixture(t)
  const external: SaveContext = { ...ctx, source: 'Steam', managed: false, cachePath: path.join(ctx.managerRoot, 'source') }
  await fs.mkdir(inside(external.cachePath), { recursive: true })
  const source = path.join(inside(external.cachePath), 'players.db')
  await fs.writeFile(source, 'source player')
  const save = (await listSaveCenter(external)).saves[0]
  await createSaveBackup(external, save.id)
  const { backups } = await listSaveCenter(external)
  assert.equal(backups[0].canCopy, false)
  await assert.rejects(previewSaveRestore(external, backups[0].id, 'copy'), /受管/)
  await assert.rejects(previewSaveRestore({ ...external, source: 'Frozen', managed: true }, backups[0].id, 'copy'), /受管/)
  await assert.rejects(previewSaveRestore({ ...ctx, managed: false }, backups[0].id, 'copy'), /受管/)
  const imported = (await listSaveCenter(ctx)).backups[0]
  assert.equal(imported.canReplace, false)
  const plan = await previewSaveRestore(ctx, imported.id, 'copy')
  const result = await applySaveRestore(ctx, imported.id, 'copy', plan.token)
  assert.equal(await fs.readFile(path.join(result.path, 'players.db'), 'utf8'), 'source player')
  assert.equal(await fs.readFile(source, 'utf8'), 'source player')
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('a hard link, nested junction or redirected backup directory blocks writes', async (t) => {
  const { ctx, save, other, player, select } = await fixture(t)
  const hardlink = path.join(save, 'protected')
  const outside = path.join(other, 'players.db')
  await fs.link(outside, hardlink)
  await assert.rejects(createSaveBackup(ctx, await select()), /链接/)
  await fs.unlink(hardlink)
  const junction = path.join(save, 'junction')
  await fs.symlink(other, junction, 'junction')
  await assert.rejects(createSaveBackup(ctx, await select()), /链接/)
  await fs.unlink(junction)
  const id = await select()
  await fs.symlink(other, path.join(ctx.managerRoot, 'save-backups'), 'junction')
  await assert.rejects(listSaveCenter(ctx), /链接/)
  await assert.rejects(createSaveBackup(ctx, id), /链接/)
  assert.deepEqual(await fs.readdir(other), ['players.db'])
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('concurrent backup requests do not produce duplicate writes', async (t) => {
  const { ctx, select } = await fixture(t)
  const id = await select()
  const [first, next] = await Promise.allSettled([createSaveBackup(ctx, id), createSaveBackup(ctx, id)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(next.status, 'rejected')
  assert.equal((await listSaveCenter(ctx)).backups.length, 1)
})

test('a write at the rename boundary is preserved and the replacement is cancelled', async (t) => {
  const { ctx, save, player, backup } = await fixture(t)
  const { item } = await backup()
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (from === save) await fs.writeFile(player, 'last moment change')
    return rename(from, to)
  })
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token), /原存档已回滚/)
  assert.equal(await fs.readFile(player, 'utf8'), 'last moment change')
  assert.equal((await listSaveCenter(ctx)).backups.length, 1)
})

test('low space never commits an incomplete backup or moves the original save', async (t) => {
  const { ctx, player, backup, select } = await fixture(t)
  const { item } = await backup()
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  t.mock.method(fs, 'statfs', async () => ({ bsize: 4096, bavail: 1 }))
  await assert.rejects(createSaveBackup(ctx, await select()), /空间不足/)
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token), /空间不足/)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  assert.equal((await listSaveCenter(ctx)).backups.length, 1)
})

test('redirected restore paths are rejected rather than following a junction after preview', async (t) => {
  const { ctx, player, backup, other } = await fixture(t)
  const { item, root } = await backup()
  const plan = await previewSaveRestore(ctx, item.id, 'copy')
  await fs.symlink(other, plan.targetPath, 'junction')
  await assert.rejects(applySaveRestore(ctx, item.id, 'copy', plan.token), /链接/)
  assert.deepEqual(await fs.readdir(other), ['players.db'])
  await fs.unlink(plan.targetPath)
  const before = await previewSaveRestore(ctx, item.id, 'replace')
  await fs.rename(inside(root), inside(root) + '-moved')
  await fs.symlink(other, inside(root), 'junction')
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', before.token), /不可用|校验失败/)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

const idle = async () => {}

test('同名新建世界禁止整档替换，包括内容完全相同的世界和恢复确认后临时换档', async t => {
  const { ctx, save, player, backup } = await fixture(t)
  const { item } = await backup()
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const keep = path.join(ctx.managerRoot, 'prior')
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token, async () => {
    await fs.rename(save, keep)
    await fs.cp(keep, save, { recursive: true })
  }), /目录已变化/)
  const current = (await listSaveCenter(ctx)).backups[0]
  assert.equal(current.canReplace, false)
  assert.equal(current.canCopy, true)
  assert.match(current.note, /同名存档/)
  await assert.rejects(previewSaveRestore(ctx, item.id, 'replace'), /身份/)
  const duplicate = await previewSaveRestore(ctx, item.id, 'copy')
  await applySaveRestore(ctx, item.id, 'copy', duplicate.token)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  assert.equal(await fs.readFile(path.join(keep, 'players.db'), 'utf8'), 'old player')
})

test('撤销只对应刚刚装入的目录，换档后上一次撤销备份只能恢复为副本', async t => {
  const { ctx, player, save, backup } = await fixture(t)
  const { item } = await backup()
  await fs.writeFile(player, 'playing')
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  await applySaveRestore(ctx, item.id, 'replace', plan.token)
  const before = (await listSaveCenter(ctx)).backups
  const undo = before.find(row => row.kind === 'safety')!
  assert.equal(undo.canReplace, true)
  assert.equal(before.find(row => row.id === item.id)?.canReplace, false)
  const peek = await previewSaveRestore(ctx, undo.id, 'replace')
  await fs.rename(save, path.join(ctx.managerRoot, 'outside'))
  await fs.mkdir(save)
  await fs.writeFile(player, 'someone else')
  await assert.rejects(applySaveRestore(ctx, undo.id, 'replace', peek.token), /身份/)
  assert.equal(await fs.readFile(player, 'utf8'), 'someone else')
  assert.equal((await listSaveCenter(ctx)).backups.find(row => row.id === undo.id)?.canReplace, false)
})

test('退出自动备份只轮换同世界的自动备份，手动、其他世界与不同构建均不动', async t => {
  const { ctx, player, select, backup } = await fixture(t)
  const id = await select()
  const manual = await backup()
  const other = (await listSaveCenter(ctx)).saves.find(world => world.id !== id)!
  const otherBackup = await createAutoBackup(ctx, other.id, 1, idle)
  const oldBuild = await createAutoBackup({ ...ctx, buildId: 'earlier' }, id, 1, idle)
  const first = await createAutoBackup(ctx, id, 2, idle)
  await fs.writeFile(player, 'B')
  const second = await createAutoBackup(ctx, id, 2, idle)
  await fs.writeFile(player, 'C')
  const third = await createAutoBackup(ctx, id, 2, idle)
  assert.match(third.message, /移除 1 份/)
  assert.equal(third.retentionWarning, false)
  const stored = (root: string) => fs.readFile(path.join(inside(root), 'players.db'), 'utf8')
  await assert.rejects(fs.lstat(first.path), { code: 'ENOENT' })
  assert.equal(await stored(second.path), 'B')
  assert.equal(await stored(third.path), 'C')
  assert.equal(await stored(manual.root), 'old player')
  assert.equal(await stored(oldBuild.path), 'old player')
  assert.ok((await fs.lstat(otherBackup.path)).isDirectory())
  const all = (await listSaveCenter(ctx)).backups
  assert.equal(all.filter(row => row.kind === 'auto').length, 4)
  const recent = all.find(row => row.kind === 'auto' && row.canReplace && row.sourceSaveId === id)!
  const plan = await previewSaveRestore(ctx, recent.id, 'copy')
  const result = await applySaveRestore(ctx, recent.id, 'copy', plan.token)
  assert.equal(await fs.readFile(path.join(result.path, 'players.db'), 'utf8'), 'C')
})

test('自动轮换遇到额外文件或摘要异常时保留原件，重名新世界不继承旧记录', async t => {
  const { ctx, player, save, select } = await fixture(t)
  const id = await select()
  const first = await createAutoBackup(ctx, id, 1, idle)
  const extra = path.join(first.path, 'my-note.txt')
  await fs.writeFile(extra, 'retain')
  const second = await createAutoBackup(ctx, id, 1, idle)
  assert.match(second.message, /暂停轮换/)
  assert.equal(second.retentionWarning, true)
  assert.equal(await fs.readFile(extra, 'utf8'), 'retain')
  await fs.unlink(extra)
  const old = path.join(inside(first.path), 'players.db')
  await fs.writeFile(old, 'changed')
  const third = await createAutoBackup(ctx, id, 1, idle)
  assert.match(third.message, /暂停轮换/)
  assert.equal(await fs.readFile(old, 'utf8'), 'changed')
  await fs.rename(save, path.join(ctx.managerRoot, 'older-world'))
  await fs.mkdir(save)
  await fs.writeFile(player, 'other game')
  await assert.rejects(createAutoBackup(ctx, id, 1, idle), /找不到/)
  await createAutoBackup(ctx, await select(), 1, idle)
  assert.equal(await fs.readFile(old, 'utf8'), 'changed')
  assert.ok((await fs.lstat(third.path)).isDirectory())
})

test('自动备份拒绝无效份数、非受管版本、退出后重新启动或临时写档', async t => {
  const { ctx, player, select } = await fixture(t)
  const id = await select()
  for (const keep of [0, 1.1, 31, Number.NaN]) await assert.rejects(createAutoBackup(ctx, id, keep, idle), /份数/)
  await assert.rejects(createAutoBackup({ ...ctx, managed: false }, id, 1, idle), /受管/)
  let n = 0
  await assert.rejects(createAutoBackup(ctx, id, 1, async () => {
    if (++n === 2) throw new Error('游戏已启动')
  }), /游戏已启动/)
  n = 0
  await assert.rejects(createAutoBackup(ctx, id, 1, async () => {
    if (++n === 2) await fs.writeFile(player, 'late save')
  }), /变化/)
  assert.equal((await listSaveCenter(ctx)).backups.length, 0)
})

test('单世界 ZIP 预览不写盘，导入后保留空目录、Unicode 与原件，重复导入使用新名称', async t => {
  const { ctx, file, write, player, save } = await zipFixture(t)
  await fs.writeFile(path.join(save, '空白.txt'), '')
  await write()
  await fs.writeFile(player, 'current')
  const preview = await previewSaveZipImport(ctx, file)
  assert.equal(preview.name, '我的世界')
  assert.equal(preview.mode, 'Sandbox')
  assert.equal(preview.files, 3)
  await assert.rejects(fs.lstat(preview.targetPath), { code: 'ENOENT' })
  await assert.rejects(fs.lstat(path.join(ctx.managerRoot, 'save-backups')), { code: 'ENOENT' })
  const result = await applySaveZipImport(ctx, preview.token, idle)
  assert.equal(await fs.readFile(player, 'utf8'), 'current')
  assert.equal(await fs.readFile(path.join(result.path, 'players.db'), 'utf8'), 'old player')
  assert.equal(await fs.readFile(path.join(result.path, '空白.txt'), 'utf8'), '')
  assert.deepEqual(await fs.readdir(path.join(result.path, 'chunks', 'empty')), [])
  await assert.rejects(applySaveZipImport(ctx, preview.token, idle), /预览/)
  const repeat = await previewSaveZipImport(ctx, file)
  assert.notEqual(repeat.targetPath, preview.targetPath)
  await applySaveZipImport(ctx, repeat.token, idle)
  assert.equal((await listSaveCenter(ctx)).saves.length, 4)
})

test('ZIP 预览锁定目标和压缩包身份，拒绝链接、替换、空间不足与提交前启动', async t => {
  const { ctx, file, write, dir, player } = await zipFixture(t)
  await write()
  await assert.rejects(previewSaveZipImport({ ...ctx, source: 'Steam' }, file), /受管/)
  await assert.rejects(previewSaveZipImport(ctx, 'test.zip'), /本地磁盘/)
  const first = await previewSaveZipImport(ctx, file)
  await fs.rename(file, file + '.old')
  await fs.copyFile(file + '.old', file)
  await assert.rejects(applySaveZipImport(ctx, first.token, idle), /变化/)
  const second = await previewSaveZipImport(ctx, file)
  await fs.mkdir(second.targetPath)
  await assert.rejects(applySaveZipImport(ctx, second.token, idle), /变化/)
  const third = await previewSaveZipImport(ctx, file)
  let checks = 0
  await assert.rejects(applySaveZipImport(ctx, third.token, async () => {
    if (++checks === 2) throw new Error('游戏已启动')
  }), /游戏已启动/)
  await assert.rejects(fs.lstat(third.targetPath), { code: 'ENOENT' })
  const link = path.join(dir, 'another.zip')
  await fs.link(file, link)
  await assert.rejects(previewSaveZipImport(ctx, link), /链接/)
  await fs.unlink(link)
  t.mock.method(fs, 'statfs', async () => ({ bsize: 4096, bavail: 1 }))
  await assert.rejects(previewSaveZipImport(ctx, file), /空间不足/)
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
})

test('ZIP 拒绝多世界、目录冲突、设备名、脚本、链接、伪造数据和校验损坏', async t => {
  const { ctx, file } = await zipFixture(t)
  const prefix = 'Saves/Sandbox/West/'
  const invalid: [string, RegExp, number?][] = [
    ['Saves/Sandbox/East/map_p.bin', /单人世界/],
    [prefix + 'PLAYERS.DB', /重名/],
    [prefix + 'players.db/other.bin', /重名/],
    [prefix + 'aux.txt', /无效/],
    [prefix + 'evil.lua', /不安全/],
    [prefix + 'alias', /链接/, 0o120777],
    ['outside.bin', /仅支持/]
  ]
  for (const [name, error, mode] of invalid) {
    const zip = new ZipFile()
    zip.addBuffer(Buffer.from('player'), prefix + 'players.db')
    zip.addBuffer(Buffer.from('extra'), name, { mode })
    zip.end()
    await fs.writeFile(file, await buffer(zip.outputStream))
    await assert.rejects(previewSaveZipImport(ctx, file), error)
  }
  const zip = new ZipFile()
  zip.addBuffer(Buffer.from('UNIQUE_PLAYER'), prefix + 'players.db', { compress: false })
  zip.end()
  const raw = await buffer(zip.outputStream)
  const at = raw.indexOf('UNIQUE_PLAYER')
  assert.ok(at > 0)
  raw[at] ^= 255
  await fs.writeFile(file, raw)
  await assert.rejects(previewSaveZipImport(ctx, file), /校验失败/)
  assert.equal((await listSaveCenter(ctx)).saves.length, 2)
})

test('ZIP 检测提交前暂存内容变化并保留原件，首次导入允许缺少模式目录', async t => {
  const { ctx, file, write, player } = await zipFixture(t)
  await write()
  const plan = await previewSaveZipImport(ctx, file)
  let checks = 0
  await assert.rejects(applySaveZipImport(ctx, plan.token, async () => {
    if (++checks !== 2) return
    const root = path.join(ctx.managerRoot, 'save-backups')
    const name = (await fs.readdir(root)).find(n => n.startsWith('.pz-save-import-'))!
    await fs.writeFile(path.join(root, name, 'players.db'), 'other data')
  }), /变化/)
  await assert.rejects(fs.lstat(plan.targetPath), { code: 'ENOENT' })
  assert.equal(await fs.readFile(player, 'utf8'), 'old player')
  const fresh = { ...ctx, cachePath: path.join(ctx.managerRoot, 'frozen', 'test-02', 'cache') }
  await fs.mkdir(fresh.cachePath, { recursive: true })
  const next = await previewSaveZipImport(fresh, file)
  const result = await applySaveZipImport(fresh, next.token, idle)
  assert.equal(await fs.readFile(path.join(result.path, 'players.db'), 'utf8'), 'old player')
})

test('自动轮换移出旧备份后若发现新增文件，回退目录且不删除未知内容', async t => {
  const { ctx, select } = await fixture(t)
  const id = await select()
  const first = await createAutoBackup(ctx, id, 1, idle)
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to)
    if (from === first.path) await fs.writeFile(path.join(to, 'late.txt'), 'preserve')
  })
  const next = await createAutoBackup(ctx, id, 1, idle)
  assert.equal(next.retentionWarning, true)
  assert.equal(await fs.readFile(path.join(first.path, 'late.txt'), 'utf8'), 'preserve')
  assert.equal(await fs.readFile(path.join(inside(first.path), 'players.db'), 'utf8'), 'old player')
  assert.equal(await fs.readFile(path.join(inside(next.path), 'players.db'), 'utf8'), 'old player')
})

test('同路径复制回自动备份不继承原回执，原目录归位后恢复匹配', async t => {
  const { ctx, select } = await fixture(t)
  const result = await createAutoBackup(ctx, await select(), 1, idle)
  const record = async () => (await listSaveCenter(ctx)).backups[0]
  assert.equal((await record()).id, result.verifiedId)
  const moved = path.join(ctx.managerRoot, 'moved')
  await fs.rename(result.path, moved)
  await fs.cp(moved, result.path, { recursive: true })
  const copy = await record()
  assert.notEqual(copy.id, result.verifiedId)
  assert.equal(copy.canCopy, true)
  assert.match(copy.note, /不参与轮换/)
  await assert.rejects(previewSaveRestore(ctx, result.verifiedId!, 'copy'), /备份不可用/)
  await fs.rename(result.path, path.join(ctx.managerRoot, 'copy'))
  await fs.rename(moved, result.path)
  assert.equal((await record()).id, result.verifiedId)
})

test('轮换已移出旧件时新件发生同长改写、换目录或收据损坏，旧件归位且任务失败', async t => {
  const { ctx, select } = await fixture(t)
  const id = await select()
  const first = await createAutoBackup(ctx, id, 1, idle)
  const rename = fs.rename
  for (const fault of ['改写', '换目录', '收据']) {
    let published = '', injected = false
    const hook = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      await rename(from, to)
      if (path.basename(to).startsWith('pzsave-') && to !== first.path) published = to
      if (from !== first.path) return
      assert.ok(published)
      injected = true
      if (fault === '改写') await fs.writeFile(path.join(inside(published), 'players.db'), 'new player')
      if (fault === '收据') await fs.writeFile(path.join(published, 'backup.json'), '{}')
      if (fault === '换目录') {
        const moved = path.join(ctx.managerRoot, 'moved')
        await rename(published, moved)
        await fs.cp(moved, published, { recursive: true })
      }
    })
    await assert.rejects(createAutoBackup(ctx, id, 1, idle), /新自动备份未通过复核/)
    hook.mock.restore()
    assert.equal(injected, true)
    assert.equal(await fs.readFile(path.join(inside(first.path), 'players.db'), 'utf8'), 'old player')
    await rename(published, path.join(ctx.managerRoot, fault))
    assert.deepEqual(await fs.readdir(path.dirname(first.path)), [path.basename(first.path)])
  }
})

const dumps = {
  'WorldDictionaryLog.lua': [
    'log = log or {};', 'table.insert(log, {', '-- Time: 2026/01/01 15:20:30', '{', 'type = "info",',
    'saveWorld = "我的世界",', 'worldVersion = 253,', 'itemMods = {', '"pz-vanilla",', '},', '},',
    '{ type = "reg_item", fulltype = "Base.Example", registeryID = 0, isModded = false, modID = "pz-vanilla" }', '};', ''
  ].join('\r\n'),
  'WorldDictionaryReadable.lua': [
    '--[[ ---- ITEMS ---- --]]', 'items = {', '{', 'registryID = 0,', 'fulltype = "Base.Example",', '},', '}',
    '--[[ ---- STRINGS ---- --]]', 'strings = {', 'Generic = {', '},', '}', '', '}',
    '--[[ ---- SCRIPTS ---- --]]', 'scripts = {', '}', ''
  ].join('\r\n')
}

test('B42 字典辅助文件只在明确选择后省略，原包和回导包均可导入为副本，保留二进制字典', async t => {
  const { ctx, id, save, file, dir } = await zipFixture(t)
  for (const [name, data] of Object.entries(dumps)) await fs.writeFile(path.join(save, name), data)
  await fs.writeFile(path.join(save, 'WorldDictionary.bin'), 'original dictionary')
  await fs.writeFile(path.join(save, 'mods.txt'), 'example')
  const cancelled = await exportSaveZip(ctx, id, file, [], idle, undefined, async () => null)
  assert.equal(cancelled.canceled, true)
  assert.deepEqual(await fs.readdir(dir), [])
  for (const option of ['full', 'portable'] as const) {
    const out = file + option + '.zip'
    let calls = 0
    await exportSaveZip(ctx, id, out, [], idle, undefined, async (detail, compatible) => {
      calls++
      assert.equal(compatible, true)
      for (const name of Object.keys(dumps)) assert.ok(detail.includes(name))
      return option
    })
    assert.equal(calls, 1)
    const original = await fs.readFile(out)
    const preview = await previewSaveZipImport(ctx, out)
    assert.deepEqual(preview.skipped, option === 'full' ? Object.keys(dumps) : [])
    assert.equal(preview.files, 4)
    if (option === 'full') assert.match(preview.warnings.join('\n'), /旧日志/)
    const result = await applySaveZipImport(ctx, preview.token, idle)
    assert.equal(await fs.readFile(path.join(result.path, 'WorldDictionary.bin'), 'utf8'), 'original dictionary')
    assert.equal(await fs.readFile(path.join(result.path, 'mods.txt'), 'utf8'), 'example')
    for (const [name, data] of Object.entries(dumps)) {
      assert.equal(await fs.readFile(path.join(save, name), 'utf8'), data)
      await assert.rejects(fs.lstat(path.join(result.path, name)), { code: 'ENOENT' })
    }
    assert.deepEqual(await fs.readFile(out), original)
  }
})

test('不按文件名放行伪装脚本、嵌套字典、缺失主字典或设备名，不误报为 MOD', async t => {
  const { ctx, file, save, id } = await zipFixture(t)
  const prefix = 'Saves/Sandbox/West/'
  const unsafe = 'WorldDictionaryReadable.lua'
  const log = 'WorldDictionaryLog.lua'
  for (const [name, data] of [
    [unsafe, 'return 1'], [unsafe, dumps[unsafe] + 'run()'], [log, dumps[log] + 'return {}'],
    ['nested/' + unsafe, dumps[unsafe]], [log.toLowerCase(), dumps[log]], ['NUL.txt', 'x'], ['other.lua', 'x'],
    [unsafe, dumps[unsafe]]
  ]) {
    const zip = new ZipFile()
    zip.addBuffer(Buffer.from('player'), prefix + 'players.db')
    if (name !== unsafe || data !== dumps[unsafe]) zip.addBuffer(Buffer.from('dictionary'), prefix + 'WorldDictionary.bin')
    zip.addBuffer(Buffer.from(data), prefix + name)
    zip.end()
    await fs.writeFile(file, await buffer(zip.outputStream))
    await assert.rejects(previewSaveZipImport(ctx, file), (error: Error) => {
      assert.match(error.message, /无效|不安全|缺少 WorldDictionary/)
      assert.doesNotMatch(error.message, /MOD/)
      return true
    })
  }
  await fs.writeFile(path.join(save, 'nested.lua'), 'x')
  await assert.rejects(exportSaveZip(ctx, id, file + '.zip', [], idle, undefined, async (_message, compatible) => {
    assert.equal(compatible, false)
    return 'portable'
  }), /nested.lua/)
  await assert.rejects(fs.lstat(file + '.zip'), { code: 'ENOENT' })
})

test('长世界名按完整字素截断，恢复和多次回导后可再次导出', async t => {
  const { ctx, save, file, dir } = await zipFixture(t)
  const stem = 'a'.repeat(179)
  for (const grapheme of ['😀', 'e\u0301', '👨‍👦']) assert.equal(worldPrefix(stem + grapheme), stem)
  const name = stem + '😀'
  await fs.rename(save, path.join(path.dirname(save), name))
  const id = (await listSaveCenter(ctx)).saves.find(item => item.name === name)!.id
  await exportSaveZip(ctx, id, file, [], idle)
  await createSaveBackup(ctx, id)
  const backup = (await listSaveCenter(ctx)).backups[0]
  const plan = await previewSaveRestore(ctx, backup.id, 'copy')
  const restored = await applySaveRestore(ctx, backup.id, 'copy', plan.token)
  assert.equal(path.basename(restored.path), stem + '_restored')
  for (const suffix of ['_imported', '_imported_2']) {
    const peek = await previewSaveZipImport(ctx, file)
    const result = await applySaveZipImport(ctx, peek.token, idle)
    assert.equal(path.basename(result.path), stem + suffix)
    const world = (await listSaveCenter(ctx)).saves.find(item => item.name === path.basename(result.path))!
    const reexport = path.join(dir, suffix + '.zip')
    await exportSaveZip(ctx, world.id, reexport, [], idle)
    assert.equal((await previewSaveZipImport(ctx, reexport)).name, stem + suffix)
  }
})

test('整档替换两次改名之间中断，凭暂存目录与恢复前备份身份定位，原位置保持不动', async t => {
  const { ctx, save, backup, player } = await fixture(t)
  const { item } = await backup()
  await fs.writeFile(player, 'latest progress')
  const plan = await previewSaveRestore(ctx, item.id, 'replace')
  const rename = fs.rename
  const kill = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to)
    if (from === save) throw new Error('injected stop after rename')
  })
  await assert.rejects(applySaveRestore(ctx, item.id, 'replace', plan.token), /injected stop/)
  kill.mock.restore()
  await assert.rejects(fs.lstat(save), { code: 'ENOENT' })
  const found = await interruptedSaveSwitches(ctx)
  assert.equal(found.length, 1)
  assert.deepEqual((await listSaveCenter(ctx)).interrupted, found)
  assert.deepEqual(await interruptedSaveSwitches({ ...ctx, buildId: 'other' }), [])
  await assert.rejects(previewSaveRestore(ctx, found[0].backupId, 'replace'))
  const copy = await previewSaveRestore(ctx, found[0].backupId, 'copy')
  const recovered = await applySaveRestore(ctx, found[0].backupId, 'copy', copy.token)
  assert.equal(await fs.readFile(path.join(recovered.path, 'players.db'), 'utf8'), 'latest progress')
  await assert.rejects(fs.lstat(save), { code: 'ENOENT' })
  const root = path.join(ctx.managerRoot, 'save-backups')
  const stage = path.join(root, (await fs.readdir(root)).find(n => n.startsWith('.pz-save-'))!)
  await fs.rename(stage, stage + '-old')
  await fs.mkdir(stage)
  assert.deepEqual(await interruptedSaveSwitches(ctx), [])
})

test('自动备份失去目录身份或被替换时保留并提醒，旧备份缺来源身份时不能覆盖', async t => {
  const { ctx, select } = await fixture(t)
  const id = await select()
  const first = await createAutoBackup(ctx, id, 1, idle)
  await fs.rename(first.path, first.path + '-old')
  await fs.cp(first.path + '-old', first.path, { recursive: true })
  const second = await createAutoBackup(ctx, id, 1, idle)
  assert.match(second.message, /身份不明/)
  assert.equal(second.retentionWarning, true)
  assert.equal(second.retentionSkipped, 1)
  const rewriteMetadata = async (root: string, key: string) => {
    const meta = path.join(root, 'backup.json')
    const data = JSON.parse(await fs.readFile(meta, 'utf8'))
    delete data[key]
    const raw = JSON.stringify(data)
    await fs.writeFile(meta, raw)
    const next = root.slice(0, -64) + createHash('sha256').update(raw).digest('hex')
    await fs.rename(root, next)
    return next
  }
  const missing = await rewriteMetadata(second.path, 'dirIdentity')
  const next = await createAutoBackup(ctx, id, 1, idle)
  assert.equal(next.retentionSkipped, 2)
  for (const root of [first.path, missing]) assert.ok((await fs.lstat(root)).isDirectory())
  const manual = await createSaveBackup(ctx, id)
  await rewriteMetadata(manual.path, 'sourceIdentity')
  const old = (await listSaveCenter(ctx)).backups.find(row => row.kind === 'manual')!
  assert.equal(old.canReplace, false)
  assert.equal(old.canCopy, true)
  await assert.rejects(previewSaveRestore(ctx, old.id, 'replace'), /身份/)
})

test('手动备份报告扫描文件数、复制和复核，无预计字节数时不显示 ETA 或取消', async t => {
  const { ctx, select } = await fixture(t)
  const phases: string[] = []
  await createSaveBackup(ctx, await select(), idle, step => {
    phases.push(step.phase)
    assert.equal(step.totalBytes, null)
    assert.equal(step.etaSeconds, null)
    assert.equal(step.canControl, false)
  })
  for (const phase of ['扫描存档', '复制存档', '复查原始内容', '核验备份副本']) {
    assert.ok(phases.some(text => text.startsWith(phase) && text.includes('2 个文件') && text.endsWith('秒')))
  }
})

test('发布后新自动备份若被改写，任务失败且不轮换任何旧件', async t => {
  const { ctx, select } = await fixture(t)
  const id = await select()
  const first = await createAutoBackup(ctx, id, 1, idle)
  const rename = fs.rename
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to)
    if (path.basename(to).startsWith('pzsave-')) await fs.writeFile(path.join(inside(to), 'players.db'), 'new player')
  })
  await assert.rejects(createAutoBackup(ctx, id, 1, idle), /校验失败|备份文件已改变|未通过复核/)
  assert.equal(await fs.readFile(path.join(inside(first.path), 'players.db'), 'utf8'), 'old player')
})
