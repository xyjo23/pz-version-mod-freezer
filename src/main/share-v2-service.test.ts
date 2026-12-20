import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createWriteStream, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import test, { type TestContext } from 'node:test'
import { ZipFile } from 'yazl'

import type { FreezeConfig } from '../shared/types'
import { sha } from './incremental-files'
import { validateModProfile } from './mod-profile-format'
import { createServerManager } from './server-management'
import { canonicalizeShareValue, SHARE_PACKAGE_MAX_BYTES } from './share-package-format'
import { signPackage, validateManifest, verifyPackage } from './share-v2-format'
import { createShareV2 } from './share-v2-service'

async function write(file: string, text: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

// The same synthetic version initializer as launch-guard-fixture-e2e. No JVM or game process runs.
async function writeJar(file: string) {
  const u2 = (value: number) => Buffer.from([value >> 8, value & 255])
  const utf = (value: string) => Buffer.concat([Buffer.from([1]), u2(value.length), Buffer.from(value)])
  const ref = (tag: number, ...ids: number[]) => Buffer.concat([Buffer.from([tag]), ...ids.map(u2)])
  const code = Buffer.from([0xbb, 0, 6, 0x59, 0x10, 42, 0x10, 21, 0xb7, 0, 10, 0x57, 0xb1])
  const bytes = Buffer.concat([
    Buffer.from('cafebabe', 'hex'), u2(0), u2(61), u2(14),
    utf('zombie/core/Core'), ref(7, 1), utf('java/lang/Object'), ref(7, 3),
    utf('zombie/core/GameVersion'), ref(7, 5), utf('<init>'), utf('(II)V'), ref(12, 7, 8), ref(10, 6, 9),
    utf('<clinit>'), utf('()V'), utf('Code'),
    u2(33), u2(2), u2(4), u2(0), u2(0), u2(1),
    u2(8), u2(11), u2(12), u2(1), u2(13), u2(0), u2(12 + code.length),
    u2(4), u2(0), u2(0), u2(code.length), code, u2(0), u2(0), u2(0)
  ])
  const zip = new ZipFile()
  zip.addBuffer(bytes, 'zombie/core/Core.class')
  zip.end()
  await pipeline(zip.outputStream, createWriteStream(file))
}

const outgoing = { server: 'private-source', profileId: null }
const incoming = { server: 'destination', profileId: null }
const profileOnly = { server: null, profileId: null }
const sourceIni = [
  'Mods=\\Core;\\Addon', 'WorkshopItems=100', 'Map=Foothills;Muldraugh, KY', 'PVP=true',
  'DefaultPort=45678', 'Password=secret-password', 'RCONPassword=secret-rcon', 'PublicName=secret-name',
  'PublicDescription=secret-description', 'UPnP=true', 'Public=true', 'Open=true', 'DoLuaChecksum=false'
].join('\n')
const originalIni = [
  'Password=secret-local', 'Mods=Addon;Core', 'WorkshopItems=100', 'Map=Muldraugh, KY;Foothills',
  'DefaultPort=39001', 'PVP=false', 'Public=false', 'Open=false', 'UPnP=false'
].join('\n')
const originalLua = 'SandboxVars = { Version = 6, Zombies = 2, Other = "secret-original" }\n'

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pz-share-v2-'))
  t.after(async () => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()))
    assert.match(path.basename(base), /^pz-share-v2-[\w-]+$/)
    await fs.rm(base, { recursive: true, force: true })
  })
  const root = path.join(base, 'frozen', 'demo')
  const game = path.join(root, 'game')
  const cache = path.join(root, 'cache')
  const server = path.join(cache, 'Server')
  const mods = path.join(cache, 'mods')
  const customMap = path.join(mods, 'WS100__Core', '42', 'media', 'maps', 'Foothills')
  const ini = path.join(server, 'destination.ini')
  const lua = path.join(server, 'destination_SandboxVars.lua')
  const jar = path.join(game, 'projectzomboid.jar')
  const addon = path.join(mods, 'Addon', 'common', 'mod.info')
  const sentinel = path.join(cache, 'Saves', 'Sandbox', 'fixture', 'mods.txt')
  const packageFile = path.join(base, 'demo.pzshare')
  const sender = path.join(base, 'sender')
  const receiver = path.join(base, 'receiver')
  await fs.mkdir(path.join(game, 'media', 'maps', 'Muldraugh, KY'), { recursive: true })
  await writeJar(jar)
  await write(path.join(server, 'private-source.ini'), sourceIni)
  await write(path.join(server, 'private-source_SandboxVars.lua'), 'SandboxVars = { Version = 6, Zombies = 4, Token = "secret-sandbox" }')
  await write(path.join(mods, 'WS100__Core', '42', 'mod.info'), 'id=Core\nname=secret-display')
  await write(path.join(customMap, 'map.info'), 'title=secret-map')
  await write(addon, 'id=Addon\nrequire=Core')
  await write(ini, originalIni)
  await write(lua, originalLua)
  await write(sentinel, 'secret-save')
  const config: FreezeConfig = {
    ManagerRoot: base, FreezeRoot: root, GamePath: game, CachePath: cache,
    ReportPath: path.join(root, 'reports'), BackupPath: path.join(root, 'backups'), ManifestPath: path.join(root, 'manifests'),
    Version: '42.21.0', BuildID: '4231', StorageMode: 'Deduplicated', GameJarSHA256: sha(await fs.readFile(jar))
  }
  let stopped = true
  const target = async (expected: string) => {
    assert.equal(expected, root)
    return { config, managerRoot: base }
  }
  const check = async () => { if (!stopped) throw new Error('游戏仍在运行') }
  const servers = createServerManager({ target, check })
  const vault = new Map<string, string>()
  const options = {
    base: sender, target, check, servers,
    pickOpen: async () => packageFile,
    pickSave: async () => packageFile,
    protect: (value: string) => {
      const handle = randomUUID()
      vault.set(handle, value)
      return Buffer.from(handle)
    },
    unprotect: (handle: Buffer) => {
      const value = vault.get(handle.toString())
      assert(value)
      return value
    }
  }
  const from = createShareV2(options)
  const to = createShareV2({ ...options, base: receiver })
  const send = async () => {
    const prepared = await from.prepare(root, outgoing)
    assert.deepEqual(prepared.blockers, [])
    assert.equal(await from.create(root, prepared.token), packageFile)
    return prepared
  }
  return {
    root, packageFile, sender, receiver, from, to, vault, send, ini, lua, sentinel, addon, customMap, config, mods,
    server, options, setRunning: () => { stopped = false }
  }
}

