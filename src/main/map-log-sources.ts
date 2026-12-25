import type { CompatibilityContext, CompatibilityIssue, GameIdentity, ModCatalogEntry, ModCatalogFile } from '../shared/types'
import type { AnimationIndex } from './animation-diagnostics'

export type MapLogScope = {
  context: Pick<CompatibilityContext, 'kind' | 'path' | 'modIds'> | null
  identity: Pick<GameIdentity, 'source' | 'revision'>
  animations?: AnimationIndex
  // The caller excludes unresolved layers, ambiguous IDs and unreadable metadata.
  mods: readonly (Pick<ModCatalogEntry, 'modId' | 'active'> & {
    content: { files: readonly (Pick<ModCatalogFile, 'relativePath'> & Partial<Pick<ModCatalogFile, 'sha256'>>)[] }
  })[]
}

// Allow punctuation used by installed B42 maps without echoing paths,
// account numbers, control characters or arbitrary console text.
const displayableId = (id: string) => /^[\p{L}\p{N}_. "'+()\[\]-]{1,120}$/u.test(id) &&
  /[\p{L}\p{N}]/u.test(id) && !/\d{16}|\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(id)

// Reuse the effective catalog. Never resolve a path from console output or
// walk the game tree to find additional matches.
export function mapCellSources(
  direct: Set<string>, inferred: Set<string>, scope: MapLogScope, source: string
): CompatibilityIssue {
  const cells = new Set([...direct, ...inferred])
  const order = new Map(scope.context?.modIds.map((id, index) => [id, index + 1]))
  const owners = new Map<string, Set<string>>()
  const headers = new Map<string, { digests: Set<string>; incomplete: boolean }>()
  const candidates = new Set<string>()
  let checked = 0
  for (const { active, modId, content } of scope.mods) {
    if (!active || !modId || !order.has(modId) || !displayableId(modId)) continue
    checked++
    for (const { relativePath, sha256 } of content.files) {
      const match = /^media[\\/]maps[\\/](?!\.{1,2}[\\/])[^\\/]+[\\/](-?\d{1,6}_-?\d{1,6})\.lotheader$/i.exec(relativePath)
      if (!match || !cells.has(match[1])) continue
      const ids = owners.get(match[1]) ?? new Set<string>()
      ids.add(modId)
      owners.set(match[1], ids)
      const info = headers.get(match[1]) ?? { digests: new Set<string>(), incomplete: false }
      if (sha256 && /^[0-9a-f]{64}$/i.test(sha256)) info.digests.add(sha256.toLowerCase())
      else info.incomplete = true
      headers.set(match[1], info)
      candidates.add(modId)
    }
  }
  const evidence: string[] = []
  // Only compare the effective .lotheader bytes, not the rest of each map.
  const overlaps = new Map<string, string>()
  const different = new Set<string>()
  let identical = 0
  let incomplete = 0
  for (const [cell, ids] of owners) {
    if (ids.size < 2) continue
    const info = headers.get(cell)!
    if (info.digests.size > 1) {
      different.add(cell)
      overlaps.set(cell, '同格文件内容不同')
    } else if (!info.incomplete) {
      identical++
      overlaps.set(cell, '同格文件内容相同')
    } else incomplete++
  }
  // Prefer cells explicitly named by the game before those decoded from building IDs.
  const rank = (cell: string) => direct.has(cell) ? 0 : different.has(cell) ? 1 : 2
  for (const cell of [...cells].sort((a, b) => rank(a) - rank(b))) {
    const ids = owners.get(cell) ?? new Set<string>()
    const labels = [...ids].sort((a, b) => order.get(a)! - order.get(b)!)
      .slice(0, 4).map(id => '#' + order.get(id) + ' ' + id)
    const content = overlaps.has(cell) ? overlaps.get(cell) + ' · ' : ''
    evidence.push(`${direct.has(cell) ? '日志地块' : '建筑编号推算'} ${cell}.lotheader · ${content}${labels.join('、') || '未匹配到候选 MOD'}${ids.size > 4 ? ' 等 ' + ids.size + ' 项' : ''}`)
    if (evidence.length >= 64) break
  }
  const result = owners.size
    ? `${owners.size} 个地块有同名文件，涉及 ${candidates.size} 个候选 MOD。# 后的数字代表存档加载顺序，每格最多列 4 项。`
    : checked ? '当前可核对的文件中未发现同格 .lotheader。' : '没有可确认来源的 MOD 文件清单，无法核对候选。'
  const compared = overlaps.size + incomplete
    ? `多个 MOD 提供的同格 .lotheader 按 SHA-256 核对，${different.size} 格内容不同，${identical} 格相同，${incomplete} 格无法比较。` : ''
  return {
    id: 'map-log-cell-sources', rule: 'MAP-LOG-CELL-SOURCES', category: 'save',
    severity: 'unknown', confidence: 'unverified', appliesToScope: false, modIds: [],
    title: '地图异常涉及的地块与候选来源',
    summary: `${source}。涉及 ${cells.size} 个地块，可核对 ${checked} 项启用 MOD。${result}${compared}${cells.size > evidence.length ? '仅列出前 64 个地块。' : ''}`,
    impact: '同格文件不能证明实际加载了哪份地图或异常由谁引起。原版地图、旧存档数据及当前目录变动仍可能影响结果。',
    action: (different.size ? '优先在副本核查内容不同的地块及相邻建筑。' : '') + '核对原版地图、启用的地图与加载顺序。比较范围仅限 .lotheader。保留原始编号和 map_meta.bin。',
    evidence
  }
}
