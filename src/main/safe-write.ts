import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

type AtomicWriteOptions = {
  backupPath?: string
}

const writeQueues = new Map<string, Promise<void>>()

export const normalizeRoot = (value: string): string => path.resolve(value).replace(/[\\/]+$/, '')

export const isPathWithin = (parent: string, candidate: string): boolean => {
  const relative = path.relative(normalizeRoot(parent), normalizeRoot(candidate))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

const existingRealPath = async (value: string): Promise<string> => {
  try {
    return normalizeRoot(await fs.realpath(value))
  } catch {
    return normalizeRoot(value)
  }
}

export const assertPathWithin = async (parent: string, candidate: string, description: string): Promise<void> => {
  if (!await isRealPathWithin(parent, candidate)) {
    const [resolvedParent, resolvedCandidate] = await Promise.all([
      existingRealPath(parent),
      existingRealPath(candidate)
    ])
    throw new Error(`${description}：${resolvedCandidate} 不属于 ${resolvedParent}`)
  }
}

export const isRealPathWithin = async (parent: string, candidate: string): Promise<boolean> => {
  const [resolvedParent, resolvedCandidate] = await Promise.all([
    existingRealPath(parent),
    existingRealPath(candidate)
  ])
  return isPathWithin(resolvedParent, resolvedCandidate)
}

const sameContents = async (filePath: string, contents: string | Buffer): Promise<boolean> => {
  try {
    const current = await fs.readFile(filePath)
    const next = Buffer.isBuffer(contents) ? contents : Buffer.from(contents, 'utf8')
    return current.equals(next)
  } catch {
    return false
  }
}

export const withWriteQueue = async <T>(filePath: string, operation: () => Promise<T>): Promise<T> => {
  const key = normalizeRoot(filePath).toLowerCase()
  const previous = writeQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.catch(() => undefined).then(() => current)
  writeQueues.set(key, tail)
  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    release()
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  }
}

const syncFile = async (filePath: string): Promise<void> => {
  const handle = await fs.open(filePath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

const replaceFile = async (temporaryPath: string, filePath: string): Promise<void> => {
  try {
    await fs.rename(temporaryPath, filePath)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!['EEXIST', 'EPERM', 'EACCES'].includes(code ?? '')) throw error
  }

  const rollbackPath = `${filePath}.pzvault-rollback`
  try {
    await fs.rm(rollbackPath, { force: true })
    await fs.rename(filePath, rollbackPath)
    try {
      await fs.rename(temporaryPath, filePath)
      await fs.rm(rollbackPath, { force: true })
    } catch (error) {
      if (!await hasFile(filePath)) await fs.rename(rollbackPath, filePath)
      throw error
    }
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

const optionalStat = async (filePath: string) => {
  try {
    return await fs.lstat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
const hasFile = async (filePath: string) => Boolean(await optionalStat(filePath))

const recoverInterruptedReplace = async (filePath: string): Promise<void> => {
  const rollbackPath = `${filePath}.pzvault-rollback`
  if (!await hasFile(rollbackPath)) return
  if (await hasFile(filePath)) await fs.rm(rollbackPath)
  else await fs.rename(rollbackPath, filePath)
}

const writeFileLocked = async (
  filePath: string,
  contents: string | Buffer,
  options: AtomicWriteOptions = {}
): Promise<boolean> => {
  if (await sameContents(filePath, contents)) return false

  const directory = path.dirname(filePath)
  await fs.mkdir(directory, { recursive: true })
  const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(temporaryPath, contents)
    await syncFile(temporaryPath)
    if (options.backupPath) {
      try {
        await fs.copyFile(filePath, options.backupPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    await replaceFile(temporaryPath, filePath)
    return true
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export const atomicWriteFileIfChanged = async (
  filePath: string,
  contents: string | Buffer,
  options: AtomicWriteOptions = {}
): Promise<boolean> => withWriteQueue(filePath, async () => {
  await recoverInterruptedReplace(filePath)
  return writeFileLocked(filePath, contents, options)
})

const readOptional = async (filePath: string): Promise<string | null> => {
  const stat = await optionalStat(filePath)
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`配置文件不是独立普通文件：${filePath}`)
  // A disappearing or unreadable file after lstat is not an empty registry.
  return fs.readFile(filePath, 'utf8')
}

// Hold the writer's queue through the entire read/merge/write. The callback
// must validate the current document and must not enqueue this file again.
export const transactJson = async <T>(
  filePath: string,
  operation: (raw: string | null) => Promise<{ result: T; next?: unknown }>,
  readOnly = false
): Promise<T> => withWriteQueue(filePath, async () => {
  const primary = await readOptional(filePath)
  const rollbackPath = `${filePath}.pzvault-rollback`
  const rollback = primary === null ? await readOptional(rollbackPath) : null
  const { result, next } = await operation(primary ?? rollback)
  if (readOnly || (next === undefined && rollback === null)) return result
  // Maintenance operations may edit these files outside the launcher queue.
  if (await readOptional(filePath) !== primary || (primary === null && await readOptional(rollbackPath) !== rollback)) {
    throw new Error(`${path.basename(filePath)} 在读取后发生变化，请刷新再试。`)
  }
  await recoverInterruptedReplace(filePath)
  if (next !== undefined) await writeFileLocked(filePath, JSON.stringify(next, null, 2))
  return result
})

export const atomicWriteJsonIfChanged = async (
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions & { trailingNewline?: boolean } = {}
): Promise<boolean> => {
  const contents = `${JSON.stringify(value, null, 2)}${options.trailingNewline ? '\n' : ''}`
  return atomicWriteFileIfChanged(filePath, contents, options)
}
