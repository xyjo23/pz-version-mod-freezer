import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { ZipFile } from 'yazl'

// Tiny, parse-only fixture matching Core's version constructor. Never run it.
export async function thinIdentityJar() {
  const text = s => Buffer.concat([Buffer.from([1, 0, s.length]), Buffer.from(s)])
  const code = Buffer.from([0xbb, 0, 2, 0x59, 0x10, 42, 0x10, 21, 0xb7, 0, 6, 0xb1])
  const core = Buffer.concat([
    Buffer.from('cafebabe0000003d000a', 'hex'),
    text('zombie/core/GameVersion'), Buffer.from([7, 0, 1]), text('<init>'), text('(II)V'),
    Buffer.from([12, 0, 3, 0, 4, 10, 0, 2, 0, 5]), text('<clinit>'), text('()V'), text('Code'),
    Buffer.from('00210002000000000000000100080007000800010009', 'hex'),
    Buffer.from([0, 0, 0, code.length + 12, 0, 4, 0, 0, 0, 0, 0, code.length]), code, Buffer.alloc(6)
  ])
  const zip = new ZipFile()
  zip.addBuffer(core, 'zombie/core/Core.class')
  zip.end()
  return buffer(zip.outputStream)
}

export async function exerciseThin({ js, click, until, capture, root, target, write }) {
  const frozen = path.join(root, 'frozen')
  assert.equal(path.relative(frozen, path.dirname(target)), '')
  assert.equal(path.relative(frozen, fs.realpathSync(frozen)), '')
  const parent = path.join(frozen, 'thin-fixture-parent')
  const thin = path.join(frozen, 'thin-fixture-child')
  for (const dir of [parent, thin]) fs.mkdirSync(dir)
  const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase()
  const core = await thinIdentityJar()
  const file = path.join('42', 'mod.info')
  const source = path.join(parent, 'cache', 'mods', 'Example')
  const linked = path.join(thin, 'cache', 'mods', 'Example')
  const game = path.join(parent, 'game')
  const info = 'id=Example\nname=Thin fixture\n'
  const metadata = dir => path.join(dir, 'metadata', 'freeze.json')
  const profile = dir => ({
    ManagerRoot: root, FreezeRoot: dir, Version: '42.21.0', BuildID: '1', GameJarSHA256: digest(core),
    GamePath: game, CachePath: path.join(dir, 'cache'), ManifestPath: path.join(dir, 'manifests'),
    ReportPath: path.join(dir, 'reports'), BackupPath: path.join(dir, 'backups')
  })
  write(path.join(game, 'projectzomboid.jar'), core)
  write(path.join(source, file), info)
  write(path.join(parent, 'manifests', 'game.sha256.csv'), '"RelativePath","Length","SHA256"\r\n"projectzomboid.jar","' + core.length + '","' + digest(core) + '"\r\n')
  write(metadata(parent), JSON.stringify({ ...profile(parent), DisplayName: '基础版 · 演示', StorageMode: 'FullCopy' }))
  fs.mkdirSync(path.join(linked, '42'), { recursive: true })
  fs.linkSync(path.join(source, file), path.join(linked, file))
  const save = path.join('cache', 'Saves', 'Sandbox', 'Demo', 'players.db')
  write(path.join(thin, save), 'thin-save')
  const config = {
    ...profile(thin), DisplayName: '快速薄版 · 演示', StorageMode: 'ThinReference',
    BaseGamePath: game, BaseFreezeRoot: parent, BaseGameJarSHA256: digest(core), MutableCachePolicyVersion: 1,
    ReferencedMods: [{ name: 'Example', sourcePath: source, targetPath: linked, modIds: ['Example'], workshopId: null,
      files: 1, bytes: Buffer.byteLength(info), linkMode: 'hardlink', linkedFiles: 1, copiedFiles: 0 }]
  }
  write(metadata(thin), JSON.stringify(config))
  const selected = value => 'document.querySelector("[data-thin=target]")?.value === ' + JSON.stringify(value)
  const choose = async value => {
    await until('Array.from(document.querySelectorAll("[data-thin=target] option")).some(o=>o.value===' + JSON.stringify(value) + ')')
    await js('(()=>{const s=document.querySelector("[data-thin=target]");s.value=' + JSON.stringify(value) + ';s.dispatchEvent(new Event("change",{bubbles:true}))})()')
    await until(selected(value))
  }
  if (!await js("!!document.querySelector('[data-utility=thin]')")) {
    await js("[...document.querySelectorAll('.sidebar nav:first-of-type .nav-item')].find(el=>el.innerText.trim()==='维护工具').click()")
  }
  await click('[data-utility=thin]')
  await until("!!document.querySelector('[data-library=thin][aria-busy=false] [data-thin=target]')")
  await click('[data-thin=scan]')
  await choose(parent)
  await click('[data-thin=archive]')
  await until("!!document.querySelector('[data-thin-plan=archive] .failure')")
  assert.equal(await js("!!document.querySelector('[data-thin=apply]')"), false)
  assert.ok((await js("document.querySelector('[data-thin=dependents]').textContent")).includes(thin))
  await capture('thin-dependency-blocked')
  await choose(thin)
  await click('[data-thin=materialize]')
  await until("!!document.querySelector('[data-thin-plan=materialize] [data-thin=apply]:disabled')")
  const destination = await js("document.querySelector('[data-thin-plan=materialize] code').textContent")
  assert.equal(path.dirname(destination), frozen)
  assert.ok(!fs.existsSync(destination))
  await capture('thin-materialize')
  await click('[data-thin=confirm]')
  await click('[data-thin=apply]')
  await until("!!document.querySelector('[data-library=thin] .pv-info.done')")
  await choose(destination)
  const created = JSON.parse(fs.readFileSync(metadata(destination), 'utf8'))
  assert.equal(created.StorageMode, 'FullCopy')
  assert.equal(created.BaseFreezeRoot, undefined)
  assert.equal(fs.readFileSync(path.join(destination, save), 'utf8'), 'thin-save')
  assert.equal(fs.statSync(path.join(created.CachePath, 'mods', 'Example', file)).nlink, 1)
  assert.equal(fs.statSync(path.join(source, file)).nlink, 2)
  assert.equal(fs.readFileSync(metadata(thin), 'utf8'), JSON.stringify(config))
  assert.equal(digest(fs.readFileSync(path.join(created.GamePath, 'projectzomboid.jar'))), digest(core))
  assert.ok(fs.readFileSync(path.join(created.ManifestPath, 'mods.sha256.csv'), 'utf8').includes(digest(info)))
  assert.ok(fs.readFileSync(path.join(created.ManifestPath, 'game.sha256.csv'), 'utf8').includes(digest(core)))
  await capture('thin-independent')
  console.log('PACKAGED_THIN_PASS', JSON.stringify({ dependents: 1, archiveBlocked: true, isolated: true, sourceUnchanged: true, gameExecuted: false }))
}
