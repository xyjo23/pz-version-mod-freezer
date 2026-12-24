'use strict'

// Standalone CommonJS entry in app.asar. Only the main process supplies
// enumerated paths. Synchronous disk operations stay off Electron's UI loop.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { parentPort } = require('node:worker_threads')

const buffer = Buffer.allocUnsafe(512 * 1024)
const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)

function check(file, hashBytes, advance) {
  try {
    const fd = fs.openSync(file, flags)
    try {
      const before = fs.fstatSync(fd, { bigint: true })
      if (!before.isFile() || path.relative(file, fs.realpathSync.native(file))) return 'unreadable'
      // A catalog request is restricted to paths already hashed by this
      // inspection. The caller must also match the returned file identity.
      let sha256 = null
      if (hashBytes) {
        const hash = createHash('sha256')
        let bytes = 0
        while (bytes < before.size) {
          const n = fs.readSync(fd, buffer, 0, buffer.length, null)
          if (!n) return 'unreadable'
          hash.update(buffer.subarray(0, n))
          bytes += n
          advance(n)
        }
        if (BigInt(bytes) !== before.size) return 'unreadable'
        sha256 = hash.digest('hex').toUpperCase()
      }
      const after = fs.lstatSync(file, { bigint: true })
      if (!after.isFile() || after.isSymbolicLink()) return 'unreadable'
      const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode } = after
      const version = { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode }
      for (const key of Object.keys(version)) if (version[key] !== before[key]) return 'unreadable'
      return { version, sha256 }
    } finally { fs.closeSync(fd) }
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unreadable'
  }
}

parentPort.on('message', ({ files, hashBytes }) => {
  let count = 0, nextReport = performance.now() + 2000
  const advance = n => {
    count += n
    const now = performance.now()
    if (now < nextReport) return
    nextReport = now + 2000
    parentPort.postMessage(count)
  }
  parentPort.postMessage(files.map(file => {
    const result = check(file, hashBytes, advance)
    advance(1)
    return result
  }))
})
