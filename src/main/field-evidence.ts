import { createHash } from 'node:crypto'
import { constants, promises as fs, type BigIntStats } from 'node:fs'
import path from 'node:path'
import type { FieldShot } from '../shared/field-review'
import type { FreezeVersionSummary } from '../shared/types'
import { identity, same, stamp } from './dedup-files'
import { fieldSession, sessionScope } from './game-session'
import { assertSegment, checkedDirectory, inspectPath } from './incremental-files'
import { sameVersion } from './scan-digests'
import { worldModIds } from './world-library'

export type ReviewOptions = {
  base: string; versions(): Promise<FreezeVersionSummary[]>; check(): Promise<void>
}
export type SelectedSession = Awaited<ReturnType<typeof fieldSession>>

const changed = () => new Error('取证时文件或目录发生变化，请退出游戏后重新采集。')
const mib = 1024 * 1024
// The renderer never supplies a path. Only read the selected copy and a few
// named files. Never enumerate mod_storage, Lua, other saves or trust lists.
export const worldFiles = ['players.db', 'vehicles.db', 'map_t.bin', 'map_ver.bin', 'map_meta.bin', 'global_mod_data.bin']
export const settingFiles = ['Lua/modoptions.ini', 'ModOptions/modoptions.ini']

export async function fieldEvidence({ versions, check }: ReviewOptions, { scope, session, latest }: SelectedSession): Promise<FieldShot> {
  if (!latest || !session.endedAt || !Number.isFinite(Date.parse(session.endedAt)) ||
    !session.loads?.every(load => load.target === 'matched' && load.entered && load.order === 'matched' &&
      load.mods === session.modIds.length) || !session.loads.at(-1)?.saveSeen) {
    throw new Error('请选择同一世界最近正常退出的会话。所有读档均须匹配世界与清单，最后一轮需有保存日志。')
  }
  await check()
  const v = (await versions()).find(item => item.isActive)
  if (!v || !v.isHealthy || v.origin !== 'Managed' || !v.managerRoot || !v.cachePath ||
    !['FullCopy', 'Deduplicated'].includes(v.storageMode ?? '') || v.shareInstallStatus === 'Quarantined' ||
    v.version.replace(/\.0$/, '') !== session.version.replace(/\.0$/, '') || v.buildId !== session.buildId ||
    !same(v.cachePath, path.join(v.freezeRoot, 'cache')) || !same(path.dirname(v.freezeRoot), path.join(v.managerRoot, 'frozen'))) {
    throw new Error('请先切换到本次会话对应的已登记 42.23 完整副本。')
  }
  const stats = new Map<string, BigIntStats | null>()
  const pin = async (file: string) => {
    const info = await inspectPath(file)
    stats.set(file, info)
    return info
  }
  let remaining = 256 * mib
  const read = async (file: string, metadata = false) => {
    const parent = path.dirname(file)
    if (!(await checkedDirectory(parent, true))) {
      stats.set(parent, null)
      return
    }
    const before = await pin(file)
    if (!before) return
    if (!before.isFile() || before.nlink !== 1n || before.size > (metadata ? mib : remaining)) {
      throw new Error('文件不是独立普通文件或超过取证容量限制。')
    }
    remaining -= Number(before.size)
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      if (!sameVersion(before, await handle.stat({ bigint: true })) || !same(file, await fs.realpath(file))) throw changed()
      const size = Number(before.size)
      const digest = createHash('sha256')
      const buffer = Buffer.alloc(metadata ? size : Math.min(size, mib))
      let offset = 0
      while (offset < size) {
        const start = metadata ? offset : 0
        const { bytesRead } = await handle.read(buffer, start, Math.min(buffer.length, size - offset), offset)
        if (!bytesRead) throw changed()
        digest.update(buffer.subarray(start, start + bytesRead))
        offset += bytesRead
      }
      if (!sameVersion(before, await handle.stat({ bigint: true }))) throw changed()
      return { sha256: digest.digest('hex'), bytes: size, contents: metadata ? buffer : undefined }
    } finally { await handle.close() }
  }

  const copy = await read(path.join(v.freezeRoot, 'metadata', 'world-copy.json'), true)
  if (!copy?.contents) throw new Error('仅可采集由世界试运行、环境快照恢复或个人备份恢复创建的副本。')
  const { mode, name, action } = JSON.parse(copy.contents.toString('utf8'))
  assertSegment(mode)
  assertSegment(name)
  const folder = path.join(v.cachePath, 'Saves', mode, name)
  const contextPath = path.join(folder, 'mods.txt')
  if (!['trial', 'restore'].includes(action) || /^Multiplayer/i.test(mode) ||
    sessionScope('Frozen', v.cachePath, { context: 'save', contextPath }) !== scope) {
    throw new Error('当前副本与所选单人世界不匹配。')
  }
  await checkedDirectory(folder)
  const directory = await pin(folder)
  if (!directory?.isDirectory()) throw changed()
  const manifest = await read(contextPath, true)
  if (!manifest?.contents || stamp(worldModIds(manifest.contents)) !== stamp(session.modIds)) {
    throw new Error('副本 MOD 清单或顺序与会话不符。')
  }
  const files: FieldShot['files'] = []
  for (const name of [...worldFiles, ...settingFiles]) {
    const file = path.join(worldFiles.includes(name) ? folder : v.cachePath, name)
    const result = await read(file)
    if (!result) continue
    if (Number(stats.get(file)!.mtimeMs) > Date.parse(session.endedAt) + 2000) {
      throw new Error('退出后证据文件又有写入，请完成新一轮保存和退出后再采集。')
    }
    files.push({ name, sha256: result.sha256, bytes: result.bytes })
  }
  if (!files.some(f => f.name === 'players.db' && f.bytes > 0) || !files.some(f => f.name === 'map_t.bin')) {
    throw new Error('世界缺少玩家数据库或时间文件，无法比较。')
  }
  for (const suffix of ['-wal', '-journal']) for (const database of ['players.db', 'vehicles.db']) {
    const pending = await pin(path.join(folder, database + suffix))
    if (pending?.size) throw new Error('数据库仍有未合并的写入，请正常存档退出后重试。')
  }
  await check()
  for (const [file, before] of stats) {
    const current = await inspectPath(file)
    if (!before ? current : !current || !sameVersion(before, current) || !same(file, await fs.realpath(file))) throw changed()
  }
  const binding = stamp([scope, identity(directory), copy.sha256, manifest.sha256, v.buildId])
  return { session: session.id, at: new Date().toISOString(), binding, files }
}
