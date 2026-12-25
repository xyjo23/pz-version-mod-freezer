import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { CompatibilityIssue } from '../shared/types'
import { BoneMessages } from './animation-diagnostics'
import { mapCellSources, type MapLogScope } from './map-log-sources'
import { gameVersionKey } from './mod-resolver'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_EXAMPLES = 8

const newLoad = (number: number) => ({
  number,
  finished: false,
  save: '',
  ambiguousSave: false,
  order: 'unknown' as 'matched' | 'different' | 'unknown',
  directCells: new Set<string>(),
  buildingLines: 0,
  pairs: new Set<string>(),
  cells: new Set<string>(),
  buildings: [] as string[],
  mapRooms: new Set<string>(),
  basementRooms: new Set<string>(),
  mapExamples: [] as string[],
  basementExamples: [] as string[],
  invalidRooms: 0,
  invalidBuildings: 0,
  invalidRoomExamples: [] as string[],
  invalidBuildingExamples: [] as string[]
})
type Load = ReturnType<typeof newLoad>

// Keep some examples from the second source even if the first one is noisy.
const samples = (a: string[], b: string[]): string[] => [
  ...a.slice(0, MAX_EXAMPLES - Math.min(b.length, MAX_EXAMPLES / 2)), ...b
].slice(0, MAX_EXAMPLES)

// B42 logs use a signed Java long. Converting the full value to Number loses adjacent IDs.
const signedLong = (text: string): bigint | null => {
  const id = BigInt(text)
  return id === BigInt.asIntN(64, id) ? id : null
}

const building = (text: string) => {
  const id = signedLong(text)
  if (id === null) return null
  const cell = String(BigInt.asIntN(16, id >> 32n)) + '_' + String(BigInt.asIntN(16, id >> 48n))
  return { id, cell, index: BigInt.asUintN(32, id) }
}

