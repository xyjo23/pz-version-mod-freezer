// pnpm exec tsx scripts/update-artifacts-fixture.ts (after dist:win).
// Offline rehearsal only. No fetch, shell or process launch is performed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { checkedDirectory, inspectPath } from '../src/main/incremental-files'
import { createLauncherUpdate } from '../src/main/launcher-update'

const root = fileURLToPath(new URL('../', import.meta.url))
const version: string = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version
assert.match(version, /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/)
const output = path.join(root, 'release', version)
await checkedDirectory(output)
const manifestFile = path.join(output, 'PZ-Vault-' + version + '-SHA256.txt')
const manifestStat = await inspectPath(manifestFile)
assert.ok(manifestStat?.isFile() && manifestStat.size <= 8192n)
const lines = (await fs.readFile(manifestFile, 'utf8')).trimEnd().split(/\r?\n/)
assert.equal(lines.length, 2, 'Expected one Setup and one Portable checksum')

// The updater must reject preview releases. Only the injected responses use
// stable-channel names. Original filenames, contents and checksums stay intact.
const stable = version.split('-')[0]
const project = 'https://github.com/xyjo23/pz-version-mod-freezer/releases/'
const cdn = 'https://release-assets.githubusercontent.com/offline-fixture/'
const download = project + 'download/v' + stable + '/'
const manifestName = 'PZ-Vault-' + stable + '-SHA256.txt'
async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex').toUpperCase()
}
type Artifact = { kind: 'Setup' | 'Portable'; source: string; sha: string; size: number; name: string }
const artifacts: Artifact[] = []
for (const kind of ['Setup', 'Portable'] as const) {
  const filename = 'PZ-Vault-' + kind + '-' + version + '-x64.exe'
  const source = path.join(output, filename)
  const stat = await inspectPath(source)
  assert.ok(stat && stat.isFile() && stat.size > 2n && stat.size <= 384n * 1024n * 1024n, filename)
  const sha = await digest(source)
  assert.ok(lines.includes(sha + '  ' + filename), 'Checksum mismatch for ' + filename)
  artifacts.push({ kind, source, sha, size: Number(stat.size), name: filename.replace(version, stable) })
}
const manifest = artifacts.map(item => item.sha + '  ' + item.name + '\n').join('')

async function exercise(base: string, artifact: Artifact) {
  const { kind, name, size, sha, source } = artifact
  const folder = path.join(base, 'launcher-updates', sha)
  const cached = path.join(folder, name)
  const portable = kind === 'Portable'
  let approved = false, busy = false, stale = false, transfers = 0, handoffs = 0
  let tag = stable
  const events: string[] = []
  const open = () => createLauncherUpdate({
    base, portable, current: stable + '-preview.1',
    request: async (input, init) => {
      assert.equal(init?.credentials, 'omit')
      assert.equal(init?.redirect, 'manual')
      const url = String(input)
      if (url === project + 'latest') {
        events.push('lookup')
        return Response.redirect(project + 'tag/v' + tag, 302)
      }
      if (url === download + name || url === download + manifestName) {
        return Response.redirect(cdn + url.slice(download.length), 302)
      }
      if (url === cdn + manifestName) {
        events.push('manifest')
        return new Response(stale ? manifest.replace(sha, '0'.repeat(64)) : manifest)
      }
      assert.equal(url, cdn + name)
      transfers++
      const stream = createReadStream(source, { highWaterMark: 256 * 1024 })
      const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>
      return new Response(body, { headers: { 'content-length': String(size) } })
    },
    confirm: async release => {
      events.push('confirm')
      assert.equal(release.name, name)
      assert.equal(release.sha256, sha)
      assert.equal(release.portable, portable)
      assert.ok(release.ready)
      return approved
    },
    assertReady: async () => {
      events.push('idle')
      if (busy) throw new Error('fixture busy')
    },
    launch: async file => {
      // Observe the handoff path and bytes without executing either EXE.
      events.push('handoff')
      assert.equal(file, cached)
      assert.equal(await digest(file), sha)
      handoffs++
    }
  })
  const api = open()
  tag = stable + '-preview.1'
  await assert.rejects(api.check(), /版本号/)
  tag = stable
  const checked = await api.check()
  assert.ok(checked.available && !checked.ready)
  assert.equal(checked.sha256, sha)
  await assert.rejects(api.install(stable), /请先下载/)
  let progress = 0
  const ready = await api.download(stable, row => {
    assert.equal(row.totalBytes, size)
    assert.ok(row.completedBytes > progress && row.completedBytes <= size)
    progress = row.completedBytes
  })
  assert.ok(ready.ready)
  assert.equal(progress, size)
  const restarted = open()
  assert.ok((await restarted.check()).ready)
  assert.ok((await restarted.download(stable)).ready)
  assert.equal(transfers, 1)
  events.length = 0
  assert.equal(await restarted.install(stable), false)
  assert.deepEqual(events, ['confirm'])
  approved = busy = true
  await assert.rejects(restarted.install(stable), /fixture busy/)
  busy = false
  stale = true
  await assert.rejects(restarted.install(stable), /变化/)
  stale = false

  // Change just one byte in the temporary cache without changing its size.
  const stat = await inspectPath(cached)
  assert.ok(stat?.isFile() && stat.nlink === 1n && Number(stat.size) === size)
  const handle = await fs.open(cached, 'r+')
  try {
    const byte = Buffer.alloc(1)
    assert.equal((await handle.read(byte, 0, 1, size - 1)).bytesRead, 1)
    byte[0] ^= 1
    assert.equal((await handle.write(byte, 0, 1, size - 1)).bytesWritten, 1)
    await handle.sync()
  } finally { await handle.close() }
  await assert.rejects(restarted.install(stable), /校验不通过/)
  assert.equal(handoffs, 0)
  assert.equal((await restarted.check()).ready, false)
  assert.ok((await restarted.download(stable)).ready)
  assert.equal(transfers, 2)
  assert.deepEqual(await fs.readdir(folder), [name])
  events.length = 0
  assert.ok(await restarted.install(stable))
  assert.deepEqual(events, ['confirm', 'idle', 'lookup', 'manifest', 'idle', 'handoff'])
  assert.equal(handoffs, 1)
  assert.equal(await digest(source), sha)
  return { kind, size, sha, transfers, simulatedHandoffs: handoffs }
}

const temp = path.resolve(tmpdir())
const base = await fs.mkdtemp(path.join(temp, 'pz-vault-offline-updates-'))
try {
  const results = []
  for (const item of artifacts) results.push(await exercise(base, item))
  console.log('OFFLINE_UPDATE_ARTIFACTS_PASS', JSON.stringify({ version, simulatedStable: stable, results, executed: false }))
} finally {
  assert.equal(path.dirname(path.resolve(base)), temp)
  assert.ok(path.basename(base).startsWith('pz-vault-offline-updates-'))
  await checkedDirectory(base)
  await fs.rm(base, { recursive: true, force: true, maxRetries: 4 })
}
