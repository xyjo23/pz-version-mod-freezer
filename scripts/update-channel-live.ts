// Explicitly opt in to public network traffic. The service still selects
// the latest stable release. Neither mode can execute the downloaded file.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createLauncherUpdate, newer } from '../src/main/launcher-update'

async function verify() {
  const version = JSON.parse(await readFile('package.json', 'utf8')).version
  const expected = process.argv[2]
  const download = process.argv[3] === '--download'
  if (expected && !/^\d+\.\d+\.\d+$/.test(expected)) throw new Error('请指定要对照的稳定版号。')
  if (download && !expected) throw new Error('下载验证必须指定稳定版号。')
  const base = await mkdtemp(path.join(tmpdir(), 'pz-channel-'))
  try {
    for (const portable of [true, false]) {
      const service = (current: string) => createLauncherUpdate({
        current, base, portable, confirm: async () => false,
        assertReady: async () => assert.fail('unexpected installation'),
        launch: async () => assert.fail('unexpected execution')
      })
      const stable = await service(version).check()
      console.log('Latest', stable.version, 'current', version, 'available', stable.available)
      assert.equal(stable.available, newer(version, stable.version))
      if (!expected) continue
      assert.equal(stable.version, expected)
      // Exercise the upgrade path without running or installing an older program.
      const api = service('0.0.0')
      const release = await api.check()
      assert.equal(release.version, expected)
      assert.ok(release.available && release.sha256)
      console.log('Manifest', release.name, release.sha256)
      if (download) {
        const ready = await api.download(expected)
        assert.equal(ready.ready, true)
        assert.equal(await api.install(expected), false)
        const cached = await service('0.0.0').check()
        assert.equal(cached.sha256, release.sha256)
        assert.ok(cached.ready)
        console.log('Verified public download and cache', release.name)
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}
verify().catch(error => {
  console.error('Public channel check failed:', error.message, error.cause?.code ?? '')
  process.exitCode = 1
})