test('joint server / MOD export is anonymous, signed, stable across restarts and explicitly trusted per key', async t => {
  const { root, packageFile, sender, receiver, from, to, options, vault, sentinel } = await fixture(t)
  const first = await from.prepare(root, outgoing)
  await assert.rejects(fs.stat(sender), /ENOENT/)
  assert.deepEqual(first.manifest.profile.modIds, ['Core', 'Addon'])
  assert.deepEqual(first.manifest.maps, ['Foothills', 'Muldraugh, KY'])
  assert.equal(first.manifest.mods[0].selectedVersion, '42')
  assert.equal(first.manifest.mods[0].workshopId, '100')
  assert.deepEqual(first.manifest.settings?.sandbox, { Zombies: '4' })
  assert.equal(await from.create(root, first.token), packageFile)
  await assert.rejects(from.create(root, first.token), /失效/)
  const raw = await fs.readFile(packageFile, 'utf8')
  assert.doesNotMatch(raw, /secret|private-source|Password|UPnP|Public|Open|DefaultPort|DoLuaChecksum|45678|pz-share-v2-/)
  assert.equal(vault.size, 1)
  const [handle, key] = [...vault.entries()][0]
  assert(!raw.includes(key))
  assert.equal(await fs.readFile(path.join(sender, 'share-v2', 'signing-key.dat'), 'utf8'), handle)
  assert.equal((await createShareV2(options).inspect(root, profileOnly))?.signer, 'self')
  let imported = await to.inspect(root, profileOnly)
  assert(imported)
  assert.equal(imported.signer, 'unknown')
  assert.equal(imported.fingerprint, first.fingerprint)
  await assert.rejects(to.apply(root, imported.token, 'profile'), /信任/)
  imported = await to.inspect(root, profileOnly)
  assert(imported)
  await assert.rejects(to.trust(root, imported.token, '0'.repeat(64)), /不匹配/)
  await assert.rejects(fs.stat(receiver), /ENOENT/)
  imported = await to.inspect(root, profileOnly)
  assert(imported)
  const trusted = await to.trust(root, imported.token, imported.fingerprint)
  assert.equal(trusted.signer, 'trusted')
  assert.deepEqual(trusted.blockers, [])
  await to.apply(root, trusted.token, 'profile')
  const directory = path.join(receiver, 'mod-profiles')
  const files = await fs.readdir(directory)
  assert.equal(files.length, 1)
  const profile = validateModProfile(JSON.parse(await fs.readFile(path.join(directory, files[0]), 'utf8')))
  assert.equal(profile.binding.sourcePath, null)
  assert.equal(profile.catalog.completeness, 'partial')
  assert.deepEqual(profile.loadout, { modIds: ['Core', 'Addon'], workshopIds: ['100'] })
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'secret-save')
  const alone = await to.prepare(root, { server: null, profileId: profile.id })
  assert.equal(alone.manifest.settings, null)
  assert.deepEqual(alone.manifest.maps, [])
  const joint = await to.prepare(root, { ...outgoing, profileId: profile.id })
  assert.deepEqual(joint.blockers, [])
  const conflict = await to.prepare(root, { ...incoming, profileId: profile.id })
  assert(conflict.blockers.some(msg => msg.includes('不一致')))
  assert.equal((await createShareV2({ ...options, base: receiver }).inspect(root, incoming))?.signer, 'trusted')
  await to.forget(first.fingerprint)
  assert.equal((await to.inspect(root, incoming))?.signer, 'unknown')
})

