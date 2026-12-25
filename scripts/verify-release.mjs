import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Use the exact ASAR reader that wrote the package, including under pnpm's isolated linker.
const builder = createRequire(import.meta.resolve('electron-builder'))
const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')
const root = fileURLToPath(new URL('../', import.meta.url))
const project = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const defaultArchive = path.join(root, 'release', project.version, 'win-unpacked', 'resources', 'app.asar')

function listFiles(archive) {
  asar.uncache(archive)
  const { header, headerSize } = asar.getRawHeader(archive)
  const payloadSize = statSync(archive).size - 8 - headerSize
  const files = new Set()
  function walk(directory, prefix) {
    for (const [name, entry] of Object.entries(directory.files)) {
      const file = prefix + name
      if (!name || name === '.' || name === '..' || /[\\/:\0]/.test(name) || 'link' in entry || entry.unpacked) {
        throw new Error(`Invalid or external ASAR member: ${file}`)
      }
      if (entry.files) {
        walk(entry, `${file}/`)
        continue
      }
      const offset = Number(entry.offset)
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(entry.size) ||
          entry.size <= 0 || offset + entry.size > payloadSize) {
        throw new Error(`Empty or truncated ASAR member: ${file}`)
      }
      files.add(file)
    }
  }
  walk(header, '')
  return files
}

export function verifyRelease(asarPath = defaultArchive) {
  const archive = path.resolve(asarPath)
  const files = listFiles(archive)
  const problems = []
  const required = new Set(['package.json', 'assets/app-icon.png', 'out/main/index.js', 'src/main/scan-worker.cjs', 'out/preload/index.js', 'out/renderer/index.html'])
  const read = (file) => asar.extractFile(archive, path.normalize(file), false).toString('utf8')

  if (files.has('package.json')) {
    const manifest = JSON.parse(read('package.json'))
    for (const field of ['name', 'version', 'main']) {
      if (manifest[field] !== project[field]) problems.push(`package.json ${field} must be ${project[field]}`)
    }
  }

  // The renderer currently has one Vite entry. Reject stale chunks, even if the names look valid.
  const html = files.has('out/renderer/index.html') ? read('out/renderer/index.html') : ''
  const entries = {
    js: html.match(/src=["']\.\/assets\/(index-[\w-]+\.js)["']/)?.[1],
    css: html.match(/href=["']\.\/assets\/(index-[\w-]+\.css)["']/)?.[1]
  }
  for (const [extension, asset] of Object.entries(entries)) {
    if (!asset) {
      problems.push(`Missing renderer ${extension} reference in index.html`)
      continue
    }
    const file = `out/renderer/assets/${asset}`
    required.add(file)
    if (extension === 'css' && files.has(file)) {
      for (const [, font] of read(file).matchAll(/url\(["']?\.\/(inter-[\w-]+\.woff2)["']?\)/g)) {
        required.add(`out/renderer/assets/${font}`)
      }
    }
  }

  // electron-builder flattens this project's production dependencies under node_modules.
  const modules = new Set(Object.keys(project.dependencies))
  for (const name of modules) {
    const file = `node_modules/${name}/package.json`
    required.add(file)
    if (!files.has(file)) continue
    const manifest = JSON.parse(read(file))
    if (manifest.name !== name) problems.push(`Mismatched dependency name in ${file}`)
    for (const dep of Object.keys(manifest.dependencies ?? {})) modules.add(dep)
  }
  // yazl uses the CommonJS entry. Do not permit arbitrary additional JS
  // modules by extension elsewhere in the application or its dependencies.
  if (modules.has('buffer-crc32')) {
    required.add('node_modules/buffer-crc32/dist/index.cjs')
    required.add('node_modules/buffer-crc32/dist/index.mjs')
  }
  for (const file of required) {
    if (!files.has(file)) problems.push(`Missing: ${file}`)
  }
  for (const file of files) {
    if (required.has(file) || (file === 'node_modules/ws/wrapper.mjs' && modules.has('ws'))) continue
    if (modules.has('buffer-crc32') && /^node_modules\/buffer-crc32\/dist\/index\.d\.[cm]ts$/.test(file)) continue
    const dependency = file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/)
    if (dependency && modules.has(dependency[1]) && !dependency[2].includes('node_modules/') &&
        /(?:^LICENSE|\.(?:js|css|scss|ts|json|map|woff2))$/.test(dependency[2])) continue
    problems.push(`Unexpected: ${file}`)
  }
  if (problems.length) throw new Error(`Release verification failed for ${archive}\n${problems.join('\n')}`)
  return { fileCount: files.size }
}

function check(archive) {
  const { fileCount } = verifyRelease(archive)
  console.log(`Release verified: ${fileCount} files in ${archive}`)
}

export default function afterPack({ appOutDir }) {
  check(path.join(appOutDir, 'resources', 'app.asar'))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    check(process.argv[2] ?? defaultArchive)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
