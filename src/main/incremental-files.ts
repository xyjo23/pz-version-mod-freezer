import { createHash } from 'node:crypto'
import { constants, createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'

export const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex').toUpperCase()

export const assertSegment = (name: string): void => {
  if (typeof name !== 'string' || !name || /[\x00-\x1f<>:"/\\|?*]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) {
    throw new Error(`无效的 MOD 文件名：${name}`)
  }
}

export const inspectPath = async (file: string) => {
  try {
    const stat = await fs.lstat(file, { bigint: true })
    if (stat.isSymbolicLink()) throw new Error(`拒绝链接或目录联接：${file}`)
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

// Check every existing ancestor, including the parent of a yet-to-be-created path.
export const checkedDirectory = async (root: string, optional = false): Promise<boolean> => {
  if (!path.isAbsolute(root)) throw new Error('增量迁移只接受绝对路径。')
  const absolute = path.resolve(root)
  let current = path.parse(absolute).root
  for (const part of absolute.slice(current.length).split(path.sep)) {
    assertSegment(part)
    current = path.join(current, part)
    const stat = await inspectPath(current)
    if (!stat && optional) return false
    if (!stat?.isDirectory()) throw new Error(`目录不存在或不可用：${current}`)
  }
  return true
}

// A staged download may have replaced only part of the catalog if the
// launcher was killed. Do not launch or start a new MOD transaction over it.
export async function assertPackagesSettled(root: string, allowModRepair = false) {
  const mods = path.join(root, 'reports', 'mod-repair')
  if (!allowModRepair && await checkedDirectory(mods, true) && await inspectPath(path.join(mods, 'pending.json'))) {
    throw new Error('检测到未完成的 MOD 修复，请在维护工具的 MOD 修复中恢复。' + mods)
  }
  const thin = path.join(root, 'metadata', 'thin-maintenance-pending.json')
  if (await checkedDirectory(path.dirname(thin), true) && await inspectPath(thin)) {
    throw new Error('存在未完成的薄版维护，请到维护工具的「中断恢复与空间」核对维护备份。' + thin)
  }
  const repair = path.join(root, 'reports', 'game-repair')
  if (await checkedDirectory(repair, true) && await inspectPath(path.join(repair, 'pending.json'))) {
    throw new Error('检测到未完成的游戏文件补缺，请在维护工具中复核。' + repair)
  }
  const zombie = path.join(root, 'reports', 'zombiebuddy')
  if (await checkedDirectory(zombie, true) && await inspectPath(path.join(zombie, 'pending.json'))) {
    throw new Error('检测到未完成的 ZombieBuddy 事务，请到维护工具的「中断恢复与空间」核对原文件备份与操作记录。' + zombie)
  }
  const directory = path.join(root, 'reports', 'mod-packages')
  const marker = path.join(directory, 'pending.json')
  if (await checkedDirectory(directory, true) && await inspectPath(marker)) {
    throw new Error('检测到未完成的 MOD 事务，请到维护工具的「中断恢复与空间」核对备份与操作记录。' + marker)
  }
}

export const readRegularFile = async (file: string): Promise<Buffer> => {
  await checkedDirectory(path.dirname(file))
  const stat = await inspectPath(file)
  if (!stat?.isFile() || stat.nlink !== 1n) throw new Error(`清单或事务文件缺失，或存在链接：${file}`)
  return fs.readFile(file)
}

type Entry = { relative: string; hash: string; bytes: number }
export type Tree = { directories: string[]; entries: Entry[]; bytes: number; digest: string; identity: string }

// Validate the layout before calling the shared resolver (which also supports
// historical, linked thin versions). Incremental copies never traverse links.
const walk = async (root: string) => {
  const directories = ['']
  const files: string[] = []
  for (const dir of directories) {
    const children = await fs.readdir(path.join(root, dir), { withFileTypes: true })
    const names = new Set<string>()
    for (const child of children) {
      assertSegment(child.name)
      const key = child.name.toLowerCase()
      if (names.has(key)) throw new Error(`源文件大小写冲突：${child.name}`)
      names.add(key)
      const relative = path.join(dir, child.name)
      if (child.isDirectory()) directories.push(relative)
      else if (child.isFile()) files.push(relative)
      else throw new Error(`拒绝链接或特殊文件：${relative}`)
    }
  }
  return { directories: directories.sort(), files: files.sort() }
}

export const verifyLayout = async (root: string): Promise<void> => {
  await checkedDirectory(root)
  await walk(root)
}

const fingerprintFile = async (root: string, relative: string, isolated: boolean): Promise<Entry> => {
  const file = path.join(root, relative)
  const before = await inspectPath(file)
  if (!before?.isFile()) throw new Error(`文件已变化：${relative}`)
  if (isolated && before.nlink > 1n) throw new Error(`新增文件已与其他目录硬链接，请核对薄版本依赖：${relative}`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  const after = await inspectPath(file)
  if (!after || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw new Error(`生成摘要时文件已变化：${relative}`)
  }
  return { relative, hash: hash.digest('hex').toUpperCase(), bytes: Number(before.size) }
}

export const fingerprintTree = async (root: string, isolated = false): Promise<Tree> => {
  await checkedDirectory(root)
  const stat = await fs.lstat(root, { bigint: true })
  const { directories, files } = await walk(root)
  const entries: Entry[] = []
  for (let i = 0; i < files.length; i += 8) {
    entries.push(...await Promise.all(files.slice(i, i + 8).map((relative) => fingerprintFile(root, relative, isolated))))
  }
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
  const identity = [stat.dev, stat.ino, stat.birthtimeNs].join(':')
  return { directories, entries, bytes, digest: sha(JSON.stringify([directories, entries])), identity }
}

export const stageTree = async (source: string, target: string, tree: Tree): Promise<Tree> => {
  await checkedDirectory(source)
  await checkedDirectory(path.dirname(target))
  for (const relative of tree.directories) await fs.mkdir(path.join(target, relative))
  for (let i = 0; i < tree.entries.length; i += 8) {
    await Promise.all(tree.entries.slice(i, i + 8).map(async ({ relative }) => {
      const src = path.join(source, relative)
      if (!(await inspectPath(src))?.isFile()) throw new Error(`源文件已变化：${relative}`)
      await fs.copyFile(src, path.join(target, relative), constants.COPYFILE_EXCL)
    }))
  }
  const staged = await fingerprintTree(target)
  if (staged.digest !== tree.digest) throw new Error('暂存副本与预览不一致，请重新扫描。')
  return staged
}

export const baselineRoots = (content: Buffer): Set<string> => {
  const lines = content.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.shift() !== '"RelativePath","Length","SHA256"') throw new Error('无法识别 MOD 基线清单，请先检查完整性。')
  const roots = new Set<string>()
  const seen = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) continue
    const match = /^"([^"]+)","\d+","[a-f0-9]{64}"$/i.exec(line)
    if (!match) throw new Error('MOD 基线清单格式异常。')
    const parts = match[1].toLowerCase().split(/[\\/]/)
    parts.forEach(assertSegment)
    const key = parts.join('/')
    if (seen.has(key)) throw new Error('MOD 基线清单存在重复路径。')
    seen.add(key)
    roots.add(parts[0])
  }
  return roots
}

// Preserve the original bytes and do not accept unrelated file drift as a new baseline.
export const extendBaseline = (original: Buffer, additions: { name: string; tree: Tree }[]): Buffer => {
  const rows = additions.flatMap(({ name, tree }) => tree.entries.map(({ relative, bytes, hash }) =>
    `"${path.join(name, relative)}","${bytes}","${hash}"`
  ))
  const separator = original.at(-1) === 10 ? '' : '\r\n'
  return Buffer.concat([original, Buffer.from(`${separator}${rows.join('\r\n')}\r\n`)])
}