test('preview correctly compares orders, preserves local-only values and rolls back both server files', async t => {
  const { root, send, from, ini, lua, sentinel } = await fixture(t)
  await send()
  const initial = await from.inspect(root, profileOnly)
  assert(initial && initial.serverBlockers.length)
  const next = await from.inspect(root, incoming, initial.token)
  assert(next)
  assert.deepEqual(next.blockers, [])
  assert.deepEqual(next.serverBlockers, [])
  assert(next.warnings.some(w => w.includes('地图顺序')))
  assert(next.warnings.some(w => w.includes('MOD 顺序')))
  assert(next.changes.some(c => c.key === 'Zombies' && c.before === '2' && c.after === '4'))
  assert.doesNotMatch(JSON.stringify(next), /secret/)
  assert.equal(await fs.readFile(ini, 'utf8'), originalIni)
  const applied = await from.apply(root, next.token, 'server')
  assert(applied.operationId && applied.backupPath)
  const changed = await fs.readFile(ini, 'utf8')
  assert.match(changed, /DefaultPort=39001/)
  assert.match(changed, /Password=secret-local/)
  assert.match(changed, /Map=Foothills;Muldraugh, KY/)
  assert.match(changed, /PVP=true/)
  assert.match(await fs.readFile(lua, 'utf8'), /Zombies = 4, Other = "secret-original"/)
  const after = await from.inspect(root, incoming)
  assert(after && after.changes.length === 0 && after.serverBlockers.length)
  await assert.rejects(from.undo(root, 'wrong'), /找不到/)
  await from.undo(root, applied.operationId)
  assert.equal(await fs.readFile(ini, 'utf8'), originalIni)
  assert.equal(await fs.readFile(lua, 'utf8'), originalLua)
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'secret-save')
})

