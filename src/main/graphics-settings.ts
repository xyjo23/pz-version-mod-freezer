import { promises as fs } from 'node:fs'
import path from 'node:path'
import { graphicsChanges, graphicsDesired, graphicsKeys, graphicsPreset, validGraphicsValue, type GraphicsApi, type GraphicsKey, type GraphicsStatus, type GraphicsValues } from '../shared/graphics-settings'
import type { LauncherSnapshot } from '../shared/types'
import { checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { replace, resolveTarget } from './incremental-service'
import { assertGameIdle } from './launch-guard-process'

type Options = {
  base: string
  snapshot(): Promise<Pick<LauncherSnapshot, 'config' | 'managerRoot' | 'isHealthy' | 'activeSource'>>
  processes?: Parameters<typeof assertGameIdle>[0]
}

const stale = '版本、画面设置或备份已变化，请重新检查。'
const unsupported = '请在当前版本库选择健康的 Build 42 完整或去重冻结版。'
const writing = new Set<string>()

async function identity(dir: string) {
  const stat = await inspectPath(dir)
  if (!stat?.isDirectory()) throw new Error(stale)
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

async function record(file: string, limit: number) {
  const stat = await inspectPath(file)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) throw new Error('画面设置或备份的文件类型、大小或链接数异常。')
  const bytes = await readRegularFile(file)
  const after = await inspectPath(file)
  if (!after || after.ino !== stat.ino || stat.dev !== after.dev || stat.ctimeNs !== after.ctimeNs ||
      after.nlink !== 1n || BigInt(bytes.length) !== stat.size) throw new Error(stale)
  return { bytes, hash: sha(bytes), id: [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs].join(':') }
}

// Keep every other byte, including the BOM, line endings and unknown settings.
function parseIni(bytes: Buffer, conservativeSupported: boolean) {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) throw new Error('无法安全读取 options.ini 的编码。')
  const current: GraphicsValues = {}
  const rows = text.split(/(\r\n|\n|\r)/)
  const indexes = new Map<GraphicsKey, number>()
  for (let i = 0; i < rows.length; i += 2) {
    const name = rows[i].split('=', 1)[0].trim()
    const key = graphicsKeys.find(k => k.toLowerCase() === name.toLowerCase())
    if (!key || (!conservativeSupported && !Object.hasOwn(graphicsPreset, key))) continue
    const match = /^\s*([A-Za-z]+)[ \t]*=[ \t]*(true|false|[0-4])[ \t]*$/.exec(rows[i])
    const value = match?.[2] === 'true' || match?.[2] === 'false' ? match[2] === 'true' : Number(match?.[2])
    if (match?.[1] !== key || indexes.has(key) || !validGraphicsValue(key, value)) throw new Error('options.ini 中的 ' + key + ' 重复或格式异常。')
    indexes.set(key, i)
    current[key] = value
  }
  if (!indexes.size) throw new Error('options.ini 中没有可调整的画面项。请先在游戏内保存设置。')
  return {
    current,
    render(keys: GraphicsKey[], desired: GraphicsValues) {
      const out = [...rows]
      for (const key of keys) {
        const i = indexes.get(key)
        if (i === undefined || !validGraphicsValue(key, desired[key])) throw new Error(stale)
        out[i] = out[i].replace(/(true|false|[0-4])(?=[ \t]*$)/, String(desired[key]))
      }
      return out.join('')
    }
  }
}

function decodeBackup(bytes: Buffer, key: string): GraphicsStatus['backup'] {
  try {
    const { digest, ...data } = JSON.parse(bytes.toString('utf8'))
    const { values, savedAt } = data
    if (data.schema === 1 && data.key === key && digest === sha(JSON.stringify(data)) &&
        typeof savedAt === 'string' && Number.isFinite(Date.parse(savedAt)) &&
        values && Object.keys(values).length && Object.keys(values).every(k =>
          graphicsKeys.includes(k as GraphicsKey) && validGraphicsValue(k as GraphicsKey, values[k]))) return { savedAt, values }
  } catch { /* Do not replace a damaged backup. */ }
  throw new Error('画面设置备份损坏或不属于此版本，已停止操作。')
}

