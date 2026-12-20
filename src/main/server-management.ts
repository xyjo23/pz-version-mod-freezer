import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalTarget } from '../shared/incremental'
import type { FreezeConfig } from '../shared/types'
import type { ServerApi, ServerDraft, ServerEdit } from '../shared/server-management'
import { assertSegment, checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { replace, resolveTarget } from './incremental-service'
import { editSettings, readSettings } from './server-config'
import { inspectLocalNetwork, preflightReport, type LocalNetwork } from './server-preflight'

type Options = {
  target: (expected: string) => Promise<IncrementalTarget>
  check: () => Promise<void>
  inspect?: () => Promise<LocalNetwork>
}
type Context = { directory: string; history: string; key: string; version: string }
type Pair = { ini: string | null; sandbox: string | null }
type Receipt = {
  id: string; target: string; name: string; at: string
  state: 'prepared' | 'applied' | 'undoing' | 'undone'
  before: Pair; after: Pair; changes: ServerEdit[]
}

const kinds = ['ini', 'sandbox'] as const
const hash = (text: string | null) => text === null ? null : sha(text)
const hashes = (files: Pair): Pair => ({ ini: hash(files.ini), sandbox: hash(files.sandbox) })
const fileOf = (ctx: Context, name: string, kind: keyof Pair) =>
  path.join(ctx.directory, name + (kind === 'ini' ? '.ini' : '_SandboxVars.lua'))
const backupOf = (directory: string, kind: keyof Pair) => path.join(directory, kind === 'ini' ? 'before.ini' : 'before.lua')
const pending = (tx?: Receipt) => tx?.state === 'prepared' || tx?.state === 'undoing'
const maxBytes = 2 * 1024 * 1024

function validateName(name: string) {
  if (typeof name !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{M}\p{N} _().-]{0,79}$/u.test(name) || /\.ini$/i.test(name)) {
    throw new Error('配置名应为 1–80 个字符，以字母、汉字、数字、下划线或连字符开头。')
  }
  assertSegment(name)
}

async function readText(file: string): Promise<string | null> {
  const stat = await inspectPath(file)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes)) throw new Error('配置文件过大，或存在链接和特殊文件。')
  const buffer = await readRegularFile(file)
  const text = buffer.toString('utf8')
  if (text.includes('\x00') || !Buffer.from(text).equals(buffer)) throw new Error('只允许编辑 UTF-8 文本配置。')
  return text
}

async function pair(ctx: Context, name: string): Promise<Pair> {
  validateName(name)
  if (!await checkedDirectory(ctx.directory, true)) return { ini: null, sandbox: null }
  const [ini, sandbox] = await Promise.all(kinds.map(kind => readText(fileOf(ctx, name, kind))))
  return { ini, sandbox }
}

function revision(ctx: Context, name: string, before: Pair) {
  if (before.ini === null) {
    if (before.sandbox !== null) throw new Error('存在同名独立沙盒文件，请核对后更换配置名。')
    return null
  }
  return sha(JSON.stringify([ctx.key, name, hashes(before)]))
}

function prepare(ctx: Context, draft: ServerDraft, before: Pair) {
  if (revision(ctx, draft.name, before) !== draft.revision) throw new Error('已存在同名配置、冻结版或文件内容已变化，请重新载入。')
  const edits = editSettings(draft, before.ini ?? '', before.sandbox ?? '', ctx.version)
  const after: Pair = { ini: edits.ini, sandbox: edits.sandbox || (before.sandbox === null ? null : '') }
  for (const text of Object.values(after)) {
    if (text !== null && (Buffer.byteLength(text) > maxBytes || Buffer.from(text).toString() !== text)) {
      throw new Error('配置过大或含不支持的字符。')
    }
  }
  return { ...edits, before, after }
}

const latest = (ctx: Context) => path.join(ctx.history, 'latest.json')
const encode = (tx: Receipt) => JSON.stringify({ tx, digest: sha(JSON.stringify(tx)) })

async function receipt(ctx: Context): Promise<Receipt | undefined> {
  if (!await checkedDirectory(ctx.history, true)) return
  const raw = await readText(latest(ctx))
  if (raw === null) return
  try {
    const { tx } = JSON.parse(raw) as { tx: Receipt }
    validateName(tx.name)
    if (typeof tx.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(tx.id) ||
        tx.target !== ctx.key || !['prepared', 'applied', 'undoing', 'undone'].includes(tx.state) ||
        new Date(tx.at).toISOString() !== tx.at || !Array.isArray(tx.changes) || encode(tx) !== raw) throw new Error()
    return tx
  } catch {
    throw new Error('本地服务器备份记录不完整或身份不符，请先核对。')
  }
}