test('creating a server always uses local private defaults and is undoable', async t => {
  const { root, send, from, server } = await fixture(t)
  await send()
  const review = await from.inspect(root, { server: 'fresh', profileId: null })
  assert(review?.newServer)
  assert.deepEqual(review.serverBlockers, [])
  const result = await from.apply(root, review.token, 'server')
  const file = path.join(server, 'fresh.ini')
  const text = await fs.readFile(file, 'utf8')
  for (const line of ['UPnP=false', 'Public=false', 'Open=false', 'DoLuaChecksum=true']) assert(text.includes(line))
  assert(result.operationId)
  await from.undo(root, result.operationId)
  await assert.rejects(fs.stat(file), /ENOENT/)
  await assert.rejects(fs.stat(path.join(server, 'fresh_SandboxVars.lua')), /ENOENT/)
})

test('recheck detects local configuration drift, MOD drift, map loss, duplicate Mod ID, Build differences and running game', async t => {
  const { root, send, from, ini, addon, customMap, config, mods, setRunning } = await fixture(t)
  await send()
  const stale = await from.inspect(root, incoming)
  assert(stale)
  await fs.appendFile(ini, '\nPasswordChange=local')
  await assert.rejects(from.apply(root, stale.token, 'server'), /变化/)
  const next = await from.inspect(root, incoming)
  assert(next)
  await fs.appendFile(addon, '\nname=Changed')
  await assert.rejects(from.apply(root, next.token, 'server'), /变化/)
  await fs.rename(customMap, customMap + '-moved')
  config.BuildID = '267'
  const diff = await from.inspect(root, incoming)
  assert(diff)
  const violations = diff.blockers.join(' ')
  assert.match(violations, /Build ID/)
  assert.match(violations, /内容指纹/)
  assert.match(violations, /地图目录/)
  await assert.rejects(from.apply(root, diff.token, 'profile'), /内容指纹/)
  await write(path.join(mods, 'Other', '42', 'mod.info'), 'id=Addon')
  const duplicate = await from.inspect(root, incoming)
  assert(duplicate && duplicate.blockers.some(msg => msg.includes('2 个来源')))
  setRunning()
  await assert.rejects(from.apply(root, duplicate.token, 'server'), /游戏仍在运行/)
  assert.equal(await fs.readFile(ini, 'utf8'), originalIni + '\nPasswordChange=local')
})

test('v2 rejects tampering even with a recomputed digest, ambiguous JSON, unsafe fields and inconsistent order', async t => {
  const { packageFile, send } = await fixture(t)
  const { manifest, fingerprint } = await send()
  const raw = await fs.readFile(packageFile)
  const fake = JSON.parse(raw.toString())
  fake.manifest.game.buildId = '12345'
  const { format, schemaVersion } = fake
  fake.integrity.digest = sha(canonicalizeShareValue({ format, schemaVersion, manifest: fake.manifest }))
  assert.throws(() => verifyPackage(Buffer.from(canonicalizeShareValue(fake) + '\n')), /签名校验失败/)
  assert.throws(() => verifyPackage(Buffer.from(raw.toString().replace('{"format"', '{"format":"other","format"'))), /编码/)
  assert.throws(() => validateManifest({ ...manifest, author: 'spoof' }), /字段/)
  assert.throws(() => validateManifest({ ...manifest, maps: [...manifest.maps].reverse() }), /顺序/)
  assert.throws(() => validateManifest({ ...manifest, maps: ['../escape'] }), /无效/)
  assert.throws(() => validateManifest({ ...manifest, mods: [...manifest.mods].reverse() }), /顺序/)
  assert.throws(() => validateManifest({ ...manifest, settings: {
    ini: { ...manifest.settings!.ini, Password: 'private' }, sandbox: {}
  } }), /不允许/)
  assert.throws(() => validateManifest({ ...manifest, settings: {
    ini: manifest.settings!.ini, sandbox: { Zombies: '1 + 2' }
  } }), /格式/)
  assert.throws(() => verifyPackage(Buffer.from('{"schemaVersion":1}')), /v1/)
  const other = signPackage(manifest, generateKeyPairSync('ed25519').privateKey)
  assert.notEqual(verifyPackage(other).fingerprint, fingerprint)
})

