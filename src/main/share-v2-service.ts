import { randomUUID, type KeyObject } from 'node:crypto'

import type { IncrementalTarget } from '../shared/incremental'
import type { ServerApi, ServerDraft } from '../shared/server-management'
import type { ShareApplyResult, ShareManifest, ShareReview, ShareSelection, ShareV2Api } from '../shared/share-v2'
import { sha } from './incremental-files'
import { resolveTarget } from './incremental-service'
import { newServerDraft, serverLoadout, shareableServerSettings } from './server-config'
import { canonicalizeShareValue } from './share-package-format'
import { checkLoadout, gameDiff, localGame } from './share-v2-evidence'
import { publicFingerprint, sameList, signPackage, validateManifest, verifyPackage } from './share-v2-format'
import { createShareStorage, readPackage, writePackage, type KeyStorage } from './share-v2-storage'

type Options = KeyStorage & {
  target(expected: string): Promise<IncrementalTarget>
  check(): Promise<void>
  pickOpen(): Promise<string | null>
  pickSave(): Promise<string | null>
  servers: ServerApi
}
type Source =
  | { direction: 'export'; key: KeyObject; packageId: string; createdAt: string }
  | { direction: 'import'; file: string }
type Ticket = {
  source: Source
  expected: string
  selection: ShareSelection
  token: string
  digest: string
  expires: number
}
type Review = Omit<ShareReview, 'token'>

