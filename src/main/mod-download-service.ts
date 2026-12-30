import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { installedWorkshop, refreshSteamEntry } from './mod-download-steam'
import { checkWorkshopUpdates } from './workshop-updates'
import { browseWorkshop, workshopCover, workshopRequired, type WorkshopResult } from './workshop-browse'
import { authorizeNexus, hasNexusApplication, type SocketFactory } from './mod-download-sso'
import { reviewNexusPackage } from './nexus-package'
import { assertNexusReady, clearNexusAuthorizations, findNexusDownloads, NexusAccountRejected,
  verifyNexusAccount, nexusRequirement, openNexusAsset } from './mod-download-nexus'
import type { DownloadApi, DownloadCommand, DownloadTask, NexusAccess } from '../shared/mod-download'
import { checkedDirectory, inspectPath, readRegularFile } from './incremental-files'
import { atomicWriteJsonIfChanged } from './safe-write'
import { DownloadError, findDownloads, maxPackageBytes, openAsset, repoPattern, type Asset, type Request } from './mod-download-sources'
import type { SteamLocations } from './mod-download-workshop'

type Options = {
  root: string
  steam: () => Promise<SteamLocations>
  openExternal: (url: string) => Promise<void>
  pickZip: () => Promise<string | null>
  readNxm?: () => string
  nexusApplication?: string | null
  socketFor?: SocketFactory
  request?: Request
  workshopRequest?: Request
}
type Job = { task: DownloadTask; expected: string | null }
type Worker = { job: Job; controller: AbortController; stop?: 'pause' | 'cancel'; done: Promise<void> }
type Completed = { path: string; task: DownloadTask }

const digestPattern = /^[A-F0-9]{64}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const problem = (err: unknown) => err instanceof DownloadError ? err.message : '下载或校验出错，请检查网络、可用空间和目录权限。'
const validName = (name: unknown): name is string => typeof name === 'string' && /^[^\\/\x00-\x1f:]{1,240}\.zip$/i.test(name)

function assetFor(job: Job): Asset {
  const { repository, repositoryId, assetId, version, total, name } = job.task
  if (typeof repository !== 'string' || (job.task.source === 'Nexus' ? repository !== 'projectzomboid' : !repoPattern.test(repository)) || typeof repositoryId !== 'string' ||
      typeof assetId !== 'string' || !/^\d+$/.test(repositoryId) || !/^\d+$/.test(assetId) ||
      typeof version !== 'string' || !version || !total) throw new DownloadError('下载元数据无效。')
  return { source: job.task.source === 'Nexus' ? 'Nexus' : 'GitHub', repository, repositoryId, assetId, version, bytes: total, name, expected: job.expected }
}

async function regular(file: string) {
  await checkedDirectory(path.dirname(file))
  const stat = await inspectPath(file)
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new DownloadError('下载目录中发现链接或非常规文件。')
  return stat
}

