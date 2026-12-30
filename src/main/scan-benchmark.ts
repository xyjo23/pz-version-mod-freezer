// pnpm exec tsx src/main/scan-benchmark.ts [trusted-reference-checkout]
// Only synthetic files are created. No Electron boot, launch or Steam lookup.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { GameIdentity } from '../shared/types'

const game: GameIdentity = {
  version: '42.23.0', revision: 'test', buildId: 'fixture', jarSha256: null,
  status: 'verified', source: 'binary', cachedVersion: null, cachedRevision: null, evidence: []
}
const count = 256
const names = Array.from({ length: count }, (_, i) => 'Fixture' + i)
const header = '"RelativePath","Length","SHA256"'

async function fixture(base: string) {
  const rows = { game: [header], mods: [header] }
  const write = async (root: keyof typeof rows, file: string, data: string, tracked = true) => {
    const target = path.join(base, root, file)
    await fs.writeFile(target, data, { flag: 'wx' })
    if (tracked) rows[root].push('"' + file + '","' + Buffer.byteLength(data) + '","' +
      createHash('sha256').update(data).digest('hex') + '"')
  }
  for (const name of names) {
    const folder = name + '/42'
    await fs.mkdir(path.join(base, 'mods', folder, 'media', 'lua'), { recursive: true })
    await fs.mkdir(path.join(base, 'game', name), { recursive: true })
    await write('mods', folder + '/mod.info', 'id=' + name + '\n')
    for (let n = 0; n < 20; n++) {
      const payload = 'return "' + name + ':' + n + '"\n' + ' '.repeat(n === 0 ? 64 * 1024 : 512)
      await write('mods', folder + '/media/lua/test-' + n + '.lua', payload, n < 18)
      if (n < 16) await write('game', name + '/file-' + n + '.txt', payload)
    }
  }
  for (const root of ['game', 'mods'] as const) {
    await fs.writeFile(path.join(base, root + '.csv'), rows[root].join('\n') + '\n')
  }
}

async function load(checkout: string) {
  const source = (file: string) => pathToFileURL(path.resolve(checkout, 'src', 'main', file + '.ts')).href
  const { ScanDigests }: typeof import('./scan-digests') = await import(source('scan-digests'))
  const { watchScan }: typeof import('./scan-activity') = await import(source('scan-activity'))
  const { verifyRoot }: typeof import('./integrity-verify') = await import(source('integrity-verify'))
  const { discoverLocalMods }: typeof import('./mod-resolver') = await import(source('mod-resolver'))
  const { buildModCatalog }: typeof import('./mod-catalog') = await import(source('mod-catalog'))
  return async (base: string) => {
    const start = performance.now()
    const scan = new ScanDigests(4096)
    const result = await watchScan(async () => {
      const verify = (root: 'game' | 'mods') => verifyRoot(path.join(base, root), path.join(base, root + '.csv'), scan, root)
      const core = await verify('game')
      const mod = await verify('mods')
      const checked = performance.now()
      const mods = await discoverLocalMods(path.join(base, 'mods'), game.version)
      const discovered = performance.now()
      const catalog = await buildModCatalog({
        source: 'Frozen', sourceLabel: 'benchmark', catalogPath: path.join(base, 'catalog.json'), game, mods, scan
      })
      return { core, mod, catalog, checked, discovered }
    })
    const end = performance.now()
    const { core, mod, catalog, checked, discovered } = result
    assert.deepEqual(core, { checked: count * 16, added: [], missing: [], changed: [], unreadable: [] })
    assert.deepEqual({ ...mod, added: mod.added.length },
      { checked: count * 19, added: count * 2, missing: [], changed: [], unreadable: [] })
    assert.deepEqual(scan.threaded, { verified: count * 35, catalog: count * 19, fallbacks: 0 })
    assert.equal(catalog.summary.files, count * 21)
    assert.equal(catalog.completeness, 'complete')
    assert.equal(scan.pending, 0)
    return {
      proof: { digest: catalog.catalogDigest, summary: catalog.summary, mods: catalog.mods, mod, reused: scan.summary() },
      ms: { integrity: Math.round(checked - start), discovery: Math.round(discovered - checked),
        catalogAndClose: Math.round(end - discovered), total: Math.round(end - start) }
    }
  }
}

const paths = process.argv[2] ? [process.argv[2], process.cwd()] : [process.cwd()]
const checks = await Promise.all(paths.map(load))
const temp = await fs.realpath(os.tmpdir())
const base = await fs.mkdtemp(path.join(temp, 'vault-scan-bench-'))
try {
  await fixture(base)
  const times = checks.map(() => [] as number[])
  let reference: Awaited<ReturnType<typeof checks[number]>>['proof'] | undefined
  for (let round = 0; round < 4; round++) {
    const order = [...checks.keys()]
    if (round % 2) order.reverse()
    for (const i of order) {
      const { proof, ms } = await checks[i](base)
      reference ??= proof
      assert.deepEqual(proof, reference)
      times[i].push(ms.total)
      console.log({ round: round + 1, version: i + 1 === checks.length ? 'current' : 'reference', ms })
    }
  }
  console.log({ verified: count * 35, catalog: reference?.summary.files, reused: reference?.reused,
    digest: reference?.digest, meansMs: times.map(list => list.reduce((a, b) => a + b) / list.length) })
} finally {
  assert.equal(path.dirname(base), temp)
  assert.match(path.basename(base), /^vault-scan-bench-[a-zA-Z0-9]+$/)
  await fs.rm(base, { recursive: true, force: true, maxRetries: 3 })
}