async function writeReceipt(ctx: Context, tx: Receipt, previous?: Receipt) {
  const data = encode(tx)
  if (Buffer.byteLength(data) > maxBytes) throw new Error('服务器变更过多，请分批编辑。')
  await replace(latest(ctx), data, previous ? sha(encode(previous)) : null)
}

function assertSame(actual: Pair, expected: Pair) {
  if (kinds.some(k => actual[k] !== expected[k])) throw new Error('配置内容在操作期间发生变化，已停止。')
}

function serverContext(config: FreezeConfig): Context {
  const root = path.resolve(config.FreezeRoot).toLowerCase()
  const version = config.Version ?? ''
  const key = sha(JSON.stringify([root, version, config.BuildID, config.GameJarSHA256, config.Created]))
  // Raw backups can contain passwords. Keep them out of the frozen version,
  // diagnostic reports, configuration packages and the renderer.
  const history = path.join(config.ManagerRoot, 'backups', 'server-config', key)
  return { directory: path.join(config.CachePath, 'Server'), history, version, key }
}

export async function assertServerSettled(config: FreezeConfig): Promise<void> {
  if (config.StorageMode === 'ThinReference' || !config.ManagerRoot ||
      path.relative(path.join(config.ManagerRoot, 'frozen'), path.dirname(config.FreezeRoot)) !== '' ||
      path.relative(path.join(config.FreezeRoot, 'cache'), config.CachePath) !== '') return
  if (pending(await receipt(serverContext(config)))) throw new Error('服务器配置写入中断，请先在服务器管理中恢复。')
}

