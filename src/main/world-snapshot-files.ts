import { createHash } from 'node:crypto'
import { constants, createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import type { JobProgress } from '../shared/task-center'
import { batches, identity, stamp, verify } from './dedup-files'
import { assertSegment, checkedDirectory, inspectPath, sha } from './incremental-files'

type Item = { source: string; relative: string; bytes: number; revision: string }
type Entry = Item & { hash: string }
export type Layout = { dirs: string[]; items: Item[]; revision: string; bytes: number }
const native = /^(ZombieBuddy\.jar|zbNative\.dll)$/i
export const snapshotSettings = /^(options\.ini|version\.txt|Lua|Sandbox Presets|ModOptions|mods\.txt|joypads|keybindings\.ini|clothing|Outfits|Character.*Presets\.txt|saved_outfits\.txt|saved_builds\.txt|saved_professions\.txt)$/i
const windows = (relative: string) => relative.split(path.sep).join('\\')
const order = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1

// B42 stores both global preferences and data for several worlds under
// mod_storage. Do not recursively copy arbitrary plugin data or trust records.
export const sharedModSettings = [
  'chuckleberryfinnalertsystem/chuckleberryFinn_moddingAlerts.txt',
  'cleanhotbar/CleanHotbarConfig.txt', 'cleanui/CleanUIConfig.txt',
  'crossed/Crossed-first-restart.txt', 'crossed/CrossedMenuTrack.txt',
  'minihealthpanel/Mini_health_conf.ini', 'modtag/ModTag.migrated',
  ...['', '1', '2', '3'].map(slot => 'modernstatus/ModernStatusConfig' + slot + '.txt'),
  'theshortcut/ShortcutConfig.txt', 'twistbettercharacterinfo/TTF_BCI_AvatarSettings.txt',
  'twistmapimprovements/TTF_MapInkPanelPosition.txt'
]

// Only descend through a registered game, the selected single-player world
// and local settings. Archives are scanned in full, including unexpected files.
export async function snapshotLayout(input: { archive: string } | {
  game: string; cache: string; agents: string; mode: string; name: string; isolated?: string
}): Promise<Layout> {
  const directories = new Set<string>()
  const queue: { source: string; relative: string; linked: boolean }[] = []
  const items: Item[] = []
  function addDir(relative: string) {
    for (let dir = relative; dir && dir !== '.'; dir = path.dirname(dir)) directories.add(dir)
  }
  async function add(source: string, relative: string, linked = false, optionalFile = false) {
    const info = await inspectPath(source)
    if (!info && optionalFile) return
    if (info?.isDirectory() && !optionalFile) {
      addDir(relative)
      queue.push({ source, relative, linked })
    } else {
      if (!info?.isFile() || !relative || (!linked && info.nlink !== 1n)) throw new Error('文件缺失、链接或类型异常。' + source)
      addDir(path.dirname(relative))
      items.push({ source, relative, bytes: Number(info.size), revision: [identity(info), info.mtimeNs, info.ctimeNs, info.nlink].join('/') })
    }
  }
  if ('archive' in input) {
    await checkedDirectory(input.archive)
    await add(input.archive, '')
  } else {
    const { game, cache, agents, mode, name, isolated } = input
    assertSegment(mode)
    assertSegment(name)
    const world = path.join(cache, 'Saves', mode, name)
    await checkedDirectory(world)
    await checkedDirectory(game)
    await add(game, 'game', true)
    await add(world, path.join('cache', 'Saves', mode, name))
    addDir(path.join('cache', 'mods'))
    for (const file of await fs.readdir(cache)) {
      const mods = file.toLowerCase() === 'mods'
      if (!mods && !snapshotSettings.test(file)) continue
      assertSegment(file)
      if (mods) await checkedDirectory(path.join(cache, file))
      await add(path.join(cache, file), path.join('cache', mods ? 'mods' : file), mods)
    }
    const storage = path.join(cache, 'mod_storage')
    if (await checkedDirectory(storage, true)) {
      const journal = path.join('skillrecoveryjournal', 'SkillRecoveryJournal', mode, name, 'SinglePlayer.json')
      for (const file of [...sharedModSettings, journal]) {
        const source = path.join(storage, file)
        if (await checkedDirectory(path.dirname(source), true)) {
          await add(source, path.join('cache', 'mod_storage', file), false, true)
        }
      }
    }
    if (await checkedDirectory(agents, true)) await add(agents, path.join('components', 'agents'))
    if (isolated && await checkedDirectory(isolated, true)) {
      for (const kind of ['native', 'agents']) {
        const dir = path.join(isolated, kind)
        if (!await checkedDirectory(dir, true)) continue
        for (const file of await fs.readdir(dir)) {
          if (kind === 'native' ? !native.test(file) : !/\.jar$/i.test(file)) continue
          assertSegment(file)
          await add(path.join(dir, file), path.join('components', kind, file), false, true)
        }
      }
    }
  }
  for (const dir of queue) {
    const names = await fs.readdir(dir.source)
    await batches(names, async name => {
      assertSegment(name)
      const relative = path.join(dir.relative, name)
      // Keep injected binaries available for inspection but never auto-enable
      // them under a different version identity.
      const dest = !('archive' in input) && dir.relative === 'game' && native.test(name)
        ? path.join('components', 'native', name) : relative
      await add(path.join(dir.source, name), dest, dir.linked)
    })
  }
  // A restored version may also have a newly installed loader. Always use
  // the currently installed pair together, never mix files from two releases.
  if ('isolated' in input && input.isolated) {
    const saved = (item: Item) => path.dirname(path.dirname(item.source)) === input.isolated
    const active = items.filter(item => !saved(item) && item.relative.startsWith('components' + path.sep))
    const replaced = new Set(active.map(i => i.relative.toLowerCase()))
    const nativeActive = active.some(i => i.relative.startsWith(path.join('components', 'native') + path.sep))
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      if (saved(item) && (replaced.has(item.relative.toLowerCase()) ||
          (nativeActive && item.relative.startsWith(path.join('components', 'native') + path.sep)))) items.splice(i, 1)
    }
  }
  const dirs = [...directories].sort()
  items.sort((a, b) => order(a.relative, b.relative))
  const paths = [...dirs, ...items.map(i => i.relative)]
  if (new Set(paths.map(p => p.toLowerCase())).size !== paths.length) throw new Error('快照内存在路径冲突。')
  return { dirs, items, revision: stamp([dirs, items]), bytes: items.reduce((total, i) => total + i.bytes, 0) }
}

