import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { FreezeConfig } from '../shared/types'
import { assertSegment, checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { withWriteQueue } from './safe-write'

export type Resource = { file: string; hash: string; bytes: number }
export type Reference = Resource & { object: string; mode: number }
export type Blob = { hash: string; bytes: number; object: string }
export const same = (a: string, b: string) => typeof a === 'string' && typeof b === 'string' && path.relative(a, b) === ''
export const identity = (stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
  [stat.dev, stat.ino, stat.birthtimeNs].map(n => n.toString(16)).join('-')
export const validIdentity = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{1,32}-[a-f0-9]{1,32}-[a-f0-9]{1,32}$/.test(id)
export const stamp = (value: unknown) => sha(JSON.stringify(value))

export const location = (root: string, version: string) => {
  if (!path.isAbsolute(root) || !path.isAbsolute(version) || !same(path.dirname(path.resolve(version)), path.join(root, 'frozen'))) {
    throw new Error('只允许本版本库 frozen 下的直属版本。')
  }
  const name = path.basename(version)
  assertSegment(name)
  const meta = path.join(version, 'metadata')
  return { root, version, name, meta, game: path.join(version, 'game'), pool: path.join(root, '.dedup', 'objects'),
    config: path.join(meta, 'freeze.json'), current: path.join(root, 'current-freeze.json'), refs: path.join(meta, 'dedup.json'),
    pending: path.join(meta, 'dedup-pending.json'), baseline: path.join(version, 'manifests', 'game.sha256.csv') }
}
export type Location = ReturnType<typeof location>

export const parse = <T>(data: Buffer): T => JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
export async function optional(file: string) {
  return await inspectPath(file) ? readRegularFile(file) : null
}
export async function directory(dir: string, optional = false) {
  if (!await checkedDirectory(dir, optional)) return false
  if (!same(await fs.realpath(dir), dir)) throw new Error('拒绝在路径别名或重定向下操作。')
  return true
}

export function checkConfig(loc: Location, data: Buffer) {
  const config = parse<FreezeConfig>(data)
  if (!same(config.ManagerRoot, loc.root) || !same(config.FreezeRoot, loc.version) || !same(config.GamePath, loc.game) ||
      !same(config.CachePath, path.join(loc.version, 'cache')) || !same(config.ManifestPath ?? '', path.dirname(loc.baseline)) ||
      !['FullCopy', 'Deduplicated'].includes(config.StorageMode ?? 'FullCopy') ||
      config.ShareInstallStatus === 'Quarantined') throw new Error('去重目标非健康的本库完整版或去重版，或登记路径异常。')
  return config
}

// Positive allowlist. Never share a mutable file based only on an extension
// found in a cache, user MOD, custom workshop tree or an imported directory.
export function eligible(file: string) {
  const normalized = file.replace(/\\/g, '/')
  if (/^(?:projectzomboid\.jar|projectzomboid(?:32|64)?\.exe|[\w.-]+\.dll|jre64\/lib\/modules)$/i.test(normalized)) return true
  return /^media\//i.test(normalized) && !/\/(?:mods?|workshop|cache|saves?|logs?|config|settings|server|backups?|profiles?|temp|user|userdata|screenshots?)\//i.test(normalized) &&
    /\.(?:pack|bank|dds|png|jpe?g|ogg|wav|mp3|ttf|otf|fbx|lotpack|lotheader)$/i.test(normalized)
}

export function readBaseline(raw: Buffer) {
  const rows = new Map<string, Resource>()
  const lines = raw.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.shift() !== '"RelativePath","Length","SHA256"') throw new Error('游戏 SHA-256 基线标题异常。')
  const seen = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^"([^"]+)","(\d+)","([a-fA-F0-9]{64})"$/.exec(line)
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('游戏 SHA-256 基线条目异常。')
    const parts = match[1].split(/[\\/]/)
    parts.forEach(assertSegment)
    const file = parts.join(path.sep)
    if (seen.has(file.toLowerCase())) throw new Error('游戏基线内存在重复路径。')
    seen.add(file.toLowerCase())
    if (eligible(file) && Number(match[2])) rows.set(file, { file, hash: match[3].toUpperCase(), bytes: Number(match[2]) })
  }
  return rows
}

