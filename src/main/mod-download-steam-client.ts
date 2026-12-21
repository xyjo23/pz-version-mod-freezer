import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { WorkshopClient } from '../shared/mod-download'

const run = promisify(execFile)
const registry = 'HKCU\\Software\\Valve\\Steam\\ActiveProcess'

// One local signal only. A running process and a non-zero ActiveUser cannot
// prove online authorization or subscription to any specific Workshop item.
// Do not inspect loginusers.vdf, account files, credentials or browser cookies.
type Context = { client: WorkshopClient; matchesSubscriber?: (value: string) => boolean }
export function clientContext(pids: number[], raw: string): Context {
  if (!pids.length) return { client: 'not-running' }
  const dword = (key: string) => {
    const records = [...raw.matchAll(new RegExp('^\\s*' + key + '\\s+REG_DWORD\\s+(0x[0-9a-f]{1,8}|[0-9]{1,10})\\s*$', 'gim'))]
    return records.length === 1 ? Number(records[0][1]) : NaN
  }
  const pid = dword('pid')
  const user = dword('ActiveUser')
  if (!pids.includes(pid) || !pid || !Number.isSafeInteger(user) || user > 0xffffffff) return { client: 'unknown' }
  if (!user) return { client: 'unassigned' }
  return { client: 'assigned', matchesSubscriber: value => value === String(user) }
}

export function clientSignal(pids: number[], raw: string): WorkshopClient {
  return clientContext(pids, raw).client
}

export async function workshopClientContext(): Promise<Context> {
  const system = process.env.SystemRoot
  if (process.platform !== 'win32' || !system || !path.isAbsolute(system)) return { client: 'unknown' }
  const query = async (exe: string, args: string[]) =>
    (await run(path.join(system, 'System32', exe), args, { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 })).stdout
  try {
    const list = await query('tasklist.exe', ['/FI', 'IMAGENAME eq steam.exe', '/FO', 'CSV', '/NH'])
    const pids = [...list.matchAll(/^"steam\.exe","(\d+)",/gim)].map(m => Number(m[1]))
    if (!pids.length) return { client: /steam\.exe/i.test(list) ? 'unknown' : 'not-running' }
    const fields = await Promise.all(['pid', 'ActiveUser'].map(name => query('reg.exe', ['query', registry, '/v', name])))
    return clientContext(pids, fields.join('\n'))
  } catch { return { client: 'unknown' } }
}

export async function workshopClient(): Promise<WorkshopClient> {
  return (await workshopClientContext()).client
}
