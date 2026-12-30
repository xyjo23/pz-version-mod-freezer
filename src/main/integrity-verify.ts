import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { assertSegment, checkedDirectory, inspectPath } from './incremental-files'
import { sameVersion as stable, type ScanDigests } from './scan-digests'
import { ScanPool } from './scan-pool'
import { assertScanActive, scanCounts, scanProgress } from './scan-activity'

type ManifestEntry = { relativePath: string; bytes: number; sha256: string }
export type RootVerification = { checked: number; missing: string[]; changed: string[]; added: string[]; unreadable: string[] }
type Finding = 'missing' | 'changed' | 'unreadable'

export class MissingManifest extends Error {}
export class UnsafeIntegrityPath extends Error {}
export class InterruptedVerification extends Error {}

const key = (file: string) => file.toLowerCase()

async function safeDirectory(folder: string) {
  try { return await checkedDirectory(folder, true) }
  catch { throw new UnsafeIntegrityPath('目录不可用或包含链接，请检查 ' + folder) }
}

export async function parseManifest(manifestPath: string) {
  assertScanActive()
  scanProgress('manifest')
  if (!await safeDirectory(path.dirname(manifestPath))) throw new MissingManifest()
  const stat = await fs.lstat(manifestPath, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') throw new MissingManifest()
    throw error
  })
  if (!stat.isFile() || stat.nlink !== 1n) throw new UnsafeIntegrityPath('基线清单必须是独立文件。')
  const raw = await fs.readFile(manifestPath, 'utf8')
  if (!stable(stat, await fs.lstat(manifestPath, { bigint: true }))) throw new UnsafeIntegrityPath('读取期间基线文件已变化。')
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0] !== '"RelativePath","Length","SHA256"') throw new Error('基线清单标题无效。')
  const rows: ManifestEntry[] = []
  const seen = new Set<string>()
  for (let index = 1; index < lines.length; index++) {
    if (index % 1024 === 0) { await yieldLoop(); assertScanActive(); scanProgress() }
    const line = lines[index]
    if (!line.trim()) continue
    const match = /^"([^"]+)","(\d+)","([A-Fa-f0-9]{64})"$/.exec(line)
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('基线清单第 ' + (index + 1) + ' 行格式无效。')
    const parts = match[1].split(/[\\/]/)
    try { parts.forEach(assertSegment) }
    catch { throw new UnsafeIntegrityPath('基线清单第 ' + (index + 1) + ' 行不是有效的相对路径。') }
    const relativePath = parts.join(path.sep)
    const id = key(relativePath)
    if (seen.has(id)) throw new Error('基线清单包含重复路径 ' + relativePath)
    seen.add(id)
    rows.push({ relativePath, bytes: Number(match[2]), sha256: match[3].toUpperCase() })
  }
  return { rows, stat }
}

// Only open regular files actually enumerated below the checked root. Never
// follow a manifest path through a junction, including links absent from the CSV.
async function inventory(root: string) {
  assertScanActive()
  scanProgress('directory')
  const files = new Map<string, string>()
  if (!await safeDirectory(root)) return files
  const pending = ['']
  const list = async (folder: string) => {
    const current = path.join(root, folder)
    if (folder && !(await fs.lstat(current)).isDirectory()) throw new UnsafeIntegrityPath('核对期间目录变化 ' + current)
    return fs.readdir(current, { withFileTypes: true })
  }
  // Keep directory I/O bounded. Process each batch in discovery order so
  // conflicts and errors are deterministic even with out-of-order reads.
  for (let next = 0; next < pending.length;) {
    assertScanActive()
    const folders = pending.slice(next, next + 4)
    next += folders.length
    const batch = await Promise.allSettled(folders.map(list))
    scanProgress()
    for (const [i, result] of batch.entries()) {
      if (result.status === 'rejected') throw result.reason
      for (const entry of result.value) {
        const relative = path.join(folders[i], entry.name)
        if (entry.isDirectory()) pending.push(relative)
        else if (entry.isFile()) {
          const id = key(relative)
          if (files.has(id)) throw new UnsafeIntegrityPath('目录中存在重复路径 ' + relative)
          files.set(id, relative)
        } else throw new UnsafeIntegrityPath('拒绝链接或非常规文件 ' + relative)
      }
    }
  }
  return files
}