export function validateReferences(value: unknown, baseline: Map<string, Resource>): Reference[] {
  if (!Array.isArray(value) || !value.length) throw new Error('去重登记缺少引用。')
  const seen = new Set<string>()
  const ids = new Map<string, string>()
  for (const ref of value) {
    const entry = baseline.get(ref?.file)
    if (!entry || entry.hash !== ref.hash || entry.bytes !== ref.bytes || seen.has(ref.file) ||
        !validIdentity(ref.object) || !Number.isInteger(ref.mode) || ref.mode < 0 || ref.mode > 0o777 ||
        (ids.has(ref.hash) && ids.get(ref.hash) !== ref.object)) throw new Error('去重登记与游戏基线不匹配。')
    seen.add(ref.file)
    ids.set(ref.hash, ref.object)
  }
  return value
}

export function receipt(loc: Location, baseline: string, rows: Reference[]) {
  const body = { schema: 1, root: loc.version, baseline, rows }
  return Buffer.from(JSON.stringify({ ...body, checksum: stamp(body) }))
}

export function readReceipt(loc: Location, raw: Buffer, baseline: Buffer) {
  const { schema, root, baseline: digest, rows, checksum } = parse<Record<string, unknown>>(raw)
  if (schema !== 1 || typeof root !== 'string' || !same(root, loc.version) || digest !== sha(baseline) ||
      checksum !== stamp({ schema, root, baseline: digest, rows })) throw new Error('去重登记损坏或游戏基线发生变化。')
  return validateReferences(rows, readBaseline(baseline))
}

// The identity suffix prevents collection/adoption of a same-name replacement.
// The leading digest is the sole lookup key for reuse across versions.
export const objectPath = (pool: string, blob: Pick<Blob, 'hash' | 'object'>) => {
  if (!/^[A-F0-9]{64}$/.test(blob.hash) || !validIdentity(blob.object)) throw new Error('无效的去重对象。')
  return path.join(pool, blob.hash + '.' + blob.object + '.blob')
}

export async function fileInfo(file: string) {
  const stat = await inspectPath(file)
  if (!stat?.isFile() || stat.ino === 0n || !Number.isSafeInteger(Number(stat.size))) throw new Error('文件不可用或文件身份不明。' + file)
  return {
    id: identity(stat), bytes: Number(stat.size), links: Number(stat.nlink), mode: Number(stat.mode & 0o777n),
    mtime: stat.mtimeNs.toString()
  }
}
export type FileInfo = Awaited<ReturnType<typeof fileInfo>>

export async function verify(file: string, expected: { hash: string; bytes: number }, id?: string) {
  const info = await fileInfo(file)
  if (info.bytes !== expected.bytes || (id && info.id !== id)) throw new Error('文件已被替换或大小发生变化。' + file)
  const handle = await fs.open(file, 'r')
  try {
    if (identity(await handle.stat({ bigint: true })) !== info.id) throw new Error('打开的文件与预览不一致。')
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    if (hash.digest('hex').toUpperCase() !== expected.hash || stamp(info) !== stamp(await fileInfo(file))) {
      throw new Error('文件 SHA-256 或属性已变化。' + file)
    }
  } finally { await handle.close() }
  return info
}

export async function requireIdentity(file: string, expected: string) {
  const info = await fileInfo(file)
  if (info.id !== expected) throw new Error('检测到文件身份漂移，拒绝修改。' + file)
  return info
}

export async function batches<T, U>(items: T[], work: (item: T, index: number) => Promise<U>) {
  const result: U[] = []
  for (let i = 0; i < items.length; i += 8) {
    const batch = await Promise.allSettled(items.slice(i, i + 8).map((row, offset) => work(row, i + offset)))
    for (const r of batch) {
      if (r.status === 'rejected') throw r.reason
      result.push(r.value)
    }
  }
  return result
}

// No rename fallback may remove the existing file when a metadata write fails.
// Thin maintenance and its rollback also replace the registry and settings.
// Serialize their compare-and-swap with the normal launcher reader/writer.
export const replace = (file: string, data: Buffer, expected: string | null) => withWriteQueue(file, async () => {
  await directory(path.dirname(file))
  const temporary = path.join(path.dirname(file), '.dedup-' + randomUUID() + '.tmp')
  const handle = await fs.open(temporary, 'wx')
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally { await handle.close() }
    const before = await optional(file)
    if ((before ? sha(before) : null) !== expected) throw new Error('去重配置或事务已变化，请重新检查。')
    await fs.rename(temporary, file)
  } catch (error) {
    if ((await optional(temporary))?.equals(data)) await fs.unlink(temporary)
    throw error
  }
})
