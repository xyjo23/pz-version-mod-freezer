// Read-only release inventory. Never signs, installs, opens or uploads anything.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyRelease } from './verify-release.mjs'

export function checkSignatures(rows, requireSigned, thumbprint) {
  assert.equal(rows.length, 3, 'Expected three Windows executables')
  const signed = rows.filter(row => row.status === 'Valid')
  for (const { status } of rows) assert.ok(['NotSigned', 'Valid'].includes(status), 'Invalid Authenticode status: ' + status)
  if (!signed.length && !requireSigned && !thumbprint) return false
  assert.equal(signed.length, 3, 'All three executables must have valid Authenticode signatures')
  const fingerprints = new Set(signed.map(row => row.signer))
  assert.equal(fingerprints.size, 1, 'The three signing certificates differ')
  assert.match(signed[0].signer, /^[A-F0-9]{40}$/, 'Missing certificate thumbprint')
  if (thumbprint) assert.equal(signed[0].signer, thumbprint.toUpperCase(), 'Unexpected signing certificate')
  return true
}

export function signature(file) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    // Windows PowerShell 5.1 cannot import the security module inherited from a PowerShell 7 host.
    '$env:PSModulePath = $PSHOME + "/Modules"',
    '$s = Get-AuthenticodeSignature -LiteralPath $env:PZ_VERIFY_ARTIFACT',
    '[ordered]@{status=$s.Status.ToString(); signer=$s.SignerCertificate.Thumbprint} | ConvertTo-Json -Compress'
  ].join('; ')
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return JSON.parse(execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', timeout: 45000, windowsHide: true, env: { ...process.env, PZ_VERIFY_ARTIFACT: file }
  }))
}

async function audit() {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.match(version, /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/)
  const dir = path.join(root, 'release', version)
  const { fileCount } = verifyRelease()
  const files = ['Setup', 'Portable'].map(kind => 'PZ-Vault-' + kind + '-' + version + '-x64.exe')
  const sums = readFileSync(path.join(dir, 'PZ-Vault-' + version + '-SHA256.txt'), 'utf8').trimEnd().split(/\r?\n/)
  assert.equal(sums.length, files.length)
  const rows = []
  for (const name of [...files, 'win-unpacked/PZVault.exe']) {
    const file = path.join(dir, name)
    const before = lstatSync(file, { bigint: true })
    assert.ok(before.isFile() && before.nlink === 1n)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    const digest = hash.digest('hex').toUpperCase()
    if (files.includes(name)) assert.ok(sums.includes(digest + '  ' + name), 'Checksum mismatch: ' + name)
    const { status, signer } = signature(file)
    const after = lstatSync(file, { bigint: true })
    for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(before[key], after[key])
    rows.push({ name, bytes: Number(before.size), digest, status, signer })
  }
  const signed = checkSignatures(rows, process.argv.includes('--require-signed'), process.env.PZ_VAULT_SIGNER_THUMBPRINT)
  console.log(JSON.stringify({ version, fileCount, signed, preview: version.includes('-'), rows }, null, 2))
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  audit().catch(error => { console.error(error.message); process.exitCode = 1 })
}