async function verifyFile(file: string, row: ManifestEntry, buffer: Buffer, scan?: ScanDigests): Promise<Finding | undefined> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || path.relative(file, await fs.realpath(file))) return 'unreadable'
      // Deduplicated builds use regular hard links. Always hash the actual
      // bytes, including files of the same length with preserved timestamps.
      const hash = createHash('sha256')
      let bytes = 0
      while (bytes < before.size) {
        const read = await handle.read(buffer, 0, buffer.length, null)
        if (!read.bytesRead) return 'unreadable'
        bytes += read.bytesRead
        scanProgress()
        assertScanActive()
        hash.update(buffer.subarray(0, read.bytesRead))
      }
      const after = await inspectPath(file)
      if (!after?.isFile() || !stable(before, after) || BigInt(bytes) !== before.size) return 'unreadable'
      const digest = hash.digest('hex').toUpperCase()
      if (digest !== row.sha256 || bytes !== row.bytes) return 'changed'
      scan?.remember(file, after, digest)
    } finally { await handle.close() }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
  }
}

export async function verifyRoot(root: string, manifestPath: string, scan?: ScanDigests, kind: 'mods' | 'game' = 'mods'): Promise<RootVerification> {
  const start = performance.now()
  const { rows, stat } = await parseManifest(manifestPath)
  const threaded = scan && rows.length >= scan.workerThreshold
  if (threaded) ScanPool.warm(scan)
  const parsed = performance.now()
  const files = await inventory(root)
  const listed = performance.now()
  scanProgress(kind)
  assertScanActive()
  const remember = (relative: string) => kind === 'mods' || relative.toLowerCase() === 'projectzomboid.jar'
  let checked = 0
  scanCounts(0, rows.length)
  const findings: (Finding | undefined)[] = new Array(rows.length)
  let next = 0
  // Workers share a cursor, never a buffer. Large files cannot stall the
  // entire queue, and completion order does not affect the final evidence.
  async function worker() {
    const buffer = Buffer.allocUnsafe(256 * 1024)
    while (next < rows.length) {
      assertScanActive()
      const index = next++
      const row = rows[index]
      const relative = files.get(key(row.relativePath))
      findings[index] = relative ? await verifyFile(path.join(root, relative), row, buffer, remember(relative) ? scan : undefined) : 'missing'
      scanCounts(++checked, rows.length)
      scanProgress()
    }
  }
  const pool = threaded ? await ScanPool.stage(scan) : undefined
  if (pool && scan) {
    try {
      const names: string[] = []
      const indices: number[] = []
      for (let i = 0; i < rows.length; i++) {
        const relative = files.get(key(rows[i].relativePath))
        if (!relative) { findings[i] = 'missing'; checked++; continue }
        names.push(path.join(root, relative))
        indices.push(i)
      }
      await pool.run(names, true, (index, result) => {
        scanCounts(++checked, rows.length)
        const i = indices[index]
        if (typeof result === 'string') { findings[i] = result; return }
        if (!result.sha256) throw new Error('缺少文件摘要。')
        scan.threaded.verified++
        if (rows[i].sha256 !== result.sha256 || BigInt(rows[i].bytes) !== result.version.size) findings[i] = 'changed'
        else if (remember(rows[i].relativePath)) scan.remember(names[index], result.version, result.sha256)
      }, indices.map(index => rows[index].bytes))
    } catch (error) {
      const detail = error instanceof Error ? error.message : '工作线程中断。'
      throw new InterruptedVerification('文件校验未完成。' + detail + '请确认磁盘可正常读取后重新检查。', { cause: error })
    } finally { await pool.close() }
  } else {
    const done = await Promise.allSettled(Array.from({ length: Math.min(8, rows.length) }, worker))
    for (const task of done) if (task.status === 'rejected') throw task.reason
  }
  const hashed = performance.now()
  // Changes while hashing must not hide a late addition or removed file.
  const remaining = await inventory(root)
  const relisted = performance.now()
  assertScanActive()
  if (scan) {
    const label = kind === 'game' ? '游戏' : 'MOD'
    scan.timings.push(label + '基线解析 ' + Math.round(parsed - start) + ' ms，首次目录枚举 ' + Math.round(listed - parsed) +
      ' ms，逐文件校验 ' + Math.round(hashed - listed) + ' ms，末次目录枚举 ' + Math.round(relisted - hashed) + ' ms。')
    if (pool) scan.timings.push(label + '校验使用 ' + pool.timing())
  }
  const baseline = await fs.lstat(manifestPath, { bigint: true }).catch(() => null)
  if (!baseline?.isFile() || !stable(stat, baseline) || baseline.nlink !== 1n) {
    throw new UnsafeIntegrityPath('校验期间基线清单已变化，请重新检查。')
  }
  if (kind === 'game') scan?.rememberGame(root, remaining.values())
  const result: RootVerification = { checked: rows.length, missing: [], changed: [], unreadable: [], added: [] }
  rows.forEach((row, index) => {
    const exists = remaining.delete(key(row.relativePath))
    const kind = exists ? findings[index] : 'missing'
    if (kind) result[kind].push(row.relativePath)
  })
  result.added = [...remaining.values()].sort((a, b) => a.localeCompare(b, 'en'))
  return result
}
