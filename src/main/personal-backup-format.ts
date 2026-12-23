import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { promisify } from 'node:util'
import { deflateRaw, inflateRaw } from 'node:zlib'
import { heapIssue, type HeapSettings } from '../shared/runtime-settings'
import { assertSegment, sha } from './incremental-files'
import { sharedModSettings, snapshotSettings } from './world-snapshot-files'

// v1: magic, independent data blocks, UTF-8 index, SHA-256(index), uint32LE index length, magic.
// A positive block length is raw DEFLATE. A negative one means stored verbatim.
// Only the last block can expand to less than BLOCK. File boundaries are independent of blocks.
const magic = Buffer.from('PZBACKUP\x01')
const footerSize = 36 + magic.length
export const BLOCK = 4 * 1024 * 1024
export const indexLimit = 128 * 1024 * 1024
const maxBytes = 2 * 1024 ** 4
const maxEntries = 1_000_000
const zip = promisify(deflateRaw)
const unzip = promisify(inflateRaw)
const validHash = (s: unknown): s is string => typeof s === 'string' && /^[A-F0-9]{64}$/.test(s)
export type BackupMeta = {
  mode: string; name: string; version: string; buildId: string; revision: string | null
  createdAt: string; heap: HeapSettings | null; modIds: string[]; launch: string[]
}
export type FileRow = [relative: string, length: number, hash: string]
export type BackupIndex = {
  meta: BackupMeta; dirs: string[]; files: FileRow[]; bytes: number; blocks: number[]; payloadHash: string
}
const bad = () => new Error('备份包格式异常、路径冲突或内容不完整。')
// Only match root-level artifacts. Mods can legitimately contain .log or
// similarly named files deeper in their own resource trees.
export const privateGameFile = /^game\/(?:[^/]*\.(?:dmp|mdmp|hprof|log)|(?:ZombieBuddy\.jar|zbNative\.dll)\.new|(?:hs_err_pid|replay_pid)\d+[^/]*|console\.txt)$/i
function segment(s: string) {
  assertSegment(s)
  if (s.length > 255 || /[\u202a-\u202e\u2066-\u2069\ufffd]|^(?:CONIN\$|CONOUT\$|(?:COM|LPT)[¹²³])(?:\.|$)/i.test(s)) throw bad()
}
export function checkMeta(m: BackupMeta) {
  if (!m || typeof m !== 'object' || Object.keys(m).length !== 9) throw bad()
  segment(m.name)
  segment(m.mode)
  if (/^multiplayer/i.test(m.mode) || typeof m.version !== 'string' || !/^\d{1,3}(?:\.\d{1,4}){1,3}$/.test(m.version) ||
      typeof m.buildId !== 'string' || !/^\d{1,20}$/.test(m.buildId) ||
      (m.revision !== null && (typeof m.revision !== 'string' || !/^[a-f0-9]{6,64}$/i.test(m.revision))) ||
      typeof m.createdAt !== 'string' || !Number.isFinite(Date.parse(m.createdAt)) || new Date(m.createdAt).toISOString() !== m.createdAt ||
      !Array.isArray(m.launch) || m.launch.length > 12 || m.launch.some(a => typeof a !== 'string' || !/^-(debug|safemode|nosound|novoip|nosteamlogging|noasync)$/i.test(a)) ||
      !Array.isArray(m.modIds) || m.modIds.length > 20000 || m.modIds.some(id => typeof id !== 'string' || !id || id.length > 512 || /[\x00-\x1f]/.test(id)) ||
      new Set(m.modIds).size !== m.modIds.length ||
      (m.heap !== null && (!m.heap || Object.keys(m.heap).length !== 2 || heapIssue(m.heap, Number.MAX_SAFE_INTEGER)))) throw bad()
}