function select(value: ShareSelection): ShareSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请选择共享内容。')
  const { server, profileId } = value
  if (server !== null && (typeof server !== 'string' || !server.trim() || server.length > 240 || /[\\/:*?"<>|\x00-\x1f]/.test(server))) {
    throw new Error('服务器名称无效。')
  }
  if (profileId !== null && (typeof profileId !== 'string' || !profileId)) throw new Error('档案 ID 无效。')
  return { server, profileId }
}

function orderDiff(review: Review, context: string, from: { modIds: string[]; workshopIds: string[]; maps?: string[] }) {
  function compare(label: string, current: string[], shared: string[]) {
    if (sameList(current, shared)) return
    const isOrder = sameList([...current].sort(), [...shared].sort())
    review.warnings.push(context + '的' + label + (isOrder ? '顺序' : '清单') + '不同。本地为 ' + (current.join(' → ') || '空') + '。')
  }
  compare(' MOD ', from.modIds, review.manifest.profile.modIds)
  compare('工坊', from.workshopIds, review.manifest.profile.workshopIds)
  if (from.maps) compare('地图', from.maps, review.manifest.maps)
}

async function serverDiff(servers: ServerApi, target: string, review: Review) {
  const { settings } = review.manifest
  const { server } = review.selection
  const blocked = review.serverBlockers
  if (!settings) blocked.push('本包未包含服务器配置。')
  else if (!server) blocked.push('请指定现有或新建服务器名称。')
  else {
    try {
      const existing = (await servers.list(target)).names.find(name => name.toLowerCase() === server.toLowerCase())
      const draft = existing ? await servers.read(target, existing) : newServerDraft(server)
      review.newServer = !existing
      if (existing) orderDiff(review, '本地服务器', serverLoadout(draft))
      const merged: ServerDraft = {
        name: draft.name, revision: draft.revision,
        ini: { ...draft.ini, ...settings.ini },
        sandbox: { ...draft.sandbox, ...settings.sandbox }
      }
      const preview = await servers.preview(target, merged)
      review.changes = preview.changes
      review.warnings.push(...preview.warnings)
      if (!preview.changes.length) blocked.push('本地服务器的共享字段已经一致。')
      return { revision: draft.revision, token: preview.token }
    } catch (error) {
      blocked.push(error instanceof Error ? error.message : '无法预览服务器差异。')
    }
  }
  return null
}

const changeResult = (change: { id: string; message: string; backupPath: string }): ShareApplyResult => ({
  message: change.message, operationId: change.id, backupPath: change.backupPath
})

export function createShareV2(options: Options): ShareV2Api {
  const storage = createShareStorage(options)
  let pending: Ticket | null = null
  const undoable = new Map<string, string>()

  async function analyze(expected: string, selection: ShareSelection, source: Source) {
    const target = await options.target(expected)
    const { config } = target
    const { root, key } = await resolveTarget(target)
    if (root !== expected) throw new Error('冻结版选择已变化。')
    const raw = source.direction === 'import' ? await readPackage(source.file) : null
    const remote = raw && verifyPackage(raw)
    const game = await localGame(config)
    const profile = selection.profileId ? await storage.profile(selection.profileId) : null
    const warnings: string[] = []
    const blockers: string[] = []
    let revision: string | null = null
    let fingerprint: string
    let manifest: ShareManifest
    let signer: ShareReview['signer']
    let serverToken: string | null = null
    if (source.direction === 'export') {
      const draft = selection.server ? await options.servers.read(expected, selection.server) : null
      revision = draft?.revision ?? null
      const settings = draft ? shareableServerSettings(draft) : null
      const order = settings && serverLoadout(settings)
      const loadout = profile?.loadout ?? order
      if (!loadout) throw new Error('请至少选择一个 MOD 档案或已有服务器。')
      if (profile) {
        const diff = gameDiff(profile.game, game)
        if (diff) blockers.push('所选档案与当前游戏的' + diff + '不同。')
        if (order && (!sameList(profile.loadout.modIds, order.modIds) || !sameList(profile.loadout.workshopIds, order.workshopIds))) {
          blockers.push('所选档案和服务器的 MOD 或工坊清单、顺序不一致，请单独分享或先核对档案。')
        }
      }
      manifest = {
        appId: '108600', packageId: source.packageId, createdAt: source.createdAt, game,
        profile: { kind: profile?.binding.kind ?? 'server', modIds: loadout.modIds, workshopIds: loadout.workshopIds },
        mods: [], maps: order?.maps ?? [], settings
      }
      fingerprint = publicFingerprint(source.key)
      signer = 'self'
    } else {
      if (!remote) throw new Error('无法读取共享包 v2。')
      manifest = remote.manifest
      fingerprint = remote.fingerprint
      signer = await storage.signer(fingerprint)
      const diff = gameDiff(manifest.game, game)
      if (diff) blockers.push('共享包与当前游戏的' + diff + '不同。')
    }

    const evidence = await checkLoadout(config, game.version, manifest.profile, manifest.maps, remote?.manifest.mods)
    blockers.push(...evidence.blockers)
    warnings.push(...evidence.warnings)
    const review: Review = {
      direction: source.direction, selection, manifest, fingerprint, signer, localGame: game,
      blockers, warnings, changes: [], serverBlockers: [], newServer: false
    }
    if (source.direction === 'export') {
      manifest.mods = evidence.mods
      if (!blockers.length) validateManifest(manifest)
    } else {
      if (profile) {
        orderDiff(review, '本地档案', profile.loadout)
        const diff = gameDiff(profile.game, manifest.game)
        if (diff) warnings.push('所选对照档案与共享包的' + diff + '不同。')
      }
      const server = await serverDiff(options.servers, expected, review)
      revision = server?.revision ?? null
      serverToken = server?.token ?? null
    }
    // Bind even local-only fields (server revision, profile digest, paths) without serializing them in the package.
    const digest = () => sha(canonicalizeShareValue({
      review, revision, profile: profile?.profileDigest ?? null, file: raw ? sha(raw) : null,
      key, evidence: evidence.mods
    }))
    return { digest, review, serverToken, config }
  }

  function issue(expected: string, selection: ShareSelection, source: Source, result: Awaited<ReturnType<typeof analyze>>) {
    const token = randomUUID()
    pending = { expected, source, selection, digest: result.digest(), token, expires: Date.now() + 10 * 60_000 }
    return structuredClone({ ...result.review, token })
  }

  async function preview(expected: string, selection: ShareSelection, source: Source): Promise<ShareReview> {
    return issue(expected, selection, source, await analyze(expected, selection, source))
  }

  function take(expected: string, token: string, direction: Source['direction']): Ticket {
    const ticket = pending
    if (!ticket || ticket.expected !== expected || ticket.token !== token || ticket.source.direction !== direction
      || ticket.expires < Date.now()) throw new Error('共享预览已失效，请重新检查。')
    pending = null
    return ticket
  }

  async function recheck(ticket: Ticket) {
    const result = await analyze(ticket.expected, ticket.selection, ticket.source)
    if (ticket.digest !== result.digest()) throw new Error('共享包、本机信任、游戏、MOD 或配置已经变化，请重新预览。')
    return result
  }

  return {
    async prepare(target, selection) {
      const input = select(selection)
      if (!input.profileId && !input.server) throw new Error('请至少选择一个 MOD 档案或已有服务器。')
      return preview(target, input, {
        direction: 'export', packageId: randomUUID(), createdAt: new Date().toISOString(), key: await storage.prepareKey()
      })
    },
    async create(target, token) {
      const ticket = take(target, token, 'export')
      if (ticket.source.direction !== 'export') throw new Error('请先预览导出内容。')
      const file = await options.pickSave()
      if (!file) return null
      const { review, config } = await recheck(ticket)
      if (review.blockers.length) throw new Error(review.blockers.join('\n'))
      const signed = signPackage(review.manifest, ticket.source.key)
      await storage.persistKey(ticket.source.key)
      await writePackage(file, signed, [options.base, config.FreezeRoot])
      return file
    },
    async inspect(target, selection, previousToken) {
      const input = select(selection)
      if (previousToken !== undefined) {
        const { source } = take(target, previousToken, 'import')
        return preview(target, input, source)
      }
      const file = await options.pickOpen()
      return file ? preview(target, input, { direction: 'import', file }) : null
    },
    async trust(target, token, fingerprint) {
      const ticket = take(target, token, 'import')
      const result = await recheck(ticket)
      const { review } = result
      if (review.signer !== 'unknown' || fingerprint !== review.fingerprint) throw new Error('公钥指纹不匹配或已信任。')
      await storage.trust(fingerprint)
      // The MOD trees were just hashed by recheck. Only the local trust record changed.
      review.signer = await storage.signer(fingerprint)
      return issue(target, ticket.selection, ticket.source, result)
    },
    async forget(fingerprint) {
      await storage.forget(fingerprint)
      pending = null
    },
    async apply(target, token, action) {
      if (action !== 'profile' && action !== 'server') throw new Error('未知的共享应用操作。')
      const ticket = take(target, token, 'import')
      await options.check()
      const { review, serverToken } = await recheck(ticket)
      if (review.signer === 'unknown') throw new Error('请先通过独立渠道核对并信任签名公钥指纹。')
      if (review.blockers.length) throw new Error(review.blockers.join('\n'))
      await options.check()
      if (action === 'profile') {
        const name = await storage.insertProfile(review.manifest)
        return { message: '已新建 MOD 档案 “' + name + '”，未改动存档或服务器。', operationId: null, backupPath: null }
      }
      if (!serverToken || review.serverBlockers.length) throw new Error(review.serverBlockers.join('\n') || '服务器配置不可应用。')
      const result = await options.servers.apply(target, serverToken)
      undoable.set(target, result.id)
      return changeResult(result)
    },
    async undo(target, operationId) {
      if (!operationId || undoable.get(target) !== operationId) throw new Error('找不到本次共享会话对应的服务器同步。')
      await options.check()
      const result = await options.servers.undo(target, operationId)
      undoable.delete(target)
      pending = null
      return changeResult(result)
    }
  }
}
