import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sha } from '../src/main/incremental-files'
import { createModDownloads } from '../src/main/mod-download-service'
import { createPackageManager } from '../src/main/mod-package-service'

// An opt-in smoke against public metadata and an open-source release. Never
// launch the game, access real libraries, open a browser or execute the MOD.
async function run() {
  assert.deepEqual(process.argv.slice(2), ['--public'])
  const qa = process.env.PZ_DOWNLOAD_SMOKE_ROOT ?? ''
  assert(path.isAbsolute(qa) && path.relative(qa, await fs.realpath(qa)) === '')
  const root = await fs.mkdtemp(path.join(qa, 'public-'))
  console.log('PUBLIC_QA_ROOT', root)
  const config = {
    ManagerRoot: root, FreezeRoot: path.join(root, 'frozen', 'qa'), GamePath: path.join(root, 'frozen', 'qa', 'game'),
    CachePath: path.join(root, 'frozen', 'qa', 'cache'), ManifestPath: path.join(root, 'frozen', 'qa', 'manifests'),
    ReportPath: path.join(root, 'frozen', 'qa', 'reports'), BackupPath: path.join(root, 'frozen', 'qa', 'backups'),
    Version: '42.21.0', StorageMode: 'FullCopy' as const, BuildID: '25485521'
  }
  const mods = path.join(config.CachePath, 'mods')
  for (const dir of [config.GamePath, mods, config.ManifestPath]) await fs.mkdir(dir, { recursive: true })
  const baseline = path.join(config.ManifestPath, 'mods.sha256.csv')
  const header = '"RelativePath","Length","SHA256"\r\n'
  await fs.writeFile(baseline, header, { flag: 'wx' })
  const settings = {
    root, steam: async () => ({ steamPath: null, workshopPath: null }),
    openExternal: async () => assert.fail('must not open external applications'),
    pickZip: async () => null
  }
  const { api, packageFor } = createModDownloads(settings)
  const manager = createPackageManager({
    base: root, packageFor,
    target: async expected => { assert.equal(expected, config.FreezeRoot); return { config, managerRoot: root } },
    check: async () => {}, checkThin: async () => {}, after: async () => undefined
  })
  async function github(repo: string) {
    const [asset] = (await api.search('GitHub', repo)).filter(a => a.canDownload)
    assert.ok(asset && asset.assetId)
    let task = await api.start(asset.id)
    for (let i = 0; i < 480 && !['failed', 'completed', 'cancelled'].includes(task.status); i++) {
      await delay(250)
      task = (await api.list()).find(x => x.id === task.id)!
    }
    assert.equal(task.status, 'completed', task.error ?? 'download failed')
    const file = await createModDownloads(settings).packageFor(task.id)
    const bytes = await fs.readFile(file.path)
    const job = JSON.parse(await fs.readFile(path.join(path.dirname(file.path), 'task.json'), 'utf8'))
    assert.equal(bytes.length, asset.bytes)
    assert.equal(sha(bytes), task.sha256)
    assert.equal(task.sha256, job.expected)
    console.log('PUBLIC_DOWNLOAD', repo, task.version, asset.bytes, task.sha256)
    const preview = await manager.inspect(config.FreezeRoot, task.id)
    const selected = preview.items.filter(item => !item.blocker)
    const details = { repo, url: asset.page, version: task.version, size: bytes.length, sha256: task.sha256,
      preview: preview.items.map(item => ({ modId: item.modId, files: item.files, blocker: item.blocker })), lua: preview.luaFiles }
    await fs.writeFile(path.join(root, task.id + '.json'), JSON.stringify(details, null, 2))
    assert(selected.length && selected.length === preview.items.length, 'not all installable')
    const ids = selected.map(item => item.id)
    const change = await manager.install(config.FreezeRoot, preview.token, ids, true)
    const installed = await manager.installed(config.FreezeRoot)
    assert.equal(installed.length, selected.length)
    assert.notEqual(await fs.readFile(baseline, 'utf8'), header)
    for (const mod of installed) {
      assert.equal(mod.task.sha256, task.sha256)
      await manager.change(config.FreezeRoot, mod.id, 'uninstall')
    }
    assert.deepEqual(await fs.readdir(mods), [])
    assert.equal(await fs.readFile(baseline, 'utf8'), header)
    return { ...details, receipt: path.relative(root, change.receiptPath), uninstall: true, baselineRestored: true }
  }
  async function steam() {
    const [entry] = await api.search('Steam', '2169435993')
    assert.equal(entry.workshopVerified, true)
    assert.equal(entry.canDownload, false)
    return { id: entry.workshopId, title: entry.title, official: entry.page, verified: true }
  }
  async function nexus() {
    assert.equal(await api.nexusStatus(), 'unconfigured')
    const [matches, files] = await Promise.all([api.search('Nexus', 'bat'), api.search('Nexus', '535')])
    assert(matches.some(match => match.query))
    assert(files.some(file => file.repositoryId === '535' && file.assetId))
    for (const file of files) {
      assert(!file.canDownload)
      await assert.rejects(api.start(file.id))
    }
    return { matching: matches.length, files: files.map(file => ({ name: file.title, id: file.assetId, bytes: file.bytes, detail: file.detail, page: file.page })), guestDownloadBlocked: true }
  }
  const results = await Promise.allSettled([steam(), nexus(), github('codyduong/PlumbingFixed')])
  results.push(...await Promise.allSettled([github('openzomboid/log-extender')]))
  const rows = results.map(r => r.status === 'fulfilled' ? r.value : { error: String(r.reason).slice(0, 200) })
  console.log(JSON.stringify(rows))
  await fs.writeFile(path.join(root, 'public.json'), JSON.stringify(rows, null, 2))
  assert(results.every(r => r.status === 'fulfilled'))
}
run().catch(error => { console.error(error); process.exitCode = 1 })