async function verify(file: string, size: number, expected: string | null): Promise<string> {
  const stat = await regular(file)
  if (!stat || Number(stat.size) !== size || size > maxPackageBytes) throw new DownloadError('下载文件不存在或大小已变化。')
  const hash = createHash('sha256')
  let header = Buffer.alloc(0)
  for await (const bytes of createReadStream(file)) {
    hash.update(bytes)
    if (header.length < 4) header = Buffer.concat([header, bytes.subarray(0, 4)]).subarray(0, 4)
  }
  if (!header.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw new DownloadError('没有找到有效的 ZIP 文件头。')
  const after = await regular(file)
  const digest = hash.digest('hex').toUpperCase()
  if (stat.ino !== after?.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs ||
      (expected && digest !== expected)) throw new DownloadError('文件在校验时发生变化或 SHA-256 不匹配。')
  return digest
}

function decodeJob(raw: Buffer, id: string): Job {
  const { task, expected } = JSON.parse(raw.toString('utf8')) as Job
  if (!task || task.id !== id || !validName(task.name) || !['GitHub', 'Nexus', 'Local'].includes(task.source) ||
      !['queued','downloading','paused','failed','cancelled','verifying','completed'].includes(task.status) ||
      typeof task.createdAt !== 'string' || !Number.isFinite(Date.parse(task.createdAt)) ||
      !task.total || !Number.isSafeInteger(task.total) || task.total < 1 || task.total > maxPackageBytes ||
      (task.error !== null && typeof task.error !== 'string') ||
      (expected !== null && (typeof expected !== 'string' || !digestPattern.test(expected))) ||
      (task.status === 'completed' && (typeof task.sha256 !== 'string' || !digestPattern.test(task.sha256) || (expected && task.sha256 !== expected)))) {
    throw new DownloadError('下载记录不完整。')
  }
  if (task.source !== 'Local') assetFor({ task, expected })
  delete task.nexusRequired
  return { task, expected }
}

// Every task has a random directory. No network URL, redirect signature, original
// local path or account material is stored, and no filename is used as a path.
export function createModDownloads(options: Options) {
  const root = path.join(options.root, 'mod-downloads')
  const request = options.request ?? globalThis.fetch
  const publicWorkshop = options.workshopRequest ?? request
  const jobs = new Map<string, Job>()
  const results = new Map<string, WorkshopResult>()
  const folder = ({ task }: Job) => path.join(root, task.id)
  const finished = (job: Job) => path.join(folder(job), 'package.zip')
  const partial = (job: Job) => path.join(folder(job), 'package.part')
  let nexusKey: string | undefined
  let sessionTag: string | undefined
  let checking: AbortController | undefined
  let browsing: { id: string; controller: AbortController } | undefined
  let accountRevision = 0
  let suspendingNexus = false
  let sso: AbortController | undefined
  let access: NexusAccess = 'unconfigured'
  let initialized: Promise<void> | undefined
  let current: Worker | undefined
  let actions = Promise.resolve()
  async function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = actions.then(work)
    actions = next.then(() => undefined, () => undefined)
    return next
  }
  async function save(job: Job) {
    const file = path.join(folder(job), 'task.json')
    await regular(file)
    await regular(file + '.pzvault-rollback')
    await atomicWriteJsonIfChanged(file, job)
  }
  // Consumers can immediately open a completed ZIP, restart or retry a failed
  // transfer. Keep the observable state unchanged until the record is durable.
  async function publish(job: Job, changes: Partial<DownloadTask>) {
    await save({ task: { ...job.task, ...changes }, expected: job.expected })
    Object.assign(job.task, changes)
  }
  async function initialize() {
    await checkedDirectory(options.root, true)
    if (!await checkedDirectory(root, true)) await fs.mkdir(root, { recursive: true })
    await checkedDirectory(root)
    for (const dir of await fs.readdir(root, { withFileTypes: true })) {
      if (!dir.isDirectory() || !uuid.test(dir.name)) continue
      try {
        const metadata = path.join(root, dir.name, 'task.json')
        const stat = await regular(metadata)
        if (!stat || stat.size > 16_384n) continue
        const job = decodeJob(await readRegularFile(metadata), dir.name)
        const { task } = job
        const zip = await regular(finished(job))
        const part = await regular(partial(job))
        task.received = Number(zip?.size ?? part?.size ?? 0)
        // No unattended network calls after a restart, including queued jobs.
        if (task.status !== 'cancelled') {
          if (task.status === 'completed' && (!zip || task.received !== task.total)) {
            task.status = 'failed'
            task.error = '文件缺失或已变化。'
          } else if (task.status === 'verifying' && zip) {
            try {
              task.sha256 = await verify(finished(job), task.total!, job.expected)
              task.status = 'completed'
            } catch { task.status = 'failed'; task.error = '中断后校验失败。' }
          } else if (['queued', 'downloading', 'verifying'].includes(task.status)) {
            task.status = task.source !== 'Local' ? 'paused' : 'failed'
            task.error = task.source !== 'Local' ? '上次任务中断，继续前请确认授权有效。' : '请重新选择本地 ZIP。'
          }
        }
        jobs.set(task.id, job)
      } catch { /* Ignore malformed or redirected records without trusting their paths. */ }
    }
  }
  async function ready() {
    initialized ??= initialize().catch(error => { initialized = undefined; throw error })
    await initialized
    await checkedDirectory(root)
  }

  function lookup(entryId: string) {
    const result = results.get(entryId)
    if (!result) throw new DownloadError('该检索结果已失效，请重新搜索。')
    return result
  }
  function findJob(id: string) {
    const job = jobs.get(id)
    if (!job) throw new DownloadError('找不到此下载任务。')
    return job
  }
  async function create(name: string, size: number, asset?: Asset) {
    await ready()
    if (!validName(name) || !Number.isSafeInteger(size) || size < 1 || size > maxPackageBytes) {
      throw new DownloadError('请选择小于或等于 512 MiB 的标准 ZIP 文件。')
    }
    const job: Job = {
      task: {
        id: randomUUID(), source: asset ? asset.source ?? 'GitHub' : 'Local', name, version: asset?.version,
        repository: asset?.repository, repositoryId: asset?.repositoryId, assetId: asset?.assetId,
        createdAt: new Date().toISOString(), total: size, received: 0, status: asset ? 'queued' : 'verifying',
        error: null, sha256: null
      },
      expected: asset?.expected ?? null
    }
    await fs.mkdir(folder(job))
    await save(job)
    jobs.set(job.task.id, job)
    return job
  }

  async function removePart(job: Job) {
    if (await regular(partial(job))) await fs.unlink(partial(job))
    job.task.received = 0
  }

  // An asset ID alone is not proof of identical content. A completed ZIP is
  // reusable only with a matching upstream digest and a fresh on-disk check.
  function matching(asset: Asset) {
    return [...jobs.values()].filter(({ task }) => task.source === (asset.source ?? 'GitHub') &&
      task.repositoryId === asset.repositoryId && task.assetId === asset.assetId)
  }
  function sameRelease(job: Job, asset: Asset) {
    const { task } = job
    return task.repository === asset.repository && task.name === asset.name && task.version === asset.version &&
      task.total === asset.bytes && job.expected === asset.expected
  }
  async function cached(jobs: Job[], asset: Asset) {
    if (asset.source === 'Nexus' || !asset.expected) return
    for (const job of jobs) {
      if (job.task.status !== 'completed' || !sameRelease(job, asset) || job.task.sha256 !== asset.expected) continue
      try {
        await verify(finished(job), asset.bytes, asset.expected)
        return job
      } catch {
        // Retain the old file for inspection. A redownload always gets its own
        // directory when the destination is occupied.
        await publish(job, { status: 'failed', error: '缓存包复检失败，已停止使用此副本。', sha256: null })
      }
    }
  }
  async function commit(job: Job) {
    const { task } = job
    task.status = 'verifying'
    await save(job)
    let sha256: string
    try {
      sha256 = await verify(partial(job), task.total!, job.expected)
    } catch (error) {
      await removePart(job)
      throw error
    }
    if (await regular(finished(job))) throw new DownloadError('目标已存在，拒绝覆盖，请重新检索。')
    await fs.rename(partial(job), finished(job))
    await publish(job, { status: 'completed', error: null, sha256 })
  }

  async function transfer(worker: Worker) {
    const { job, controller } = worker
    const { task } = job
    const asset = assetFor(job)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)])
    const file = partial(job)
    const existing = await regular(file)
    if (await regular(finished(job))) throw new DownloadError('已存在同名包，请重新检索后新建任务。')
    // Resume only if GitHub supplied an authoritative digest. Without it, never
    // combine bytes across HTTP responses, even if the names and sizes match.
    let offset = Number(existing?.size ?? 0)
    if (existing && (!asset.expected || offset > asset.bytes)) { await removePart(job); offset = 0 }
    task.received = offset
    const space = await fs.statfs(folder(job), { bigint: true })
    if (space.bsize * space.bavail < BigInt(asset.bytes - offset + 1_048_576)) throw new DownloadError('下载目录可用空间不足。')
    if (offset === asset.bytes) return
    const revision = accountRevision
    const response = asset.source === 'Nexus'
      ? await openNexusAsset(request, asset, signal, offset, nexusKey, tier => {
        if (revision === accountRevision) access = tier
      }, sessionTag)
      : await openAsset(request, asset, signal, offset)
    const reader = response.body?.getReader()
    if (!reader) throw new DownloadError('没有收到下载内容。')
    try {
      if (response.status === 206) {
        if (!offset || response.headers.get('content-range') !== 'bytes ' + offset + '-' + (asset.bytes - 1) + '/' + asset.bytes) {
          throw new DownloadError('断点范围与资源不一致，已停止下载。')
        }
      } else if (existing && task.received) {
        await removePart(job)
        offset = 0
      }
      const length = response.headers.get('content-length')
      if (length != null && Number(length) !== asset.bytes - offset) throw new DownloadError('响应大小与资源不一致。')
      if (await regular(file) && !offset) await removePart(job)
      const handle = await fs.open(file, offset ? 'r+' : 'wx')
      try {
        const stat = await handle.stat({ bigint: true })
        if (stat.nlink !== 1n || Number(stat.size) !== offset || (offset && stat.ino !== existing?.ino)) {
          throw new DownloadError('临时文件发生改变。')
        }
        for (;;) {
          signal.throwIfAborted()
          const { value, done } = await reader.read()
          if (done) break
          if (task.received + value.length > asset.bytes) throw new DownloadError('响应超出文件大小上限。')
          let position = 0
          while (position < value.length) {
            const { bytesWritten } = await handle.write(value, position, value.length - position, task.received)
            if (!bytesWritten) throw new DownloadError('下载文件写入失败。')
            position += bytesWritten
            task.received += bytesWritten
          }
        }
        await handle.sync()
      } finally { await handle.close() }
      if (task.received !== asset.bytes) throw new DownloadError('下载中断，可重试。')
    } finally { await reader.cancel().catch(() => undefined) }
  }

  async function run(worker: Worker) {
    const { job } = worker
    const { task } = job
    task.status = 'downloading'
    try {
      await save(job)
      await transfer(worker)
      worker.controller.signal.throwIfAborted()
      await commit(job)
    } catch (error) {
      const rejected = error instanceof NexusAccountRejected
      if (rejected && !worker.stop) rejectAccount()
      if (worker.stop === 'cancel') await removePart(job)
      await publish(job, {
        status: worker.stop === 'cancel' ? 'cancelled' : worker.stop === 'pause' || rejected ? 'paused' : 'failed',
        error: worker.stop ? null : problem(error)
      })
    }
  }

  function pump() {
    if (current) return
    const job = [...jobs.values()].find(item => item.task.status === 'queued' &&
      (item.task.source !== 'Nexus' || !!nexusKey && !suspendingNexus))
    if (!job) return
    const worker: Worker = { job, controller: new AbortController(), done: Promise.resolve() }
    current = worker
    worker.done = run(worker).catch(() => {
      job.task.status = 'failed'
      job.task.error = '无法更新下载记录，请检查目录权限。'
    }).finally(() => { current = undefined; pump() })
  }

  const change = async (id: string, command: DownloadCommand) => {
    await ready()
    const job = findJob(id)
    const { task } = job
    if (task.source === 'Local') throw new DownloadError('本地包请从本机重新选择。')
    if ((command === 'pause' && ['queued', 'downloading'].includes(task.status)) ||
        (command === 'cancel' && ['queued', 'downloading', 'paused', 'failed'].includes(task.status))) {
      if (current?.job === job) {
        current.stop = command
        current.controller.abort()
        await current.done
      } else {
        task.status = command === 'pause' ? 'paused' : 'cancelled'
        task.error = null
        if (command === 'cancel') await removePart(job)
        await save(job)
      }
    } else if (command === 'resume' && task.status === 'paused' || command === 'retry' && task.status === 'failed') {
      const asset = assetFor(job)
      if (task.source === 'Nexus') assertNexusReady(asset, access, nexusKey)
      const others = matching(asset).filter(other => other !== job)
      if (others.some(other => ['queued', 'downloading', 'verifying'].includes(other.task.status) ||
          (command === 'retry' && other.task.status === 'paused'))) {
        throw new DownloadError('同一附件已有活动或已暂停的任务，请查看下载队列。')
      }
      if (await cached(others, asset)) throw new DownloadError('同一附件已有通过复检的 ZIP，请在已就绪中查看。')
      if (await regular(finished(job))) {
        const next = await create(asset.name, asset.bytes, asset)
        pump()
        return { ...next.task }
      }
      await publish(job, { status: 'queued', error: null })
      pump()
    } else throw new DownloadError('任务状态已变化，请刷新列表。')
    return { ...task }
  }

  function remember(rows: WorkshopResult[]) {
    // Only verified file responses contain these account-dependent states.
    // The user's tier can change between connection and the next file lookup.
    if (nexusKey) {
      const file = rows.find(row => row.item.source === 'Nexus' && row.item.nexusDownload)
      const state = file?.item.nexusDownload
      if (state === 'premium' || state === 'granted' || state === 'confirm') {
        accountRevision++
        access = state === 'premium' ? 'premium' : 'standard'
      }
    }
    for (const row of rows) {
      if (row.metadata) row.item.workshopPreview = row.metadata.preview
      results.set(row.item.id, row)
    }
    const limit = Math.max(1500, rows.length)
    while (results.size > limit) results.delete(results.keys().next().value!)
    return rows.map(row => ({ ...row.item }))
  }

  // Keep credentials and signed NXM grants out of the durable task store.
  // Serialize authorization changes with lookups so old results cannot start a new download.
  function clearNexusResults() {
    for (const [id, result] of results) if (result.item.source === 'Nexus') results.delete(id)
  }
  function forgetNexus() {
    accountRevision++
    nexusKey = undefined
    sessionTag = undefined
    access = 'unconfigured'
    clearNexusAuthorizations()
    clearNexusResults()
  }
  // A rejected account validation is distinct from one rejected file grant.
  // Invalidate immediately, then drain through the existing queue of commands.
  // A worker must not await that queue: pause/cancel may already be waiting for it.
  function rejectAccount() {
    if (!nexusKey) return
    forgetNexus()
    suspendingNexus = true
    void serial(async () => {
      try { await pauseNexusJobs() }
      finally { suspendingNexus = false; pump() }
    }).catch(() => { /* Affected records already carry the local write failure. */ })
  }
  async function pauseNexusJobs() {
    let failed = false
    for (const job of jobs.values()) {
      if (job.task.source !== 'Nexus' || job.task.status !== 'queued') continue
      try { await change(job.task.id, 'pause') }
      catch {
        // Never let a pending job run on a later account, even if storage fails.
        job.task.status = 'paused'
        job.task.error = '无法更新暂停记录，请检查目录权限。'
        failed = true
      }
    }
    if (current?.job.task.source === 'Nexus' && current.job.task.status === 'downloading') await change(current.job.task.id, 'pause')
    if (failed) throw new DownloadError('授权已清除，部分暂停记录无法写入。')
  }
  async function checkAccount(work: (signal: AbortSignal) => Promise<NexusAccess>) {
    if (sso || checking) throw new DownloadError('请先完成或取消正在进行的 Nexus 授权核对。')
    const controller = checking = new AbortController()
    try { return await serial(() => work(controller.signal)) }
    finally { if (checking === controller) checking = undefined }
  }
  async function validateAccount(key: string, signal: AbortSignal) {
    try {
      const account = await verifyNexusAccount(request, key, signal)
      if (signal.aborted) throw new DownloadError('本次 Nexus 授权核对已取消。')
      return account
    } catch (error) {
      if (signal.aborted) throw new DownloadError('本次 Nexus 授权核对已取消。')
      if (error instanceof NexusAccountRejected) throw error
      if (error instanceof DownloadError) throw error
      throw new DownloadError('无法验证 Nexus 授权，请检查网络后重试。')
    }
  }
  async function connectAccount(key: string, signal: AbortSignal) {
    if (suspendingNexus) throw new DownloadError('正在暂停原账号的任务，请稍后重新连接。')
    if (typeof key !== 'string' || !/^[!-~]{12,1024}$/.test(key)) throw new DownloadError('请输入有效的 Nexus API Key。')
    if (signal?.aborted) throw new DownloadError('本次 Nexus 登录已取消。')
    if (access !== 'unconfigured') throw new DownloadError('请先断开当前 Nexus 账号。')
    const verified = await validateAccount(key, signal).catch(error => {
      if (error instanceof NexusAccountRejected) throw new DownloadError('无法验证 Nexus 授权。请核对授权是否已撤销或失效。')
      throw error
    })
    if (signal.aborted) throw new DownloadError('本次 Nexus 授权核对已取消。')
    forgetNexus()
    nexusKey = key
    sessionTag = verified.tag
    access = verified.access
    return access
  }
  async function recheckAccount(signal: AbortSignal) {
    const key = nexusKey
    if (!key || !sessionTag) throw new DownloadError('请先连接 Nexus 账号。')
    try {
      const verified = await validateAccount(key, signal)
      if (signal.aborted) throw new DownloadError('本次 Nexus 授权核对已取消。')
      if (key !== nexusKey || sessionTag !== verified.tag) throw new NexusAccountRejected()
      const previous = access
      accountRevision++
      access = verified.access
      if (previous !== access) {
        clearNexusResults()
        // Do not turn a Premium job into a standard-account download silently.
        // Require a fresh per-file grant and explicit resume on a downgrade.
        if (access === 'standard') {
          clearNexusAuthorizations()
          suspendingNexus = true
          try { await pauseNexusJobs() }
          finally { suspendingNexus = false; pump() }
        }
      }
      return access
    } catch (error) {
      if (error instanceof NexusAccountRejected && !signal.aborted) {
        forgetNexus()
        await pauseNexusJobs()
      }
      throw error
    }
  }
  const api: DownloadApi = {
    workshopUpdates: ids => checkWorkshopUpdates(ids, id => lookup(id).item, publicWorkshop),
    async workshopBrowse(options, requestId = randomUUID()) {
      if (typeof requestId !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(requestId)) throw new DownloadError('工坊请求标识无效。')
      browsing?.controller.abort()
      const current = browsing = { id: requestId, controller: new AbortController() }
      try {
        const { items, official, ...page } = await browseWorkshop(options, publicWorkshop, current.controller.signal)
        if (browsing !== current || current.controller.signal.aborted) throw new DownloadError('已取消工坊检索。')
        const [fallback, ...entries] = remember([official, ...items])
        return { ...page, official: fallback, items: entries }
      } finally { if (browsing === current) browsing = undefined }
    },
    async cancelWorkshopBrowse(requestId) {
      if (browsing && browsing.id === requestId) browsing.controller.abort()
    },
    async workshopCover(entryId) { return workshopCover(publicWorkshop, lookup(entryId)) },
    async workshopRequired(entryId) { return workshopRequired(publicWorkshop, lookup(entryId), options.steam) },
    async workshop(includeIncomplete) { return remember(await installedWorkshop(options.steam, includeIncomplete === true)) },
    async workshopRefresh(entryId) { return refreshSteamEntry(lookup(entryId).item, options.steam) },
    async nexusStatus() { return access },
    async nexusPackage(id, gameVersion) {
      await ready()
      const job = findJob(id)
      return reviewNexusPackage(options.root, finished(job), job.task, gameVersion)
    },
    async nexusSsoStatus() {
      return !hasNexusApplication(options.nexusApplication) ? 'unavailable' : sso ? 'waiting' : 'ready'
    },
    async connectNexusSso() {
      const slug = options.nexusApplication
      if (!hasNexusApplication(slug)) throw new DownloadError('此版本未配置 Nexus 官方应用标识。')
      if (sso || checking || access !== 'unconfigured') throw new DownloadError('已连接 Nexus 或有正在进行的授权。')
      const controller = sso = new AbortController()
      try {
        const key = await authorizeNexus(slug, options.openExternal, controller.signal, options.socketFor)
        return await serial(() => connectAccount(key, controller.signal))
      } finally { if (controller === sso) sso = undefined }
    },
    async cancelNexusSso() { sso?.abort() },
    async openNexusKeys() {
      // No URL, key or query parameter is accepted from the renderer.
      try { await options.openExternal('https://www.nexusmods.com/users/myaccount?tab=api+access') }
      catch { throw new DownloadError('无法打开 Nexus 个人 API Key 管理页，请从官网账户设置进入。') }
    },
    connectNexus: key => checkAccount(signal => connectAccount(key, signal)),
    recheckNexus: () => checkAccount(recheckAccount),
    async cancelNexusCheck() { checking?.abort() },
    disconnectNexus: () => {
      sso?.abort()
      checking?.abort()
      return serial(async () => {
        forgetNexus()
        await pauseNexusJobs()
      })
    },
    nexusLink: expectedEntryId => serial(async () => {
      if (!nexusKey) throw new DownloadError('请先连接 Nexus 账号。')
      const expected = expectedEntryId === undefined ? undefined : lookup(expectedEntryId).item
      if (expected && (expected.source !== 'Nexus' || !expected.nexusDownload)) {
        throw new DownloadError('请选择可授权的 Nexus 文件。')
      }
      let link: string | undefined
      try { link = options.readNxm?.().trim() }
      catch { throw new DownloadError('无法读取剪贴板，请重新复制官网 NXM 链接后重试。') }
      if (!link || link.length > 2048 || !/^nxm:\/\/projectzomboid\/mods\/\d+\/files\/\d+\/?\?/i.test(link)) {
        throw new DownloadError('剪贴板中没有 Project Zomboid 的 NXM 授权链接。请复制下载链接地址，普通网页地址不能用于授权。')
      }
      try {
        return remember(await findNexusDownloads(link, request, nexusKey, expected, sessionTag))
      } catch (error) {
        if (error instanceof NexusAccountRejected) rejectAccount()
        if (error instanceof DownloadError) throw error
        throw new DownloadError('无法核对 NXM 授权，请重新获取链接。')
      }
    }),
    async search(source, query) {
      const search = async () => {
        try { return remember(await findDownloads(source, query, source === 'Steam' ? publicWorkshop : request, options.steam, nexusKey, sessionTag)) }
        catch (error) {
          if (error instanceof NexusAccountRejected) rejectAccount()
          throw new DownloadError(error instanceof DownloadError ? error.message : '无法读取来源，请检查链接、网络和来源状态。')
        }
      }
      return source === 'Nexus' ? serial(search) : search()
    },
    async open(entryId) {
      const { item } = lookup(entryId)
      if (item.source === 'Steam') {
        try { return await options.openExternal('steam://openurl/' + item.page) } catch { /* Browser fallback. */ }
      }
      await options.openExternal(item.page)
    },
    start: entryId => serial(async () => {
      const { asset } = lookup(entryId)
      if (!asset) throw new DownloadError('该项目需通过官方页面操作。')
      if (asset.source === 'Nexus') assertNexusReady(asset, access, nexusKey)
      await ready()
      const related = matching(asset)
      const duplicate = related.find(({ task }) => ['queued','downloading','verifying','paused'].includes(task.status))
      if (duplicate) {
        if (!sameRelease(duplicate, asset)) throw new DownloadError('同号附件的版本、大小或摘要已变化，请先核对队列中的任务。')
        return { ...duplicate.task }
      }
      const completed = await cached(related, asset)
      if (completed) return { ...completed.task }
      const failed = related.find(job => job.task.status === 'failed' && sameRelease(job, asset))
      if (failed && !await regular(finished(failed))) {
        await publish(failed, { status: 'queued', error: null })
        pump()
        return { ...failed.task }
      }
      const job = await create(asset.name, asset.bytes, asset)
      pump()
      return { ...job.task }
    }),
    async importZip() {
      const source = await options.pickZip()
      if (!source) return null
      const stat = await regular(source)
      if (!stat) throw new DownloadError('本地文件不可用。')
      const job = await create(path.basename(source), Number(stat.size))
      try {
        await checkedDirectory(folder(job))
        await fs.copyFile(source, partial(job), constants.COPYFILE_EXCL)
        const after = await regular(source)
        if (after?.ino !== stat.ino || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs) {
          throw new DownloadError('复制期间源文件已变化，请重新选择。')
        }
        job.task.received = Number(stat.size)
        await commit(job)
      } catch (error) {
        const message = problem(error)
        await publish(job, { status: 'failed', error: message })
        throw new DownloadError(message)
      }
      return { ...job.task }
    },
    async list() {
      await ready()
      return [...jobs.values()].map(job => {
        const task = { ...job.task }
        if (task.source === 'Nexus' && (task.status === 'paused' || task.status === 'failed')) {
          task.nexusRequired = nexusRequirement(assetFor(job), access, nexusKey)
        }
        return task
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },
    control: (id, command) => serial(() => change(id, command))
  }
  const packageFor = async (id: string): Promise<Completed> => {
    await ready()
    const job = findJob(id)
    const { task } = job
    if (task.status !== 'completed' || !task.sha256) throw new DownloadError('请先完成下载和校验。')
    await verify(finished(job), task.total!, task.sha256)
    return { path: finished(job), task: { ...task } }
  }
  return {
    api, packageFor,
    lookupWorkshopId: (entryId: string) => lookup(entryId).item.workshopId,
    lookupWorkshopModIds: (entryId: string) => lookup(entryId).item.modIds ?? []
  }
}