const readError = (load: Load, method: string, message: string, line: string): void => {
  if (method === 'BuildingRoomsEditor.checkBuildingAndRoomIDs') {
    const pair = message.match(/^buildingDef\.ID=(-?\d{1,19})\s+expected=(-?\d{1,19})$/)
    if (!pair) return
    const from = building(pair[1])
    const to = building(pair[2])
    if (!from || !to || from.id === to.id) return
    load.buildingLines++
    const key = `${from.id} → ${to.id}`
    if (load.pairs.has(key)) return
    load.pairs.add(key)
    load.cells.add(from.cell)
    load.cells.add(to.cell)
    if (load.buildings.length < MAX_EXAMPLES) {
      const cells = from.cell === to.cell ? from.cell : `${from.cell} → ${to.cell}`
      load.buildings.push(`${line} · 地块 ${cells} · 序号 ${from.index} → ${to.index} · ID ${key}`)
    }
  } else if (method === 'IsoMetaGrid.load') {
    const ref = message.match(/^invalid (room|building) metaID #(-?\d{1,19}) in cell (-?\d{1,6}),\s*(-?\d{1,6}) while reading map_meta\.bin$/)
    if (!ref || signedLong(ref[2]) === null) return
    load.directCells.add(ref[3] + '_' + ref[4])
    const room = ref[1] === 'room'
    if (room) load.invalidRooms++
    else load.invalidBuildings++
    const examples = room ? load.invalidRoomExamples : load.invalidBuildingExamples
    if (examples.length < MAX_EXAMPLES) examples.push(`${line} · 地块 ${ref[3]}_${ref[4]} · ${room ? '房间' : '建筑'} ID ${ref[2]}`)
  } else {
    const basement = method === 'Basements.mergeRoomsOntoMetaCell'
    if (!basement && method !== 'IsoMetaGrid$MetaGridLoaderThread.loadCell') return
    const room = basement
      ? message.match(/^duplicate RoomDef\.metaID for room at (-?\d{1,10}),\s*(-?\d{1,10}),\s*(-?\d{1,3})$/)
      : message.match(/^duplicate RoomDef\.metaID for room at x=(-?\d{1,10}),\s*y=(-?\d{1,10}),\s*level=(-?\d{1,3}),\s*filename=(-?\d{1,6}_-?\d{1,6})\.lotheader$/)
    if (!room) return
    // The basement message only names world coordinates, not a source file.
    if (!basement) load.directCells.add(room[4])
    const locations = basement ? load.basementRooms : load.mapRooms
    const xyz = room.slice(1, 4).join(', ')
    if (locations.has(xyz)) return
    locations.add(xyz)
    const examples = basement ? load.basementExamples : load.mapExamples
    if (examples.length < MAX_EXAMPLES) examples.push(`${line} · ${basement ? '地下室合并' : `地图 ${room[4]}.lotheader`} · (${xyz})`)
  }
}

const pathKey = (value: string) => value.replaceAll('\\', '/').toLowerCase()

const parseLog = (text: string, truncated: boolean, expected: readonly string[], inspectAnimations: boolean) => {
  let bones = inspectAnimations ? new BoneMessages() : undefined
  let version = ''
  let revision = ''
  let previous: Load | null = null
  let load = newLoad(0)
  let count = 0
  let matches = true
  let pending: Load['order'] = 'unknown'
  let lineNumber = 0
  let start = 0
  for (const end of text.matchAll(/\r\n?|\n|$/g)) {
    const raw = text.slice(start, end.index)
    start = end.index + end[0].length
    lineNumber++
    if (truncated && lineNumber === 1) continue
    if (raw.length > 2048) {
      if (/^\s*LOG\s*:\s*Mod\s+f:\d+>\s*loading /.test(raw)) {
        matches = false
        if (!load.finished) load.order = 'unknown'
      }
      if (/^\s*LOG\s*:\s*General\s+f:\d+>\s*Loading WorldDictionary:/i.test(raw)) load.ambiguousSave = true
      continue
    }
    const line = raw.trim()
    const mod = /^LOG\s*:\s*Mod\s+f:\d+>\s*loading (.+)$/.exec(line)
    if (mod) {
      if (load.number && !load.finished) load.order = 'unknown'
      if (expected[count] !== mod[1].trim()) matches = false
      count++
      continue
    }
    const info = line.match(/^LOG\s*:\s*General\s[^>]*>\s*(.*)$/)?.[1]
    if (info) {
      if (info.startsWith('version=')) {
        if (bones) bones = new BoneMessages()
        version = info.match(/^version=(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)(?:\s|$)/)?.[1] ?? ''
        revision = info.match(/^version=\S+\s+([a-f0-9]{7,40})(?:\s|$)/i)?.[1].toLowerCase() ?? ''
        previous = null
        load = newLoad(0)
        count = 0
        matches = true
        pending = 'unknown'
      } else if (info === 'STATE: exit zombie.gameStates.MainScreenState') {
        // B42 prints the ordered MOD list before leaving the main screen.
        // Consume it once, even when the next load uses the same world.
        pending = !count ? 'unknown' : matches && count === expected.length ? 'matched' : 'different'
        count = 0
        matches = true
      } else if (info === 'IsoMetaGrid.Create: begin loading') {
        // B42 can load animations before leaving the menu. Keep those lines
        // for the first load only. Never carry them into a subsequent load.
        if (bones && load.number) bones = new BoneMessages()
        previous = load.number && load.finished ? load : null
        load = newLoad(load.number + 1)
        load.order = count || !matches ? 'unknown' : pending
        pending = 'unknown'
        count = 0
        matches = true
      } else if (!load.finished && /^Loading WorldDictionary:/i.test(info)) {
        const file = /^Loading WorldDictionary:\s*(.+[\\/]WorldDictionary\.bin)$/i.exec(info)?.[1]
        const key = file ? pathKey(file) : ''
        if (!key || (load.save && key !== load.save)) load.ambiguousSave = true
        load.save = key
      } else if (info === 'STATE: exit zombie.gameStates.GameLoadingState' || /^game loading took \d+ seconds$/.test(info)) {
        load.finished = true
      }
    } else if (!load.finished) {
      const error = line.match(/^ERROR\s*:\s*General\s[^>]*\bat ([\w.$]+)\s*>\s*(.*)$/)
      if (error) readError(load, error[1], error[2], truncated ? '日志片段' : `第 ${lineNumber} 行`)
      if (bones && error?.[1] === 'ImportedSkeleton.collectBoneFrames') bones.record(error[2])
    }
  }
  const previousLoad = previous?.save && !previous.ambiguousSave && !load.ambiguousSave && previous.save === load.save ? previous : null
  return { load, previousLoad, version, revision, bones }
}

const readConsole = async (file: string) => {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || !stat.size) return null
  const handle = await fs.open(file, 'r')
  try {
    const size = Math.min(MAX_BYTES, stat.size)
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, stat.size - size)
    const after = await handle.stat()
    if (bytesRead !== size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return null
    return { text: buffer.toString('utf8'), truncated: size < stat.size }
  } finally {
    await handle.close()
  }
}

