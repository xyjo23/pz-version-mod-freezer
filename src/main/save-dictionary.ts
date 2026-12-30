// B42 writes two diagnostic dumps beside WorldDictionary.bin. They are not
// required for play. Never execute or extract them, even when their shape
// matches. Only recognise the game's data format at the world root.
export const isDictionaryDump = (name: string) =>
  name === 'WorldDictionaryLog.lua' || name === 'WorldDictionaryReadable.lua'

const limit = 32 * 1024 ** 2
const field = /^(?:[a-zA-Z_]\w*|\d+) = (?:""|true|false|-?\d+|\{),?$/
const row = /^\{ type = ""(?:, [a-zA-Z_]\w* = (?:""|true|false|-?\d+))+ \},?$/
const section = /^--\[\[ ---- (?:ITEMS|ENTITIES|OBJECTS|SPRITES|STRINGS|SCRIPTS) ---- --\]\]$/

export function dictionaryReader(name: string, bytes: number) {
  const invalid = () => new Error('不安全的世界 ZIP 条目 ' + name + '：无法确认是 B42 字典辅助文件，请保留原件并核对来源。')
  if (!isDictionaryDump(name) || !bytes || bytes > limit) throw invalid()
  const log = name === 'WorldDictionaryLog.lua'
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = '', count = 0, prefix = false, record = false, depth = 0, inStrings = false
  function line(raw: string) {
    if (raw.length > 8192 || /[\x00-\x08\x0b-\x1f]/.test(raw)) throw invalid()
    const text = raw.trim()
    if (!text) return
    // Literal values may contain Unicode world and MOD names. Everything
    // outside a quoted string must match the dump's restricted line syntax.
    const value = text.replace(/"[^"\\]*"/g, '""')
    if (!count++ && text !== (log ? 'log = log or {};' : '--[[ ---- ITEMS ---- --]]')) throw invalid()
    if (log) {
      if (text === 'log = log or {};' && depth === 0) return
      if (text === 'table.insert(log, {' && depth === 0) { prefix = true; depth++; return }
      if (/^-- (?:-+|Time: [\d/: ]+)$/.test(text) || row.test(value)) return
      if (/^worldVersion = \d+,$/.test(text)) record = true
    } else {
      if (section.test(text)) { inStrings = text.includes(' STRINGS '); return }
      // The 42.23 readable dump writes an extra brace after STRINGS.
      if (inStrings && depth === 0 && text === '}') { inStrings = false; return }
      if (text === 'items = {') prefix = true
      if (/^registryID = \d+,$/.test(text)) record = true
    }
    if (/^}[,;]?$/.test(text) || (log && text === '});')) {
      if (--depth < 0) throw invalid()
    } else if (text === '{' || field.test(value)) {
      if (text.endsWith('{') && ++depth > 12) throw invalid()
    } else if (value !== '"",') throw invalid()
  }
  const decode = (chunk?: Buffer) => {
    try { return decoder.decode(chunk, { stream: !!chunk }) } catch { throw invalid() }
  }
  return {
    write(chunk: Buffer) {
      const lines = (pending + decode(chunk)).split('\n')
      pending = lines.pop()!
      if (pending.length > 8193) throw invalid()
      for (const item of lines) line(item.replace(/\r$/, ''))
    },
    finish() {
      line(pending + decode())
      if (depth || !prefix || !record) throw invalid()
    }
  }
}
