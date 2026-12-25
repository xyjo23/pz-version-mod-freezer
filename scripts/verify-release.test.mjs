import { checkSignatures, signature } from './audit-win.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import afterPack, { verifyRelease } from './verify-release.mjs'

const builder = createRequire(import.meta.resolve('electron-builder'))
const { createPackage } = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')
const project = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const verifier = fileURLToPath(new URL('./verify-release.mjs', import.meta.url))

// Only tiny synthetic files enter the fixture. No installed game or prior release is needed.
async function fixture(t, changes = {}) {
  const appOutDir = mkdtempSync(path.join(tmpdir(), 'pz-vault-pack-'))
  t.after(() => rmSync(appOutDir, { recursive: true, force: true }))
  const source = path.join(appOutDir, 'source')
  const archive = path.join(appOutDir, 'resources', 'app.asar')
  const files = {
    'package.json': JSON.stringify(project),
    'assets/app-icon.png': 'icon',
    'out/main/index.js': 'main',
    'src/main/scan-worker.cjs': 'worker',
    'out/preload/index.js': 'preload',
    'out/renderer/index.html': '<script src="./assets/index-ab42.js"></script><link href="./assets/index-cd91.css">',
    'out/renderer/assets/index-ab42.js': 'renderer',
    'out/renderer/assets/index-cd91.css': '@font-face{src:url(./inter-latin-ABcd12.woff2)}',
    'out/renderer/assets/inter-latin-ABcd12.woff2': 'font',
    'node_modules/pend/package.json': '{"name":"pend"}',
    'node_modules/pend/index.js': 'dependency',
    'node_modules/buffer-crc32/package.json': '{"name":"buffer-crc32"}',
    'node_modules/buffer-crc32/dist/index.cjs': 'fixture',
    'node_modules/buffer-crc32/dist/index.mjs': 'fixture',
    'node_modules/buffer-crc32/dist/index.d.cts': 'fixture',
    'node_modules/buffer-crc32/dist/index.d.mts': 'fixture'
  }
  for (const name of Object.keys(project.dependencies)) {
    const dependencies = name === 'yauzl' ? { pend: '~1.2.0' } : name === 'yazl' ? { 'buffer-crc32': '^1.0.0' } : {}
    files[`node_modules/${name}/package.json`] = JSON.stringify({ name, dependencies })
  }
  Object.assign(files, changes)
  for (const [relative, content] of Object.entries(files)) {
    if (content === null) continue
    const file = path.join(source, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  await createPackage(source, archive)
  return { archive, appOutDir, fileCount: Object.keys(files).length }
}

test('valid production archive passes the programmatic, afterPack and CLI checks', async (t) => {
  const { archive, appOutDir, fileCount } = await fixture(t)
  assert.deepEqual(verifyRelease(archive), { fileCount })
  assert.doesNotThrow(() => afterPack({ appOutDir }))
  const result = spawnSync(process.execPath, [verifier, archive], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('a release missing the scan worker is rejected', async t => {
  const { archive } = await fixture(t, { 'src/main/scan-worker.cjs': null })
  assert.throws(() => verifyRelease(archive), /Missing: src\/main\/scan-worker\.cjs/)
})

test('reports the historical class-smoke, e2e and regression leaks together', async (t) => {
  const leaks = [
    'out/class-smoke/zombie/GameWindow.class',
    'out/class-smoke/zombie/ZomboidFileSystem.class',
    'out/class-smoke/zombie/gameStates/MainScreenState.class',
    'out/e2e/quick-migration-e2e.js',
    'out/mod-smoke/mod-resolver.js',
    'out/regression/quick-migration-regression.js'
  ]
  const { archive, appOutDir } = await fixture(t, Object.fromEntries(leaks.map((name) => [name, 'fixture'])))
  assert.throws(() => afterPack({ appOutDir }), /Unexpected/)
  const result = spawnSync(process.execPath, [verifier, archive], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  for (const leak of leaks) assert.ok(result.stderr.includes(leak), result.stderr)
})

test('rejects unreferenced renderer assets, game code, undeclared packages and extra root files', async (t) => {
  const leaks = [
    'out/renderer/assets/index-obsolete.js',
    'out/renderer/assets/Test.CLASS',
    'node_modules/pend/game.jar',
    'node_modules/unknown/index.js',
    'out/main/check.test.js',
    'save.json'
  ]
  const { archive } = await fixture(t, Object.fromEntries(leaks.map((name) => [name, 'fixture'])))
  assert.throws(() => verifyRelease(archive), (error) => leaks.every((name) => error.message.includes(name)))
})

test('rejects mismatched versions and missing production files', async (t) => {
  const { archive } = await fixture(t, {
    'package.json': JSON.stringify({ ...project, version: '0.0.0-invalid' }),
    'out/main/index.js': null,
    'out/renderer/assets/index-ab42.js': null,
    'out/renderer/assets/inter-latin-ABcd12.woff2': null,
    'node_modules/pend/package.json': null
  })
  assert.throws(() => verifyRelease(archive), (error) =>
    ['package.json version', 'out/main/index.js', 'index-ab42.js', 'inter-latin-ABcd12.woff2', 'node_modules/pend/package.json']
      .every((name) => error.message.includes(name)))
})

test('does not reuse a cached passing result after ASAR truncation', async (t) => {
  const { archive } = await fixture(t)
  verifyRelease(archive)
  truncateSync(archive, statSync(archive).size - 1)
  assert.throws(() => verifyRelease(archive), /truncated/)
})

test('Windows inventory distinguishes unsigned previews, invalid signatures and a single pinned signer', () => {
  const valid = { status: 'Valid', signer: 'A'.repeat(40) }
  const unsigned = { status: 'NotSigned', signer: null }
  const three = row => [row, row, row]
  assert.equal(checkSignatures(three(unsigned), false), false)
  assert.throws(() => checkSignatures(three(unsigned), true))
  assert.throws(() => checkSignatures(three(unsigned), false, valid.signer))
  assert.equal(checkSignatures(three(valid), true, valid.signer.toLowerCase()), true)
  assert.throws(() => checkSignatures([valid, unsigned, valid], false))
  assert.throws(() => checkSignatures([valid, { ...valid, signer: 'B'.repeat(40) }, valid], false))
  assert.throws(() => checkSignatures(three(valid), true, 'B'.repeat(40)))
  assert.throws(() => checkSignatures(three({ ...valid, status: 'HashMismatch' }), false))
})

test('requires the runtime checksum module for world ZIPs and rejects unrelated entry points', async t => {
  const { archive } = await fixture(t, {
    'node_modules/buffer-crc32/dist/index.cjs': null,
    'node_modules/buffer-crc32/dist/extra.mjs': 'unwanted',
    'node_modules/pend/dist/index.cjs': 'unwanted'
  })
  assert.throws(() => verifyRelease(archive), error =>
    error.message.includes('Missing: node_modules/buffer-crc32/dist/index.cjs') &&
    error.message.includes('Unexpected: node_modules/buffer-crc32/dist/extra.mjs') &&
    error.message.includes('Unexpected: node_modules/pend/dist/index.cjs'))
})

test('Windows signature probe uses its own built-in modules even under a PowerShell 7 host',
  { skip: process.platform !== 'win32' }, t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pz-audit-win-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, "unsigned [测试] 'sample'.ps1")
    writeFileSync(file, '# inert unsigned fixture')
    assert.deepEqual(signature(file), { status: 'NotSigned', signer: null })
  })
