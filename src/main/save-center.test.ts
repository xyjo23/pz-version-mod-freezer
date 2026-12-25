import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { openPromise } from 'yauzl'
import type { SaveContext } from '../shared/save-center'
import { applySaveRestore, createSaveBackup, exportSaveZip, listSaveCenter, previewSaveRestore } from './save-center'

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
  assert.equal(stages.size, 2)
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