export function createGraphicsSettings(options: Options): GraphicsApi {
  async function inspect(target: string) {
    const { managerRoot, config, activeSource, isHealthy } = await options.snapshot()
    if (activeSource !== 'Frozen' || !isHealthy || !config || !managerRoot || !target ||
        target !== config.FreezeRoot || !/^42\./.test(config.Version ?? '') ||
        !['FullCopy', 'Deduplicated'].includes(config.StorageMode ?? 'FullCopy')) throw new Error(unsupported)
    const resolved = await resolveTarget({ managerRoot, config })
    const cache = path.join(resolved.root, 'cache')
    const key = sha(JSON.stringify([resolved.key, await identity(resolved.root), await identity(cache)]))
    const file = path.join(cache, 'options.ini')
    const ini = await record(file, 1024 * 1024)
    if (!ini) throw new Error('找不到本版 options.ini，请先启动游戏并正常退出。')
    const conservativeSupported = /^42\.23(?:\.\d+)?$/.test(config.Version ?? '')
    const parsed = parseIni(ini.bytes, conservativeSupported)
    const dir = path.join(options.base, 'graphics-settings')
    const backup = path.join(dir, key + '.json')
    const previous = await checkedDirectory(dir, true) ? await record(backup, 16384) : null
    const source = sha(JSON.stringify([key, config.Version, config.BuildID, ini.id, ini.hash]))
    const status: GraphicsStatus = {
      conservativeSupported,
      current: parsed.current,
      backup: previous && decodeBackup(previous.bytes, key),
      revision: sha(JSON.stringify([source, previous?.id, previous?.hash]))
    }
    return { status, file, dir, key, source, hash: ini.hash, render: parsed.render, backup, previous }
  }

  return {
    inspect: async target => (await inspect(target)).status,
    async apply(target, revision, action) {
      if (action !== 'optimize' && action !== 'conservative' && action !== 'restore') throw new Error('不支持的画面设置操作。')
      if (!target || typeof target !== 'string') throw new Error(unsupported)
      const lock = path.resolve(target).toLowerCase()
      if (writing.has(lock)) throw new Error('正在修改本版画面设置，请稍后重试。')
      writing.add(lock)
      try {
        await assertGameIdle(options.processes)
        const draft = await inspect(target)
        const { status, previous } = draft
        if (status.revision !== revision) throw new Error(stale)
        if (action === 'conservative' && !status.conservativeSupported) throw new Error('4 GiB 方案仅适用于 42.23 冻结版。')
        const next = graphicsDesired(status, action)
        if (!next) throw new Error('此版本没有画面设置备份。')
        if (action === 'restore' && graphicsKeys.some(k => next[k] !== undefined && status.current[k] === undefined)) {
          throw new Error('本版已缺少备份中的画面项，无法完整恢复。')
        }
        const keys = graphicsChanges(status, action)
        if (!keys.length) return status
        const contents = draft.render(keys, next)
        // Store only the affected switches; other options may contain private
        // preferences and will be read afresh at restore time.
        let saved: { id: string; hash: string } | null = null
        if (action !== 'restore') {
          const values = Object.fromEntries(keys.map(k => [k, status.current[k]]))
          const data = { schema: 1, key: draft.key, savedAt: new Date().toISOString(), values }
          const encoded = JSON.stringify({ ...data, digest: sha(JSON.stringify(data)) })
          await fs.mkdir(draft.dir, { recursive: true, mode: 0o700 })
          await replace(draft.backup, encoded, previous?.hash ?? null)
          saved = await record(draft.backup, 16384)
          if (!saved || saved.hash !== sha(encoded)) throw new Error(stale)
        }
        try {
          await assertGameIdle(options.processes)
          const fresh = await inspect(target)
          const sameBackup = saved ? fresh.previous?.id === saved.id && fresh.previous.hash === saved.hash : fresh.status.revision === revision
          if (draft.source !== fresh.source || !sameBackup) {
            throw new Error(stale)
          }
          await replace(draft.file, contents, draft.hash)
        } catch (error) {
          if (saved) {
            // Roll back only an untouched backup that this operation wrote.
            // A new file at the same path belongs to whoever replaced it.
            await checkedDirectory(draft.dir)
            const now = await record(draft.backup, 16384)
            if (now?.id === saved.id && now.hash === saved.hash) {
              if (previous) await replace(draft.backup, previous.bytes, saved.hash)
              else await fs.unlink(draft.backup)
            }
          }
          throw error
        }
        return (await inspect(target)).status
      } finally { writing.delete(lock) }
    }
  }
}