function checkPaths({ meta, dirs, files }: BackupIndex) {
  const save = 'cache/Saves/' + meta.mode + '/' + meta.name
  const containers = new Set(['game', 'cache', 'cache/Saves', 'cache/Saves/' + meta.mode, save, 'cache/mods',
    'components', 'components/agents', 'components/native', 'manifests'])
  const storage = new Set([...sharedModSettings, 'skillrecoveryjournal/SkillRecoveryJournal/' + meta.mode + '/' + meta.name + '/SinglePlayer.json']
    .map(p => 'cache/mod_storage/' + p))
  for (const name of storage) {
    for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) containers.add(name.slice(0, i))
  }
  const seen = new Set<string>()
  const folders = new Set<string>()
  function visit(name: string, folder: boolean) {
    if (typeof name !== 'string' || name.length > 4096 || seen.has(name.toLowerCase())) throw bad()
    const parts = name.split('/')
    if (parts.length > 128) throw bad()
    parts.forEach(segment)
    const i = name.lastIndexOf('/')
    if (i >= 0 && !folders.has(name.slice(0, i))) throw bad()
    seen.add(name.toLowerCase())
    if (folder) folders.add(name)
    if (containers.has(name)) {
      if (!folder) throw bad()
      return
    }
    if (privateGameFile.test(name) || /^game\/(?:ZombieBuddy\.jar|zbNative\.dll)$/i.test(name) ||
        /^game\/media\/lua\/client\/PZVaultResume_.*\.lua$/i.test(name)) throw bad()
    if (name.startsWith('game/') || name.startsWith(save + '/') || name.startsWith('cache/mods/') ||
        (parts[0] === 'cache' && snapshotSettings.test(parts[1] ?? ''))) return
    if (!folder && (storage.has(name) || /^manifests\/(game|mods)\.sha256\.csv$/.test(name) ||
        /^components\/native\/(ZombieBuddy\.jar|zbNative\.dll)$/i.test(name) || /^components\/agents\/[^/]+\.jar$/i.test(name))) return
    throw bad()
  }
  for (const dir of dirs) visit(dir, true)
  let total = 0
  for (const row of files) {
    if (!Array.isArray(row) || row.length !== 3 || !Number.isSafeInteger(row[1]) || row[1] < 0 || !validHash(row[2])) throw bad()
    visit(row[0], false)
    total += row[1]
    if (total > maxBytes || (/^manifests\//.test(row[0]) && row[1] > indexLimit)) throw bad()
  }
  if (!folders.has(save) || !folders.has('cache/mods') || !files.some(([n]) => n.startsWith(save + '/')) ||
      !['game/ProjectZomboid64.exe', 'game/projectzomboid.jar', 'manifests/game.sha256.csv', 'manifests/mods.sha256.csv']
        .every(file => files.some(([n, size]) => n === file && size > 0))) throw bad()
  return total
}

export function checkIndex(index: BackupIndex, payloadBytes: number) {
  if (!index || !Array.isArray(index.dirs) || !Array.isArray(index.files) || !Array.isArray(index.blocks) ||
      index.dirs.length + index.files.length > maxEntries || !validHash(index.payloadHash)) throw bad()
  checkMeta(index.meta)
  const total = checkPaths(index)
  if (total !== index.bytes || index.blocks.length !== Math.ceil(total / BLOCK)) throw bad()
  let stored = 0
  for (const [i, n] of index.blocks.entries()) {
    const raw = Math.min(BLOCK, total - i * BLOCK)
    if (!Number.isInteger(n) || !(n === -raw || (n > 0 && n < raw))) throw bad()
    stored += Math.abs(n)
  }
  if (stored !== payloadBytes) throw bad()
}

async function readAt(h: FileHandle, pos: number, length: number) {
  const buf = Buffer.allocUnsafe(length)
  let off = 0
  while (off < length) {
    const { bytesRead } = await h.read(buf, off, length - off, pos + off)
    if (!bytesRead) throw bad()
    off += bytesRead
  }
  return buf
}
export async function readIndex(h: FileHandle) {
  const { size } = await h.stat()
  if (size < footerSize + magic.length || size > maxBytes + indexLimit + 128 || !(await readAt(h, 0, magic.length)).equals(magic)) throw bad()
  const footer = await readAt(h, size - footerSize, footerSize)
  const length = footer.readUInt32LE(32)
  const pos = size - footerSize - length
  if (!footer.subarray(36).equals(magic) || length > indexLimit || pos < magic.length) throw bad()
  const data = await readAt(h, pos, length)
  const digest = sha(data)
  if (digest !== footer.subarray(0, 32).toString('hex').toUpperCase()) throw new Error('备份包目录校验失败。')
  let index: BackupIndex
  try { index = JSON.parse(data.toString('utf8')) } catch { throw bad() }
  checkIndex(index, pos - magic.length)
  return { index, digest, size }
}

// Bounded producer window keeps only four compressions in flight, in original order.
export async function writeBlocks(h: FileHandle, input: AsyncIterable<Buffer>, index: BackupIndex) {
  await h.writeFile(magic)
  const hash = createHash('sha256')
  let payload = 0
  const pending: Promise<{ data: Buffer; length: number } | Error>[] = []
  async function flush() {
    const result = await pending.shift()!
    if (result instanceof Error) throw result
    await h.writeFile(result.data)
    index.blocks.push(result.length)
    payload += result.data.length
    hash.update(result.data)
  }
  async function queue(raw: Buffer) {
    pending.push(zip(raw, { level: 1 }).then(data => data.length < raw.length
      ? { data, length: data.length } : { data: raw, length: -raw.length }).catch((e: Error) => e))
    if (pending.length >= 4) await flush()
  }
  let buf = Buffer.allocUnsafe(BLOCK)
  let used = 0
  for await (const chunk of input) {
    let from = 0
    while (from < chunk.length) {
      const n = chunk.copy(buf, used, from, from + BLOCK - used)
      used += n
      from += n
      if (used === BLOCK) {
        await queue(buf)
        buf = Buffer.allocUnsafe(BLOCK)
        used = 0
      }
    }
  }
  if (used) await queue(buf.subarray(0, used))
  while (pending.length) await flush()
  index.payloadHash = hash.digest('hex').toUpperCase()
  checkIndex(index, payload)
  const data = Buffer.from(JSON.stringify(index))
  if (data.length > indexLimit) throw bad()
  const footer = Buffer.alloc(footerSize)
  const digest = sha(data)
  footer.write(digest, 'hex')
  footer.writeUInt32LE(data.length, 32)
  magic.copy(footer, 36)
  await h.writeFile(data)
  await h.writeFile(footer)
  await h.sync()
  return digest
}

export async function* readBlocks(h: FileHandle, index: BackupIndex, verifyOnly = false) {
  const hash = createHash('sha256')
  let pos = magic.length
  for (const [i, n] of index.blocks.entries()) {
    const data = await readAt(h, pos, Math.abs(n))
    pos += data.length
    hash.update(data)
    if (verifyOnly) { yield data; continue }
    const size = Math.min(BLOCK, index.bytes - i * BLOCK)
    const raw = n < 0 ? data : await unzip(data, { maxOutputLength: size })
    if (raw.length !== size) throw bad()
    yield raw
  }
  if (hash.digest('hex').toUpperCase() !== index.payloadHash) throw new Error('备份包数据校验失败，请使用完好的副本。')
}
