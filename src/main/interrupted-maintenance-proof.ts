import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { InterruptedItem } from '../shared/interrupted-maintenance'
import { directory, identity, stamp } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'

export const operationId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// A transaction copied into a library cannot authorize writes by itself.
// Keep the trusted digest in the launcher's private profile, not the archive.
export async function maintenanceProof(base: string, kind: InterruptedItem['kind'], root: string,
  id: string, record: string | Buffer, create: boolean) {
  if (!operationId.test(id)) throw new Error('无法识别操作编号。')
  await directory(root)
  const dir = path.join(base, 'maintenance-proofs')
  const file = path.join(dir, id + '.proof')
  const expected = stamp([kind, root, identity((await inspectPath(root))!), id, sha(record)])
  if (create) {
    await directory(dir, true)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    await directory(dir)
    await fs.writeFile(file, expected, { flag: 'wx', mode: 0o600, flush: true })
  }
  const matches = async () => await directory(dir, true) && !!await inspectPath(file)
    && (await readRegularFile(file)).toString() === expected
  if (!await matches()) throw new Error('本机凭据缺失或与目录、记录不符。请保留原件和备份，核对操作记录。')
  // Once all markers have gone, failure to retire this digest must not
  // turn a successful commit into an attempted rollback.
  return async () => {
    try { if (await matches()) await fs.unlink(file) }
    catch { /* No in-library marker remains; the digest is inert. */ }
  }
}