export const treeDigest = (dirs: string[], entries: Entry[]) =>
  stamp([dirs, entries.map(i => [i.relative, i.bytes, i.hash])])

export async function copySnapshot(layout: Layout, payload: string, progress?: (update: JobProgress) => void) {
  await checkedDirectory(payload)
  const start = Date.now()
  let last = 0
  let completedBytes = 0
  let count = 0
  function report() {
    const now = Date.now()
    const final = count === layout.items.length
    if (!progress || (!final && now - last < 350)) return
    const rate = final || now === start ? null : Math.round(completedBytes * 1000 / (now - start))
    last = now
    progress({
      phase: final ? '正在复核来源和清单' : '复制并校验 ' + count + ' / ' + layout.items.length + ' 个文件',
      completedBytes, totalBytes: layout.bytes, canControl: false, bytesPerSecond: rate,
      etaSeconds: rate ? Math.ceil((layout.bytes - completedBytes) / rate) : null
    })
  }
  report()
  for (const dir of layout.dirs) await fs.mkdir(path.join(payload, dir))
  return batches(layout.items, async item => {
    const { source, relative, bytes } = item
    const target = path.join(payload, relative)
    if (!(await inspectPath(source))?.isFile()) throw new Error('源文件已变化。' + source)
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(source)) digest.update(chunk)
    const hash = digest.digest('hex').toUpperCase()
    await fs.copyFile(source, target, constants.COPYFILE_EXCL)
    const copied = await verify(target, { bytes, hash })
    if (copied.links !== 1) throw new Error('快照副本存在硬链接。' + relative)
    count++
    completedBytes += bytes
    report()
    return { ...item, hash }
  })
}

export function manifest(entries: Pick<Entry, 'relative' | 'bytes' | 'hash'>[], kind: 'game' | 'mods') {
  const prefix = (kind === 'game' ? 'game' : path.join('cache', 'mods')) + path.sep
  const lines = ['"RelativePath","Length","SHA256"']
  for (const { relative, bytes, hash } of entries) {
    if (relative.startsWith(prefix)) lines.push('"' + windows(relative.slice(prefix.length)) + '","' + bytes + '","' + hash + '"')
  }
  return Buffer.from(lines.join('\r\n') + '\r\n')
}

export async function completeArchive(dirs: string[], entries: Entry[], root: string, baselines: (Buffer | null)[]) {
  const folder = path.join(root, 'manifests')
  await fs.mkdir(folder)
  const hashes: string[] = []
  for (const [index, kind] of (['game', 'mods'] as const).entries()) {
    // Never rebaseline a changed or missing asset as healthy. Preserve the
    // frozen integrity guard separately from the digest of the bytes on disk.
    const content = baselines[index] ?? manifest(entries, kind)
    const file = kind + '.sha256.csv'
    const source = path.join(folder, file)
    await fs.writeFile(source, content, { flag: 'wx' })
    const hash = sha(content)
    hashes.push(hash)
    entries.push({ source, relative: path.join('manifests', file), hash, bytes: content.byteLength, revision: '' })
  }
  entries.sort((a, b) => order(a.relative, b.relative))
  return { mods: hashes[1], digest: treeDigest([...dirs, 'manifests'].sort(), entries) }
}
