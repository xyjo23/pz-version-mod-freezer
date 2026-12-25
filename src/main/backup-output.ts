import { promises as fs } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { fileInfo, identity, type FileInfo } from './dedup-files'

const changed = () => new Error('备份文件或目标位置发生变化，请重新检查。')

// Only remove files we created. If another program replaced a path, leave it alone.
export async function removeOwned(file: string, owner: string) {
  const info = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info?.isFile() && identity(info) === owner) await fs.unlink(file)
}

// A removable volume may lack hard links. Pin ownership from the exclusive
// handle before writing. An lstat after a path-based copy can identify a
// completely different file and must never authorize its deletion.
export async function copyExclusive(temp: string, expected: FileInfo, file: string, verifyCopy: () => Promise<FileInfo>) {
  const input = await fs.open(temp, 'r')
  try {
    const source = await input.stat({ bigint: true })
    if (identity(source) !== expected.id || source.nlink !== 1n || Number(source.size) !== expected.bytes) throw changed()
    const output = await fs.open(file, 'wx', 0o600)
    let owner: string | undefined
    try {
      try {
        owner = identity(await output.stat({ bigint: true }))
        await pipeline(input.createReadStream(), output.createWriteStream({ autoClose: true, flush: true }))
      } finally { await output.close() }
      if ((await fileInfo(file)).id !== owner || (await verifyCopy()).id !== owner) throw changed()
    } catch (error) {
      if (owner) await removeOwned(file, owner)
      throw error
    }
  } finally { await input.close() }
}
