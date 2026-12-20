import type { ServerDraft, ServerEdit, ServerSettings } from '../shared/server-management'
import { iniFields, loadoutFields, sandboxFields, newServerDraft, type ServerField } from '../shared/server-fields'
import { normalizeModId } from './mod-resolver'
import { validWorkshopId } from './mod-download-workshop'

export { newServerDraft }

const fields = {
  ini: new Map(iniFields.map(f => [f.key, f])),
  sandbox: new Map(sandboxFields.map(f => [f.key, f]))
}
const aliases = new Map(iniFields.map(f => [f.key.toLowerCase(), f.key]))
type Kind = 'ini' | 'sandbox'
type Span = { start: number; end: number }
type Table = { close: number; commaAt?: number }
type Document = { values: Record<string, string>; spans: Map<string, Span>; tables: Map<string, Table> }

function parseIni(text: string): Document {
  const values: Record<string, string> = {}
  const spans = new Map<string, Span>()
  for (const match of text.matchAll(/^([\uFEFF \t]*([A-Za-z_][A-Za-z_0-9]*)[ \t]*=[ \t]*)([^\r\n]*)/gm)) {
    const key = aliases.get(match[2].toLowerCase())
    if (!key) continue
    if (spans.has(key)) throw new Error('服务器有重复配置项，请先核对 ' + key)
    const start = match.index + match[1].length
    const value = match[3].trimEnd()
    spans.set(key, { start, end: start + value.length })
    values[key] = value
  }
  return { values, spans, tables: new Map() }
}

