import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyRelease } from './verify-release.mjs'

// The full 7-Zip binary can read NSIS containers. electron-builder's 7za cannot.
const builder = createRequire(import.meta.resolve('electron-builder'))
const tools = createRequire(builder.resolve('app-builder-lib'))
const sevenZip = path.join(path.dirname(tools.resolve('electron-winstaller/package.json')), 'vendor', '7z.exe')
const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const output = path.join(root, 'release', version)
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()
const reference = path.join(output, 'win-unpacked', 'resources', 'app.asar')
verifyRelease(reference)
const expected = digest(reference)

function checkInstaller(kind) {
  const filename = `PZ-Vault-${kind}-${version}-x64.exe`
  const exe = path.join(output, filename)
  const dir = mkdtempSync(path.join(tmpdir(), 'pz-vault-verify-'))
  const payload = path.join(dir, 'app-64.7z')
  const archive = path.join(dir, 'app.asar')
  const notices = ['LICENSE', 'THIRD_PARTY_LICENSES.md']
  const run = (...args) => execFileSync(sevenZip, args, { windowsHide: true, encoding: 'utf8' })
  try {
    run('e', exe, '$PLUGINSDIR\\app-64.7z', `-o${dir}`, '-y')
    const listing = run('l', '-slt', payload)
    if (/^Path = .*\.(?:class|jar|pzshare|pzprofile|pzbackup|partial|db|dmp|log|pem|pfx)\s*$/im.test(listing)) {
      throw new Error(`Unexpected game or user file in ${filename}`)
    }
    run('e', payload, 'resources\\app.asar', `-o${dir}`, '-y')
    for (const file of notices) {
      run('e', payload, 'resources\\' + file, `-o${dir}`, '-y')
      if (digest(path.join(dir, file)) !== digest(path.join(root, file))) throw new Error(`Invalid ${file} in ${filename}`)
    }
    if (digest(archive) !== expected) throw new Error(`ASAR differs in ${filename}`)
    console.log(`Verified ${filename} against app.asar SHA-256 ${expected}`)
    return `${digest(exe)}  ${filename}`
  } finally {
    for (const file of [archive, payload, ...notices.map(file => path.join(dir, file))]) {
      try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    rmdirSync(dir)
  }
}

const checksums = ['Setup', 'Portable'].map(checkInstaller)
writeFileSync(path.join(output, `PZ-Vault-${version}-SHA256.txt`), checksums.join('\n') + '\n')
