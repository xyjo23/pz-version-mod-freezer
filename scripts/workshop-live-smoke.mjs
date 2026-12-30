// Opt in with --public. No preload, account state, real Steam directories, external app or ZIP.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, net } from 'electron'

const root = mkdtempSync(path.join(tmpdir(), 'vault-workshop-public-'))
app.setPath('userData', root)
const timer = setTimeout(() => { console.error('PUBLIC_WORKSHOP_TIMEOUT'); app.exit(1) }, 160000)

async function run() {
  assert.deepEqual(process.argv.slice(2), ['--public'], 'Use --public to allow public Workshop lookups.')
  await app.whenReady()
  const { createModDownloads } = await import('../src/main/mod-download-service.ts')
  const settings = {
    root, steam: async () => ({ steamPath: null, workshopPath: null }),
    openExternal: async () => assert.fail('No Steam or browser launch'),
    pickZip: async () => assert.fail('No local package access')
  }
  const filter = { query: 'Brita', category: 'Weapons', sort: 'lastupdated', build: 'Build 42', page: 1 }
  const offline = createModDownloads({
    ...settings, workshopRequest: async () => { throw new Error('offline fixture') }
  })
  const fallback = await offline.api.workshopBrowse(filter)
  assert.ok(fallback.warning && !fallback.items.length && fallback.total === undefined)
  assert.equal(new URL(fallback.official.page).searchParams.get('searchtext'), filter.query)
  assert.equal(offline.lookupWorkshopId(fallback.official.id), undefined)
  console.log('WORKSHOP_OFFLINE_PASS')

  const { api, lookupWorkshopId } = createModDownloads({
    ...settings,
    workshopRequest: (url, options) => net.fetch(url, { ...options, credentials: 'omit', redirect: 'error' })
  })
  const pages = []
  for (const page of [1, 2]) {
    const result = await api.workshopBrowse({ ...filter, page })
    assert.equal(result.warning, undefined, result.warning)
    assert.equal(result.page, page)
    assert.ok(result.pages >= 2 && result.total >= 16 && result.items.length)
    const url = new URL(result.official.page)
    assert.equal(url.origin, 'https://steamcommunity.com')
    assert.equal(url.searchParams.get('p'), String(page))
    assert.deepEqual(url.searchParams.getAll('requiredtags[]'), [filter.build, filter.category])
    for (const entry of result.items) {
      assert.equal(entry.source, 'Steam')
      assert.equal(entry.canDownload, false)
      assert.equal(lookupWorkshopId(entry.id), entry.workshopId)
      assert.ok(entry.workshopPreview && entry.title && entry.workshopId)
    }
    pages.push(result)
    console.log('WORKSHOP_PUBLIC_PAGE', page, result.pages, result.total, result.items.length)
  }
  const seen = new Set(pages[0].items.map(item => item.workshopId))
  assert(pages[1].items.some(item => !seen.has(item.workshopId)))
  const candidates = pages.flatMap(page => page.items).filter(item => item.workshopPreview.cover)
  let covered
  for (const entry of candidates.slice(0, 4)) {
    const data = await api.workshopCover(entry.id)
    if (!data) continue
    assert.match(data, /^data:image\/(?:jpeg|png|webp|gif);base64,/)
    console.log('WORKSHOP_PUBLIC_COVER', entry.workshopId, data.split(';')[0], data.length)
    covered = entry
    break
  }
  assert.ok(covered, 'No verified thumbnail within the first four candidates')
  const [detail] = await api.search('Steam', covered.workshopId)
  assert.equal(detail.workshopVerified, true)
  assert.equal(detail.workshopId, covered.workshopId)
  assert.equal(detail.canDownload, false)
  await assert.rejects(api.start(detail.id), /官方/)
  assert.equal((await api.list()).length, 0)
  console.log('WORKSHOP_PUBLIC_PASS', detail.workshopId, detail.title)
}

run().then(() => { clearTimeout(timer); app.exit(0) }, error => {
  clearTimeout(timer)
  console.error(error)
  app.exit(1)
})