export const analyzeMapDiagnostics = async (cachePath: string, gameVersion: string, scope?: MapLogScope): Promise<CompatibilityIssue[]> => {
  const file = path.join(cachePath, 'console.txt')
  // This optional runtime evidence must not prevent static analysis of a busy or absent log.
  const log = await readConsole(file).catch(() => null)
  if (!log) return []
  const context = scope?.context
  const { load, previousLoad, version, revision, bones } = parseLog(log.text, log.truncated, context?.modIds ?? [], !!scope?.animations)
  const notes: string[] = []
  if (log.truncated) notes.push('仅查看日志末尾 8 MiB')
  if (!version) notes.push('缺少日志版本')
  else if (gameVersionKey(gameVersion) < 0) notes.push('目标版本未知')
  else if (gameVersionKey(version) !== gameVersionKey(gameVersion) || (scope && version !== gameVersion)) notes.push(`与目标版本 ${gameVersion} 不同`)
  if (!load.number) notes.push('未找到载入起点')
  if (!load.finished) notes.push('未见载入结束标记')
  if (!load.save || load.ambiguousSave) notes.push('未确认存档归属')
  if (scope) {
    if (scope.identity.source !== 'binary' || !/^42\.\d+\.\d+$/.test(gameVersion)) notes.push('缺少可核对的 B42 二进制版本')
    else if (scope.identity.revision && revision !== scope.identity.revision.toLowerCase()) notes.push('未匹配游戏修订号')
    if (context?.kind !== 'save') notes.push('当前未选择存档')
    else if (load.save && !load.ambiguousSave) {
      const manifest = pathKey(context.path)
      const expected = manifest.replace(/\/mods\.txt$/, '/worlddictionary.bin')
      if (!path.isAbsolute(context.path) || expected === manifest || expected !== load.save) notes.push('与当前存档路径不同')
      else if (load.order === 'unknown') notes.push('存档路径匹配，缺少完整 MOD 顺序')
      else if (load.order === 'different') notes.push('存档路径匹配，MOD 清单或顺序不同')
    }
  }
  const match = scope && !notes.length && context ? `当前存档路径和 ${context.modIds.length} 项 MOD 顺序匹配` : ''
  const source = [version && '游戏 ' + version, load.number && `第 ${load.number} 次载入`, match, ...notes].filter(Boolean).join('，')
  const issues: CompatibilityIssue[] = []
  const add = (key: string, title: string, summary: string, impact: string, action: string, evidence: string[]): void => {
    issues.push({
      id: 'map-log-' + key, rule: 'MAP-LOG-' + key.toUpperCase(), category: 'save',
      severity: notes.length ? 'unknown' : 'warning', confidence: notes.length ? 'unverified' : 'confirmed',
      // console.txt belongs to a whole runtime. Its last load need not be the selected analysis context.
      appliesToScope: false, modIds: [], title, summary: `${source}。${summary}`,
      impact, action, evidence: ['console.txt', ...evidence]
    })
  }
  if (load.buildingLines) {
    add('building-ids', '地图日志中的建筑序号差异',
      `${load.buildingLines} 行记录对应 ${load.pairs.size} 组不同的 ID，按 B42 编号推算涉及 ${load.cells.size} 个地块。`,
      '叠加地图可能改变格内的建筑顺序。重复行数不能用来估算损坏的建筑数。',
      '先核对地块涉及的地图和加载顺序，再用存档副本检查对应建筑。请保留原始 ID。',
      [`推算地块 ${[...load.cells].slice(0, 20).join('、')}${load.cells.size > 20 ? ' 等' : ''}`, ...load.buildings])
  }
  if (load.mapRooms.size || load.basementRooms.size) {
    add('duplicate-rooms', '地图日志中的重复房间 ID',
      `地图文件载入时有 ${load.mapRooms.size} 处重复，地下室合并时有 ${load.basementRooms.size} 处重复。各阶段按世界坐标和楼层去重。`,
      '同一位置有多条房间定义，可能影响室内判定或房间探索状态的保存。仅凭日志无法确认具体原因或存档影响。',
      '用副本到所列坐标复查房间边界和通行。地图载入阶段可核对同格地图文件，地下室合并阶段可核对入口位置。',
      samples(load.mapExamples, load.basementExamples))
  }
  if (load.invalidRooms || load.invalidBuildings) {
    const last = previousLoad ? `同一存档上次载入记录了 ${previousLoad.invalidRooms} 条房间、${previousLoad.invalidBuildings} 条建筑引用异常。` : ''
    add('invalid-references', '地图日志中的无效引用',
      `读取 map_meta.bin 时有 ${load.invalidRooms} 条房间、${load.invalidBuildings} 条建筑引用异常。${last}`,
      '引擎未在对应地块找到这些 ID，房间探索状态可能无法恢复。仅凭日志条数变化无法判断存档是否受影响。',
      '保留原档，在独立副本中核对所列地块、相邻地块与地下室入口，再次保存重载后比较日志。不要删除 map_meta.bin。',
      samples(load.invalidRoomExamples, load.invalidBuildingExamples))
  }
  if (scope && match && (load.directCells.size || load.cells.size)) {
    issues.push(mapCellSources(load.directCells, load.cells, scope, source))
  }
  if (scope && match && bones) {
    const targets = bones.report(scope, source)
    if (targets) issues.push(targets)
  }
  return issues
}