// The grammar deliberately accepts only an assignment of literal tables,
// numbers, quoted data and booleans. No Lua runtime, expressions or calls.
function parseSandbox(text: string): Document {
  const values: Record<string, string> = {}
  const spans = new Map<string, Span>()
  const tables = new Map<string, Table>()
  if (!text.length) return { values, spans, tables }
  let offset = 0
  let count = 0
  const blockStart = /--\[=*\[/y
  const invalid = () => new Error('沙盒文件含重复字段、表达式或不支持的语法。只接受 SandboxVars 静态表。')
  const skip = () => {
    while (offset < text.length) {
      if (/\s/.test(text[offset])) offset++
      else if (text.startsWith('--', offset)) {
        blockStart.lastIndex = offset
        if (blockStart.test(text)) throw invalid()
        while (offset < text.length && text[offset] !== '\r' && text[offset] !== '\n') offset++
      } else break
    }
  }
  const read = (pattern: RegExp) => {
    skip()
    pattern.lastIndex = offset
    const token = pattern.exec(text)
    if (!token) throw invalid()
    offset = pattern.lastIndex
    return token[0]
  }
  const table = (prefix: string, depth: number) => {
    if (depth > 12) throw invalid()
    read(/\{/y)
    const info: Table = { close: -1 }
    tables.set(prefix, info)
    const seen = new Set<string>()
    while (offset < text.length) {
      skip()
      if (text[offset] === '}') { info.close = offset++; return }
      const key = read(/[A-Za-z_][a-zA-Z_0-9]*/y)
      if (seen.has(key) || ++count > 12000 || key.length > 180) throw invalid()
      seen.add(key)
      const full = prefix ? prefix + '.' + key : key
      read(/=/y)
      skip()
      if (text[offset] === '{') {
        if (fields.sandbox.has(full)) throw invalid()
        table(full, depth + 1)
      } else {
        const start = offset
        const value = read(/(?:true|false|nil|-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')/y)
        spans.set(full, { start, end: offset })
        if (fields.sandbox.has(full)) {
          if (value.startsWith('"') || value.startsWith("'") || value === 'nil') throw invalid()
          values[full] = value
        }
      }
      info.commaAt = offset
      skip()
      if (text[offset] === ',' || text[offset] === ';') { offset++; delete info.commaAt }
      else if (text[offset] !== '}') throw invalid()
    }
    throw invalid()
  }
  read(/SandboxVars/y)
  read(/=/y)
  table('', 0)
  skip()
  if (text[offset] === ';') { offset++; skip() }
  if (offset !== text.length) throw invalid()
  return { values, spans, tables }
}

export function readSettings(ini: string, sandbox: string): ServerSettings {
  return { ini: parseIni(ini).values, sandbox: parseSandbox(sandbox).values }
}

function split(field: string, value: string): string[] {
  const parts = value.split(field === 'Map' ? /;/ : /[;,]/)
  return parts.map(v => field === 'Mods' ? normalizeModId(v) : v.trim()).filter(Boolean)
}

export function serverLoadout(settings: ServerSettings) {
  const ini = settings.ini
  return { modIds: split('Mods', ini.Mods ?? ''), workshopIds: split('WorkshopItems', ini.WorkshopItems ?? ''), maps: split('Map', ini.Map || 'Muldraugh, KY') }
}

function validate(field: ServerField, value: unknown) {
  const { key, type, min, max } = field
  const invalid = () => new Error('配置项 ' + key + ' 格式或数值范围不正确。')
  if (typeof value !== 'string' || value.length > (type === 'list' ? 64000 : 4096) ||
      /[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069\uFEFF]/.test(value) || value !== value.trim()) throw invalid()
  if (type === 'boolean' && !['true', 'false'].includes(value)) throw invalid()
  if (type === 'integer' || type === 'number') {
    const number = Number(value)
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) ||
        !Number.isFinite(number) || number < (min ?? -2147483648) || number > (max ?? 2147483647) ||
        (type === 'integer' && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(number)))) throw invalid()
  }
  if (type === 'list') {
    const ids = split(key, value)
    if (value && !ids.length) throw invalid()
    if (new Set(ids).size !== ids.length) throw new Error(key + ' 含重复项，请核对加载顺序。')
    for (const id of ids) {
      if (id.length > 200 || /[\\/:*?"<>|=]/.test(id) || /^\.\.?$/.test(id)) throw invalid()
      if (key === 'WorkshopItems' && !validWorkshopId(id)) throw invalid()
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

export function assertSharedServerSettings(settings: ServerSettings): void {
  if (!record(settings) || Object.keys(settings).some(k => !['ini', 'sandbox'].includes(k))) throw new Error('共享服务器配置结构有误。')
  for (const kind of ['ini', 'sandbox'] as const) {
    if (!record(settings[kind])) throw new Error('缺少共享服务器配置。')
    for (const [key, value] of Object.entries(settings[kind])) {
      const field = fields[kind].get(key)
      if (!field?.shared) throw new Error('共享服务器配置含不允许的字段。')
      validate(field, value)
    }
  }
}

export function shareableServerSettings(settings: ServerSettings): ServerSettings {
  const take = (kind: Kind) => Object.fromEntries(Object.entries(settings[kind]).filter(([key]) => fields[kind].get(key)?.shared))
  const clean = { ini: { Mods: '', WorkshopItems: '', ...take('ini'), Map: settings.ini.Map || 'Muldraugh, KY' }, sandbox: take('sandbox') }
  assertSharedServerSettings(clean)
  return clean
}

function render(kind: Kind, text: string, next: Record<string, string>, changes: ServerEdit[]) {
  const parsed = kind === 'ini' ? parseIni(text) : parseSandbox(text)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const patches: (Span & { value: string })[] = []
  const additions = new Map<string, string[]>()
  const append = (prefix: string, line: string) => {
    const rows = additions.get(prefix) ?? []
    rows.push(line)
    additions.set(prefix, rows)
  }
  const create = new Map<string, string[]>()
  for (const [key, value] of Object.entries(next)) {
    const field = fields[kind].get(key)
    if (!field) throw new Error('不允许写入未知项或受保护字段。')
    const span = parsed.spans.get(key)
    if (span && parsed.values[key] === value) continue
    validate(field, value)
    changes.push({ file: kind, key, before: parsed.values[key] ?? null, after: value })
    if (span) patches.push({ ...span, value })
    else if (kind === 'ini') append('', key + '=' + value)
    else {
      const parts = key.split('.')
      const leaf = parts.pop()!
      const prefix = parts.join('.')
      const line = leaf + ' = ' + value + ','
      if (parsed.tables.has(prefix)) append(prefix, line)
      else {
        if (parsed.spans.has(prefix) || !prefix) throw new Error('沙盒配置的嵌套层级冲突。')
        const rows = create.get(prefix) ?? []
        rows.push(line)
        create.set(prefix, rows)
      }
    }
  }
  for (const [key, rows] of create) append('', key + ' = { ' + rows.join(' ') + ' },')
  for (const [prefix, rows] of additions) {
    if (kind === 'ini') {
      text += (text && !text.endsWith('\n') ? eol : '') + rows.join(eol) + eol
    } else {
      const table = parsed.tables.get(prefix)!
      const indent = prefix ? '    ' : ''
      const at = table.close
      patches.push({ start: at, end: at, value: eol + rows.map(line => indent + '    ' + line).join(eol) + eol + indent })
      if (table.commaAt !== undefined) patches.push({ start: table.commaAt, end: table.commaAt, value: ',' })
    }
  }
  for (const patch of patches.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, patch.start) + patch.value + text.slice(patch.end)
  }
  return text
}

export function editSettings(draft: ServerDraft, ini: string, sandbox: string, version: string) {
  if (!record(draft) || !record(draft.ini) || !record(draft.sandbox)) throw new Error('服务器草案无效。')
  const changes: ServerEdit[] = []
  const before = readSettings(ini, sandbox)
  const postIni = render('ini', ini, { ...(draft.revision === null ? newServerDraft(draft.name).ini : {}), ...draft.ini }, changes)
  let postSandbox = sandbox
  if (Object.keys(draft.sandbox).length) {
    if (!sandbox) {
      if (!/^(?:41|42)\./.test(version)) throw new Error('无法为此游戏版本确定沙盒格式。')
      postSandbox = 'SandboxVars = {\r\n    ' + (version.startsWith('42.') ? 'Version = 6' : 'VERSION = 5') + ',\r\n}\r\n'
    }
    postSandbox = render('sandbox', postSandbox, draft.sandbox, changes)
  }
  const settings = readSettings(postIni, postSandbox)
  for (const change of changes) {
    if (settings[change.file][change.key] !== change.after) throw new Error('回读配置不一致，已停止。')
  }
  const current = settings.ini
  for (const { key } of loadoutFields) if (key in current) validate(fields.ini.get(key)!, current[key])
  if (Number(current.DefaultPort ?? 16261) === Number(current.UDPPort ?? 16262)) throw new Error('两个 UDP 端口不能相同。')
  const warnings: string[] = []
  if (current.UPnP === 'true') warnings.push('此配置启用了 UPnP，未来启动服务器时可能自动映射端口。')
  if (current.Public === 'true' || current.Open === 'true') warnings.push('服务器公开列出或允许新玩家加入，请核对访问权限。')
  if (current.DoLuaChecksum === 'false') warnings.push('Lua 校验未启用。')
  if (current.PVP === 'true' && before.ini.PVP !== 'true') warnings.push('将允许玩家互相伤害。')
  if (changes.some(c => c.key === 'Map' && c.before)) warnings.push('地图顺序或内容将变化，已有世界请先使用副本测试。')
  if (current.Mods || current.WorkshopItems) warnings.push('清单只记录加载顺序。请在 MOD 中心核对安装项和依赖。')
  return { ini: postIni, sandbox: postSandbox, settings, changes, warnings }
}