test('export and import fail closed on changed files, hardlinks, oversize input and unavailable key protection', async t => {
  const { root, from, to, options, send, server, packageFile, receiver } = await fixture(t)
  const unavailable = createShareV2({ ...options, base: receiver, protect: () => { throw new Error('secret') } })
  const prepare = await unavailable.prepare(root, outgoing)
  await assert.rejects(unavailable.create(root, prepare.token), /保护不可用/)
  await assert.rejects(fs.stat(packageFile), /ENOENT/)
  const outbound = await from.prepare(root, outgoing)
  await fs.appendFile(path.join(server, 'private-source.ini'), '\n#changed')
  await assert.rejects(from.create(root, outbound.token), /变化/)
  await send()
  const confirm = await to.inspect(root, incoming)
  assert(confirm)
  const other = signPackage(confirm.manifest, generateKeyPairSync('ed25519').privateKey)
  await write(packageFile, other)
  await assert.rejects(to.trust(root, confirm.token, confirm.fingerprint), /变化/)
  const next = await from.prepare(root, outgoing)
  await assert.rejects(from.create(root, next.token), /已存在/)
  assert((await fs.readFile(packageFile)).equals(other))
  const linked = packageFile + '.linked'
  await fs.link(packageFile, linked)
  await assert.rejects(to.inspect(root, incoming), /独立/)
  await fs.unlink(linked)
  await fs.truncate(packageFile, SHARE_PACKAGE_MAX_BYTES + 1)
  await assert.rejects(to.inspect(root, incoming), /过大/)
})

test('a FullCopy profile-only export never copies its local binding or authorizes server sync', async t => {
  const { root, from, send, sender, options, packageFile, config, ini } = await fixture(t)
  config.StorageMode = 'FullCopy'
  await send()
  const original = await from.inspect(root, profileOnly)
  assert(original)
  await from.apply(root, original.token, 'profile')
  const directory = path.join(sender, 'mod-profiles')
  const [file] = await fs.readdir(directory)
  const profile = validateModProfile(JSON.parse(await fs.readFile(path.join(directory, file), 'utf8')))
  const standalone = packageFile + '.standalone.pzshare'
  const api = createShareV2({ ...options, pickSave: async () => standalone, pickOpen: async () => standalone })
  const session = await api.prepare(root, { server: null, profileId: profile.id })
  assert.equal(session.fingerprint, original.fingerprint)
  assert.equal(await api.create(root, session.token), standalone)
  const content = await fs.readFile(standalone, 'utf8')
  assert(!content.includes(profile.id) && !content.includes(profile.name))
  const review = await api.inspect(root, incoming)
  assert(review && !review.manifest.settings && !review.manifest.maps.length)
  assert.deepEqual(review.manifest.mods, original.manifest.mods)
  await assert.rejects(api.apply(root, review.token, 'server'), /未包含服务器/)
  assert.equal(await fs.readFile(ini, 'utf8'), originalIni)
})

test('blocks unsafe targets, out-of-order dependencies, and silent signing-key replacement', async t => {
  const { root, from, send, sender, server, config } = await fixture(t)
  config.StorageMode = 'ThinReference'
  await assert.rejects(from.prepare(root, outgoing), /冻结版/)
  config.StorageMode = 'FullCopy'
  config.ShareInstallStatus = 'Quarantined'
  await assert.rejects(from.prepare(root, outgoing), /冻结版/)
  config.ShareInstallStatus = 'Verified'
  await write(path.join(server, 'order.ini'), sourceIni.replace('\\Core;\\Addon', '\\Addon;\\Core'))
  const invalid = await from.prepare(root, { server: 'order', profileId: null })
  assert(invalid.blockers.some(b => b.includes('依赖')))
  await assert.rejects(from.create(root, invalid.token), /依赖/)
  await send()
  const key = path.join(sender, 'share-v2', 'signing-key.dat')
  await write(key, 'unknown-handle')
  await assert.rejects(from.prepare(root, outgoing), /无法解锁/)
  assert.equal(await fs.readFile(key, 'utf8'), 'unknown-handle')
})
