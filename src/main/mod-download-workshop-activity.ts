import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { WorkshopActivity } from '../shared/mod-download'
import { checkedDirectory, inspectPath } from './incremental-files'
import { validWorkshopId } from './mod-download-workshop'

const maxBytes = 2 * 1024 * 1024
const event = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] \[AppID 108600\] (Subscribed to item|Unsubscribed from item|Detected workshop change : (?:added subscribed|removing unsubscribed) item) ([1-9]\d{0,19})(?: @ [^\r\n]{1,80})?$/

// The Steam log is shared across accounts. A log entry documents an event on
// this computer, never the remote subscription state or the identity of a user.
export async function workshopActivities(root: string | null) {
  const events = new Map<string, WorkshopActivity>()
  if (!root || !path.isAbsolute(root) || /^[/\\]{2}/.test(root)) return events
  try {
    const folder = path.join(root, 'logs')
    await checkedDirectory(folder)
    const file = path.join(folder, 'workshop_log.txt')
    const stat = await inspectPath(file)
    if (!stat?.isFile() || stat.nlink !== 1n) return events
    const handle = await fs.open(file, 'r')
    let raw: Buffer
    try {
      const opened = await handle.stat({ bigint: true })
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return events
      raw = Buffer.alloc(Math.min(Number(opened.size), maxBytes))
      const { bytesRead } = await handle.read(raw, 0, raw.length, Number(opened.size) - raw.length)
      if (bytesRead !== raw.length) return events
    } finally { await handle.close() }
    const lines = raw.toString('utf8').split(/\r?\n/)
    if (stat.size > BigInt(maxBytes)) lines.shift()
    lines.pop() // Ignore an incomplete last line while Steam is writing.
    for (const line of lines) {
      const match = event.exec(line)
      if (!match || !validWorkshopId(match[3])) continue
      const [, at, action, id] = match
      const iso = at.replace(' ', 'T') + '.000Z'
      if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString() !== iso) continue
      const removed = action.startsWith('Unsubscribed') || action.includes('removing unsubscribed')
      events.set(id, { kind: removed ? 'unsubscribe' : 'subscribe', at })
    }
  } catch { /* Steam may be stopped, rotating the log or denying access. */ }
  return events
}
