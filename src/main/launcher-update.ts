import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { checkedDirectory, inspectPath } from './incremental-files'
import type { LauncherUpdateApi, Release } from '../shared/launcher-update'
import type { JobProgress } from '../shared/task-center'

const project = 'https://github.com/xyjo23/pz-version-mod-freezer/releases/'
const hosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
const maxBytes = 384 * 1024 * 1024
const releasePattern = /^(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})$/
export const newer = (current: string, next: string) => {
  const [version, pre] = current.split('-')
  if (!releasePattern.test(next) || !releasePattern.test(version)) throw new Error('版本号格式异常。')
  const parts = version.split('.').map(Number)
  for (const [i, value] of next.split('.').map(Number).entries()) if (value !== parts[i]) return value > parts[i]
  return !!pre
}

type Options = {
  current: string
  base: string
  portable: boolean
  request?: typeof fetch
  confirm(release: Release): Promise<boolean>
  launch(file: string): Promise<void>
  assertReady(): Promise<void>
}
type Meter = (progress: JobProgress) => void

async function verify(file: string, expected: string) {
  await checkedDirectory(path.dirname(file))
  const stat = await inspectPath(file)
  if (!stat?.isFile() || stat.nlink !== 1n || stat.size < 2n || stat.size > BigInt(maxBytes)) throw new Error('更新文件不完整或路径异常。')
  const handle = await fs.open(file, 'r')
  try {
    const hash = createHash('sha256')
    for await (const part of handle.createReadStream({ autoClose: false })) hash.update(part)
    const after = await inspectPath(file)
    if (!after || stat.ino !== after.ino || stat.mtimeNs !== after.mtimeNs || stat.size !== after.size ||
        after.nlink !== 1n || hash.digest('hex').toUpperCase() !== expected) throw new Error('更新包校验不通过，已停止安装。')
  } finally { await handle.close() }
}

