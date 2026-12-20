import path from 'node:path'
import type { DownloadTask } from '../shared/mod-download'
import type { PackageDependencies, PackageDependency } from '../shared/mod-package'
import { verifyLayout } from './incremental-files'
import { workshopRecords, type SteamLocations } from './mod-download-workshop'
import { withPackage } from './mod-package-archive'
import { discoverLocalMods, discoverProjectMods, type ResolvedMod } from './mod-resolver'
import { groupModCandidates } from './mod-sources'

type Sources = {
  base: string
  steam?: () => Promise<SteamLocations>
  downloads?: () => Promise<DownloadTask[]>
  packageFor: (id: string) => Promise<{ path: string; task: DownloadTask }>
}

// This is a local, version-specific lookup only. It never searches public
// APIs for metadata read from an untrusted ZIP and never chooses a winner.
export async function findDependencies(options: Sources, version: string, task: DownloadTask, ids: string[]): Promise<PackageDependencies> {
  const matches: PackageDependency[] = []
  const notes: string[] = []
  let skippedArchives = 0
  const wanted = new Set(ids.slice(0, 100))
  if (!wanted.size) return { matches, skippedArchives, notes }
  if (ids.length > wanted.size) notes.push('本次最多匹配 100 个缺失依赖。')
  const collect = (records: ResolvedMod[], origin: PackageDependency['origin']) => {
    const groups = groupModCandidates(records.map(r => r.record))
    for (const modId of wanted) {
      const candidates = groups.get(modId)
      if (candidates?.length !== 1 || candidates[0].sourceUncertainty) continue
      matches.push({ modId, name: candidates[0].name, origin })
    }
  }
  if (options.steam) {
    try {
      const records = await workshopRecords(await options.steam())
      let skipped = 0
      for (const row of records) {
        if (!row.modIds.some(id => wanted.has(id))) continue
        if (row.state !== 'installed' || !row.source) { skipped++; continue }
        try {
          const dir = path.join(row.source.modsPath, row.id)
          await verifyLayout(path.join(dir, 'mods'))
          collect(await discoverProjectMods(dir, row.id, version), { source: 'Steam', workshopId: row.id })
        } catch { skipped++ }
      }
      if (skipped) notes.push('有 ' + skipped + ' 项本机工坊记录需要更新或无法核实，已跳过。')
    } catch { notes.push('无法读取本机工坊清单，请在 Steam 核对。') }
  }
  if (options.downloads) {
    try {
      const tasks = (await options.downloads()).filter(item => item.status === 'completed' && item.sha256 !== task.sha256)
      const seen = new Set<string>()
      let budget = 512 * 1024 ** 2
      for (const item of tasks) {
        if (!item.sha256 || seen.has(item.sha256)) continue
        // Process only bounded, recent packages. A skipped task can still be
        // previewed manually. Do not modify the current installation ticket.
        if (seen.size >= 24 || !item.total || item.total > budget) { skippedArchives++; continue }
        budget -= item.total
        seen.add(item.sha256)
        try {
          const archive = await options.packageFor(item.id)
          if (archive.task.sha256 !== item.sha256) throw new Error('下载内容已变化。')
          const records = await withPackage(options.base, archive.path, item.sha256,
            dir => discoverLocalMods(dir, version), 'metadata')
          collect(records, { source: 'ZIP', task: archive.task })
        } catch { skippedArchives++ }
      }
    } catch { notes.push('无法读取已完成的下载任务。') }
  }
  return { matches, skippedArchives, notes }
}