export function createServerManager({ target, check, inspect = inspectLocalNetwork }: Options): ServerApi {
  const tickets = new Map<string, { expected: string; key: string; draft: ServerDraft; expires: number }>()
  async function context(expected: string): Promise<Context> {
    if (!expected || expected === 'Steam') throw new Error('请选择健康的受管冻结版。')
    const selected = await target(expected)
    const { root } = await resolveTarget(selected)
    if (expected !== root) throw new Error('冻结版选择已变化。')
    const ctx = serverContext(selected.config)
    await checkedDirectory(ctx.directory, true)
    await checkedDirectory(ctx.history, true)
    return ctx
  }

  async function undo(expected: string, operationId: string) {
    const ctx = await context(expected)
    const tx = await receipt(ctx)
    if (!tx || tx.state === 'undone' || tx.id !== operationId) throw new Error('没有匹配的最近变更可供撤销。')
    const backupPath = path.join(ctx.history, tx.id)
    await checkedDirectory(backupPath)
    const before: Pair = { ini: null, sandbox: null }
    for (const k of kinds) {
      before[k] = await readText(backupOf(backupPath, k))
      if (hash(before[k]) !== tx.before[k]) throw new Error('原始配置备份缺失或已变化。')
    }
    // Replay just the allowed fields and compare both full files. A replacement
    // backup cannot silently change unknown values, credentials or Lua source.
    const patch: ServerDraft = { name: tx.name, revision: revision(ctx, tx.name, before), ini: {}, sandbox: {} }
    for (const { file, key, after } of tx.changes) {
      if (!kinds.includes(file) || typeof key !== 'string' || typeof after !== 'string') throw new Error('变更记录无效。')
      patch[file][key] = after
    }
    const { after } = prepare(ctx, patch, before)
    assertSame(hashes(after), tx.after)
    await check()
    const current = await pair(ctx, tx.name)
    if (kinds.some(k => current[k] !== after[k] && !(pending(tx) && current[k] === before[k]))) {
      throw new Error('服务器文件在修改后已变化，拒绝覆盖。')
    }
    const undoing: Receipt = { ...tx, state: 'undoing' }
    await writeReceipt(ctx, undoing, tx)
    for (const k of kinds) {
      const content = before[k]
      if (content === current[k]) continue
      const file = fileOf(ctx, tx.name, k)
      if (content !== null) await replace(file, content, hash(current[k]))
      else {
        await checkedDirectory(ctx.directory)
        await checkedDirectory(backupPath)
        if (await readText(file) !== current[k]) throw new Error('文件在撤销期间发生变化。')
        await fs.rename(file, path.join(backupPath, 'removed-' + randomUUID() + '.' + k))
      }
    }
    assertSame(await pair(ctx, tx.name), before)
    await writeReceipt(ctx, { ...tx, state: 'undone' }, undoing)
    tickets.clear()
    return { id: tx.id, name: tx.name, message: '已撤销最近一次配置变更。', backupPath }
  }

  return {
    async list(expected) {
      const ctx = await context(expected)
      const tx = await receipt(ctx)
      const names: string[] = []
      if (await checkedDirectory(ctx.directory, true)) {
        for (const entry of await fs.readdir(ctx.directory, { withFileTypes: true })) {
          if (!entry.isFile() || !/\.ini$/i.test(entry.name)) continue
          const name = entry.name.slice(0, -4)
          try { validateName(name) } catch { continue }
          names.push(name)
        }
      }
      const last = tx && tx.state !== 'undone' ? { id: tx.id, name: tx.name, at: tx.at, pending: pending(tx) } : null
      return { names: names.sort(), last }
    },
    async read(expected, name) {
      const ctx = await context(expected)
      const before = await pair(ctx, name)
      const id = revision(ctx, name, before)
      if (!id) throw new Error('服务器配置不存在。')
      return { name, revision: id, ...readSettings(before.ini!, before.sandbox ?? '') }
    },
    async preflight(expected, draft) {
      const ctx = await context(expected)
      const plan = prepare(ctx, draft, await pair(ctx, draft?.name))
      return preflightReport(plan.settings, await inspect().catch(() => ({})), plan.warnings)
    },
    async preview(expected, input) {
      const ctx = await context(expected)
      if (pending(await receipt(ctx))) throw new Error('上一次配置写入未完成，请先撤销。')
      const draft = structuredClone(input)
      const { changes, warnings } = prepare(ctx, draft, await pair(ctx, draft?.name))
      const token = randomUUID()
      for (const [id, ticket] of tickets) if (tickets.size >= 16 || Date.now() > ticket.expires) tickets.delete(id)
      tickets.set(token, { expected, key: ctx.key, draft, expires: Date.now() + 600000 })
      return { name: draft.name, changes, warnings, token }
    },
    async apply(expected, token) {
      const ticket = tickets.get(token)
      tickets.delete(token)
      if (!ticket || ticket.expected !== expected || Date.now() > ticket.expires) throw new Error('预览已失效，请重新预览。')
      const ctx = await context(expected)
      if (ticket.key !== ctx.key) throw new Error('冻结版身份已变化，请重新预览。')
      const previous = await receipt(ctx)
      if (pending(previous)) throw new Error('上一次配置写入未完成，请先撤销。')
      const { draft } = ticket
      const { name } = draft
      const { before, after, changes } = prepare(ctx, draft, await pair(ctx, name))
      if (!changes.length) throw new Error('服务器配置没有变化。')
      await check()
      const id = randomUUID()
      const backupPath = path.join(ctx.history, id)
      await fs.mkdir(ctx.history, { recursive: true, mode: 0o700 })
      await checkedDirectory(ctx.history)
      await fs.mkdir(backupPath, { mode: 0o700 })
      for (const k of kinds) if (before[k] !== null) await replace(backupOf(backupPath, k), before[k]!, null)
      const tx: Receipt = {
        id, name, at: new Date().toISOString(), target: ctx.key, state: 'prepared',
        before: hashes(before), after: hashes(after), changes
      }
      await replace(path.join(backupPath, 'edit.json'), encode(tx), null)
      if ((await context(expected)).key !== ctx.key) throw new Error('冻结版身份已变化，请重新预览。')
      await check()
      assertSame(await pair(ctx, name), before)
      await fs.mkdir(ctx.directory, { recursive: true })
      await checkedDirectory(ctx.directory)
      await writeReceipt(ctx, tx, previous)
      try {
        for (const k of kinds) if (before[k] !== after[k]) await replace(fileOf(ctx, name, k), after[k]!, tx.before[k])
        assertSame(await pair(ctx, name), after)
        await writeReceipt(ctx, { ...tx, state: 'applied' }, tx)
      } catch (error) {
        try { await undo(expected, id) } catch {
          throw new Error('写入中断，自动撤销未完成。请核对备份后从服务器管理撤销。' + backupPath)
        }
        throw error
      }
      tickets.clear()
      return { id, name, message: '已写入冻结版服务器配置。', backupPath }
    },
    undo
  }
}