export function createLauncherUpdate(options: Options): LauncherUpdateApi & { download(version: string, meter?: Meter): Promise<Release> } {
  const request = options.request ?? fetch
  const directory = path.join(options.base, 'launcher-updates')
  let current: Release | undefined
  let file: string | undefined
  let busy = false
  const exclusive = async <T>(operation: () => Promise<T>) => {
    if (busy) throw new Error('已有更新操作正在执行。')
    busy = true
    try { return await operation() } finally { busy = false }
  }
  const get = (url: string, signal: AbortSignal) => request(url, {
    headers: { 'User-Agent': 'Project-Zomboid-Vault', 'Accept-Encoding': 'identity' },
    credentials: 'omit', redirect: 'manual', signal
  })

  async function asset(tag: string, name: string, limit: number, consume: (part: Uint8Array, done: number, total: number | null) => Promise<void>) {
    let url = new URL(project + 'download/' + tag + '/' + name)
    const signal = AbortSignal.timeout(limit === maxBytes ? 300000 : 15000)
    for (let step = 0; step < 4; step++) {
      const result = await get(url.href, signal)
      if (result.status === 200 && result.body) {
        const total = Number(result.headers.get('content-length')) || null
        if (total && (total > limit || total < 0 || !Number.isSafeInteger(total))) {
          await result.body.cancel()
          throw new Error('更新资源大小异常。')
        }
        const reader = result.body.getReader()
        let done = 0
        try {
          while (true) {
            const part = await reader.read()
            if (part.done) break
            done += part.value.length
            if (done > limit || (total && done > total)) throw new Error('更新资源超过安全上限。')
            await consume(part.value, done, total)
          }
          if (!done || total && total !== done) throw new Error('更新资源传输不完整。')
          return
        } finally { await reader.cancel().catch(() => undefined) }
      }
      await result.body?.cancel()
      const location = result.headers.get('location')
      if (!location || ![301,302,303,307,308].includes(result.status)) break
      url = new URL(location, url)
      if (url.protocol !== 'https:' || url.port || url.username || url.password || !hosts.has(url.hostname)) throw new Error('更新资源重定向异常。')
    }
    throw new Error('无法读取项目发布资源，请稍后重试。')
  }

  async function lookup(): Promise<Release> {
    const response = await get(project + 'latest', AbortSignal.timeout(12000))
    await response.body?.cancel()
    const location = response.headers.get('location')
    const prefix = project + 'tag/v'
    if (![301,302,307,308].includes(response.status) || !location?.startsWith(prefix)) throw new Error('未能确认项目最新稳定版，请稍后重试。')
    const version = location.slice(prefix.length)
    const available = newer(options.current, version)
    const name = 'PZ-Vault-' + (options.portable ? 'Portable' : 'Setup') + '-' + version + '-x64.exe'
    let sha256: string | null = null
    if (available) {
      const parts: Buffer[] = []
      await asset('v' + version, 'PZ-Vault-' + version + '-SHA256.txt', 8192, async part => { parts.push(Buffer.from(part)) })
      const hashes = Buffer.concat(parts).toString('utf8').split(/\r?\n/).filter(line => line.slice(64) === '  ' + name)
      if (hashes.length !== 1 || !/^[a-fA-F0-9]{64}$/.test(hashes[0].slice(0,64))) throw new Error('缺少唯一、可验证的官方校验记录。')
      sha256 = hashes[0].slice(0, 64).toUpperCase()
    }
    return { version, name, available, sha256, portable: options.portable, checkedAt: Date.now(), ready: false }
  }
  return {
    check: () => exclusive(async () => {
      const next = await lookup()
      file = undefined
      if (next.sha256) {
        const cached = path.join(directory, next.sha256, next.name)
        if (await checkedDirectory(path.dirname(cached), true) && await inspectPath(cached)) {
          await verify(cached, next.sha256)
          next.ready = true
          file = cached
        }
      }
      current = next
      return { ...next }
    }),
    download: (version, meter?: Meter) => exclusive(async () => {
      if (!current?.available || version !== current.version || !current.sha256) throw new Error('请先检查可用更新。')
      const { name, sha256 } = current
      if (current.ready && file) { await verify(file, sha256); return { ...current } }
      await checkedDirectory(options.base)
      await fs.mkdir(directory, { recursive: true })
      await checkedDirectory(directory)
      const folder = path.join(directory, sha256)
      await fs.mkdir(folder, { recursive: true })
      await checkedDirectory(folder)
      const dest = path.join(folder, name)
      const part = path.join(folder, randomUUID() + '.part')
      const handle = await fs.open(part, 'wx', 0o600)
      const start = Date.now()
      try {
        try {
          await asset('v' + version, name, maxBytes, async (data, completedBytes, totalBytes) => {
            await handle.writeFile(data)
            const rate = Math.round(completedBytes * 1000 / Math.max(1, Date.now() - start))
            meter?.({ phase: '下载稳定版', completedBytes, totalBytes, bytesPerSecond: rate, canControl: false,
              etaSeconds: totalBytes && rate ? Math.ceil((totalBytes - completedBytes) / rate) : null })
          })
          await handle.sync()
        } finally { await handle.close() }
        await verify(part, sha256)
        await fs.rename(part, dest)
      } catch (error) {
        await fs.unlink(part).catch(() => undefined)
        throw error
      }
      file = dest
      current.ready = true
      return { ...current }
    }),
    install: version => exclusive(async () => {
      if (!file || !current?.ready || !current.sha256 || version !== current.version) throw new Error('请先下载并校验更新。')
      if (!await options.confirm({ ...current })) return false
      await options.assertReady()
      const latest = await lookup()
      if (latest.version !== version || latest.sha256 !== current.sha256) throw new Error('项目发布信息已变化，请重新检查。')
      await verify(file, current.sha256)
      await options.assertReady()
      await options.launch(file)
      return true
    })
  }
}
