// Start three isolated Electron processes so the real ASAR must read the
// setting before ready. No game, Steam discovery, network or real profile.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import electron from 'electron'

const root = mkdtempSync(join(tmpdir(), 'pz-render-restart-'))
for (const step of ['enable', 'disable', 'restored']) {
  execFileSync(electron, [join(import.meta.dirname, 'rendering-process.mjs'), root, step], {
    windowsHide: true, timeout: 30000, encoding: 'utf8'
  })
  console.log('PASS', step)
}
