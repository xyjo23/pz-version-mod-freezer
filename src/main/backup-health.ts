import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { batches, identity, stamp } from './dedup-files'
import { baselineRoots } from './incremental-files'
import { meter, portablePath, type Progress } from './personal-backup-files'
import { indexLimit, readBlocks, type BackupIndex, type FileRow } from './personal-backup-format'
import { worldModIds } from './world-library'
import { snapshotLayout, treeDigest } from './world-snapshot-files'

type World = { name: string; mode: string; modIds: string[] }
// Old Windows snapshots preserve the directory's exact spelling. Fold only
// lookup keys, never the original entries used for the archive tree digest.
const worldKey = (world: World) => ('cache/Saves/' + world.mode + '/' + world.name + '/').toLowerCase()
const damaged = (name: string) => new Error('备份内容校验失败，已停止。' + name)

export function checkLauncherContent(bytes: Buffer) {
  if (bytes.length > 1048576) throw new Error('游戏启动配置过大。')
  let settings: unknown
  try { settings = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error('游戏启动配置无法解析。') }
  if (/-(?:javaagent|agentlib|agentpath):/i.test(JSON.stringify(settings))) {
    throw new Error('游戏启动配置包含外部 Java 或原生 Agent，请在原环境核对后再迁移。')
  }
}

// Only these bounded files are needed to check restore-specific invariants.
// Game resources, worlds and MOD payloads are always read in stream order.
function capture(name: string, length: number, world: World) {
  const key = name.toLowerCase()
  const limit = key === 'game/projectzomboid64.json' ? 1048576
    : key.endsWith('/mods.txt') && key === worldKey(world) + 'mods.txt' ? 16 * 1048576
    : /^manifests\/(game|mods)\.sha256\.csv$/.test(key) ? indexLimit : 0
  if (limit && length > limit) throw new Error('配置或基线超出检查限制。' + name)
  return limit ? Buffer.alloc(length) : undefined
}

function validate(world: World, files: FileRow[], extra: Map<string, Buffer>) {
  const warnings: string[] = []
  const prefix = worldKey(world)
  const mods = extra.get(prefix + 'mods.txt') ?? null
  if (stamp(worldModIds(mods)) !== stamp(world.modIds)) throw new Error('存档 MOD 清单与备份记录不符。')
  const config = extra.get('game/projectzomboid64.json')
  if (config) checkLauncherContent(config)
  const records = new Map(files.map(row => [row[0].toLowerCase(), row]))
  for (const name of ['game/ProjectZomboid64.exe', 'game/projectzomboid.jar']) {
    if (!records.get(name.toLowerCase())?.[1]) throw new Error('缺少游戏核心文件。' + name)
  }
  if (!files.some(([name]) => name.toLowerCase().startsWith(prefix))) throw new Error('缺少所选世界文件。')
  for (const kind of ['game', 'mods']) {
    const manifest = extra.get('manifests/' + kind + '.sha256.csv')
    if (!manifest) throw new Error('归档缺少校验基线。' + kind)
    baselineRoots(manifest)
    const prefix = kind === 'game' ? 'game/' : 'cache/mods/'
    let drift = 0
    for (const line of manifest.toString('utf8').split(/\r?\n/).slice(1)) {
      if (!line.trim()) continue
      const [, name, bytes, hash] = /^"([^"]+)","(\d+)","([a-f0-9]{64})"$/i.exec(line)!
      const row = records.get(prefix + name.replaceAll('\\', '/').toLowerCase())
      if (!row || row[1] !== Number(bytes) || row[2] !== hash.toUpperCase()) drift++
    }
    if (drift) warnings.push((kind === 'game' ? '游戏' : 'MOD') + '有 ' + drift + ' 项与冻结基线不一致。恢复副本后请先检查并修复，再启动。')
  }
  return warnings
}

// A passing compressed payload checksum alone cannot prove that files can be
// inflated or that each uncompressed file matches its declared SHA-256.
export async function checkBackupPayload(handle: FileHandle, index: BackupIndex, progress?: Progress) {
  const stream = readBlocks(handle, index)
  const report = meter(progress, '解压核验每个文件的 SHA-256', index.bytes)
  const extra = new Map<string, Buffer>()
  let tail: Buffer = Buffer.alloc(0)
  report(0)
  for (const [name, length, expected] of index.files) {
    const hash = createHash('sha256')
    const data = capture(name, length, index.meta)
    let offset = 0
    while (offset < length) {
      if (!tail.length) {
        const block = await stream.next()
        if (block.done) throw damaged(name)
        tail = block.value
      }
      const part = tail.subarray(0, length - offset)
      hash.update(part)
      if (data) part.copy(data, offset)
      offset += part.length
      report(part.length)
      tail = tail.subarray(part.length)
    }
    if (hash.digest('hex').toUpperCase() !== expected) throw damaged(name)
    if (data) extra.set(name.toLowerCase(), data)
  }
  if (tail.length || !(await stream.next()).done) throw damaged('数据长度异常')
  return validate(index.meta, index.files, extra)
}

export async function checkSnapshotPayload(archive: string, world: World, expected: { digest: string; mods: string },
  jar: string | undefined, progress?: Progress) {
  const layout = await snapshotLayout({ archive })
  const report = meter(progress, '逐文件核验快照内容', layout.bytes)
  const extra = new Map<string, Buffer>()
  report(0)
  const entries = await batches(layout.items, async item => {
    const name = portablePath(item.relative)
    const data = capture(name, item.bytes, world)
    const input = await fs.open(item.source, 'r')
    const digest = createHash('sha256')
    try {
      const check = async () => {
        const stat = await input.stat({ bigint: true })
        if (!stat.isFile() || stat.nlink !== 1n || Number(stat.size) !== item.bytes ||
            [identity(stat), stat.mtimeNs, stat.ctimeNs, stat.nlink].join('/') !== item.revision) throw damaged(name)
      }
      await check()
      let offset = 0
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        digest.update(chunk)
        if (data) chunk.copy(data, offset)
        offset += chunk.length
        report(chunk.length)
      }
      if (offset !== item.bytes) throw damaged(name)
      await check()
    } finally { await input.close() }
    if (data) extra.set(name.toLowerCase(), data)
    return { ...item, hash: digest.digest('hex').toUpperCase() }
  })
  if (treeDigest(layout.dirs, entries) !== expected.digest ||
      (await snapshotLayout({ archive })).revision !== layout.revision) throw damaged('快照目录树摘要不一致')
  const files: FileRow[] = entries.map(e => [portablePath(e.relative), e.bytes, e.hash])
  if (files.find(row => row[0].toLowerCase() === 'manifests/mods.sha256.csv')?.[2] !== expected.mods ||
      (jar && files.find(row => row[0].toLowerCase() === 'game/projectzomboid.jar')?.[2] !== jar.toUpperCase())) throw damaged('MOD 基线或游戏 JAR')
  return { files: files.length, bytes: layout.bytes, warnings: validate(world, files, extra), revision: layout.revision }
}
