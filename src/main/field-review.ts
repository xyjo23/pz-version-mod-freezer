import path from 'node:path'
import { promises as fs } from 'node:fs'
import { canReview, fieldSteps, type FieldBook, type FieldReviewApi } from '../shared/field-review'
import { stamp } from './dedup-files'
import { fieldEvidence, settingFiles, worldFiles, type ReviewOptions } from './field-evidence'
import { fieldSession } from './game-session'
import { checkedDirectory, inspectPath, readRegularFile } from './incremental-files'
import { atomicWriteJsonIfChanged } from './safe-write'

const line = (value: unknown, size: number) => typeof value === 'string' && value.length <= size &&
  !!value.trim() && !/[\x00-\x1f\x7f]/.test(value)
const outcomes = ['ok', 'issue', 'unavailable']
const validTime = (at: string) => typeof at === 'string' && Number.isFinite(Date.parse(at)) &&
  new Date(at).toISOString() === at
const validId = (id: string) => typeof id === 'string' && /^\d{13}-[a-f0-9-]{36}$/.test(id)

function validBook(book: FieldBook, tasks: Set<string>, mods: string[]) {
  if (!book || !Array.isArray(book.notes) || !Array.isArray(book.shots) || !Array.isArray(book.settings) ||
    book.notes.length > tasks.size || book.settings.length > mods.length || book.shots.length > 80) return false
  const shots = new Map(book.shots.map((shot, i) => [shot?.session, i]))
  return new Set(book.notes.map(row => row?.key)).size === book.notes.length &&
    new Set(book.settings.map(row => row?.id)).size === book.settings.length && shots.size === book.shots.length &&
    book.notes.every(row => row && tasks.has(row.key) && validId(row.session) && validTime(row.at) &&
      outcomes.includes(row.result) && line(row.note, 180)) &&
    book.shots.every((shot, i) => shot && validId(shot.session) && validTime(shot.at) &&
      (!i || book.shots[i - 1].at < shot.at) && /^[A-F0-9]{64}$/.test(shot.binding) &&
      Array.isArray(shot.files) && shot.files.length <= worldFiles.length + settingFiles.length &&
      shot.files.every(f => f && [...worldFiles, ...settingFiles].includes(f.name) &&
        /^[a-f0-9]{64}$/.test(f.sha256) && Number.isSafeInteger(f.bytes) && f.bytes >= 0)) &&
    book.settings.every(row => row && mods.includes(row.id) && line(row.option, 64) && line(row.before, 64) &&
      shots.has(row.initialSession) && ((row.after === undefined && row.reloadSession === undefined) ||
        (!!row.reloadSession && line(row.after, 64) && shots.get(row.reloadSession)! > shots.get(row.initialSession)! &&
          book.shots[shots.get(row.reloadSession)!].binding === book.shots[shots.get(row.initialSession)!].binding)))
}

// Each mutation runs under the IPC exclusive lock and verifies the view's
// revision. History and world records are never modified by this service.
export function createFieldReview(options: ReviewOptions): FieldReviewApi {
  const store = path.join(options.base, 'field-reviews')
  return async (id, command) => {
    if (!validId(id) || !command || typeof command !== 'object') throw new Error('复核请求无效。')
    const selected = await fieldSession(path.join(options.base, 'game-sessions'), id)
    const { scope, latest, session } = selected
    if (!canReview(session)) throw new Error('请选择已确认按清单入场并正常退出的 42.23 冻结版会话。')
    const key = stamp([scope, session.version, session.buildId, session.modIds])
    const tasks = new Set(fieldSteps(session.modIds).map(t => t.key))
    const file = path.join(store, key + '.json')
    const metadata = async () => (await checkedDirectory(store, true)) && await inspectPath(file)
    const read = async (): Promise<FieldBook> => {
      const stat = await metadata()
      if (!stat) return { notes: [], shots: [], settings: [] }
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1024 * 1024) throw new Error('复核记录文件异常。')
      const { schema, scopeKey, book, checksum } = JSON.parse((await readRegularFile(file)).toString('utf8'))
      if (schema !== 1 || scopeKey !== key || !validBook(book, tasks, session.modIds) || checksum !== stamp([key, book])) {
        throw new Error('复核记录校验失败，已保留原文件。')
      }
      return book
    }
    const book = await read()
    const revision = stamp([key, book])
    if (command.action === 'read') return { ...book, revision, latest }
    if (command.revision !== revision) throw new Error('复核进度已变化，请刷新后重试。')
    if (command.action === 'note') {
      const { key: task, result, note } = command
      if (!tasks.has(task)) throw new Error('核查点不在当前清单中。')
      book.notes = book.notes.filter(r => r.key !== task)
      if (result !== 'clear') {
        if (!outcomes.includes(result) || !line(note, 180)) throw new Error('请简述实际观察或无法核查的原因。')
        book.notes.push({ key: task, session: id, at: new Date().toISOString(), result, note: note.trim() })
      }
    } else if (command.action === 'capture') {
      if (book.shots.some(row => row.session === id)) throw new Error('本会话已有证据，请在下一次正常退出后采集。')
      if (book.shots.length >= 80) throw new Error('当前清单已保存 80 次离线证据，已保留原记录。')
      const last = book.shots.at(-1)
      if (last && Date.parse(last.at) >= Date.parse(session.startedAt)) throw new Error('请在上次采集后重新启动并读档。')
      const shot = await fieldEvidence(options, selected)
      if (last && last.binding !== shot.binding) throw new Error('副本目录或清单已更换，无法与原证据比较。请使用新的独立副本。')
      book.shots.push(shot)
    } else if (command.action === 'setting') {
      const { option, value, stage } = command
      if (!line(option, 64) || !line(value, 64)) throw new Error('请填写实际测试的设置项和值。')
      if (!latest || book.shots.at(-1)?.session !== id) throw new Error('请在最近一次退出后先采集离线证据。')
      const existing = book.settings.find(row => row.id === command.id)
      if (stage === 'initial') {
        if (!session.storageWarnings?.mods.some(row => row.selected && row.modId === command.id)) {
          throw new Error('只能记录本会话清单内有存储警告的 MOD。')
        }
        if (existing) throw new Error('此项已有首次观察记录。')
        book.settings.push({ id: command.id, option: option.trim(), before: value.trim(), initialSession: id })
      } else if (stage === 'reload' && existing && existing.option === option && existing.initialSession !== id && !existing.reloadSession) {
        const first = book.shots.find(row => row.session === existing.initialSession)
        if (!first || first.binding !== book.shots.at(-1)?.binding || Date.parse(first.at) >= Date.parse(session.startedAt)) {
          throw new Error('需要在同一副本上次采集后重新启动并读档。')
        }
        existing.after = value.trim()
        existing.reloadSession = id
      } else throw new Error('需在同一设置项的下一次独立会话核对重载值。')
    } else throw new Error('不支持的复核操作。')

    if (!validBook(book, tasks, session.modIds)) throw new Error('复核记录格式无效。')
    if (stamp([key, await read()]) !== revision) throw new Error('复核进度已变化，请刷新后重试。')
    if (!await checkedDirectory(store, true)) await fs.mkdir(store)
    await checkedDirectory(store)
    const checksum = stamp([key, book])
    await atomicWriteJsonIfChanged(file, { schema: 1, scopeKey: key, book, checksum })
    return { ...book, revision: checksum, latest }
  }
}
