import type { CompatibilityContext, CompatibilityModRecord, ModProfile } from '../shared/types'
import { groupModCandidates, unresolvedModSource } from './mod-sources'

type ProfileContext = Pick<CompatibilityContext, 'kind' | 'modIds' | 'workshopIds' | 'workshopItemsDeclared'>

export const hasDeclaredWorkshopItems = (context: ProfileContext): boolean =>
  context.kind === 'server' && (context.workshopItemsDeclared === true || context.workshopIds.length > 0)

// Resolve in loadout order. The inventory can include multiple rows per ID,
// including entries which are not available to the selected game version.
export const resolveLoadoutSources = (mods: CompatibilityModRecord[], modIds: string[]) => {
  const byId = groupModCandidates(mods)
  const selected: CompatibilityModRecord[] = []
  const missingInstalledModIds: string[] = []
  const blockers: string[] = []
  const unresolved = unresolvedModSource(mods)
  if (unresolved) blockers.push(unresolved)
  for (const id of modIds) {
    const candidates = byId.get(id) ?? []
    if (!candidates.length) {
      missingInstalledModIds.push(id)
      const reason = mods.find((mod) => mod.modId === id && mod.sourceIssue)?.sourceIssue
      blockers.push(`Mod ID “${id}”没有适用于当前游戏版本的来源。${reason ?? ''}`)
    } else if (candidates.length > 1) {
      blockers.push(`Mod ID “${id}”存在 ${candidates.length} 个来源，无法确定唯一来源。`)
    } else if (candidates[0].sourceUncertainty) {
      blockers.push(`Mod ID “${id}”的来源无法验证。${candidates[0].sourceUncertainty}`)
    } else {
      selected.push(candidates[0])
    }
  }
  const workshopIds = [...new Set(selected.flatMap((mod) => mod.workshopId ? [mod.workshopId] : []))]
  // Stored only inside the preview hash, never exported to a portable profile.
  const bindings = selected.map(({ modId, workshopId, rootPath, selectedVersion, hasCommon }) => ({
    modId, workshopId, rootPath, selectedVersion, hasCommon: Boolean(hasCommon)
  }))
  return { workshopIds, bindings, missingInstalledModIds, blockers }
}

export const deriveWorkshopIds = (mods: CompatibilityModRecord[], context: ProfileContext): string[] => {
  if (hasDeclaredWorkshopItems(context)) return [...context.workshopIds]
  const sources = resolveLoadoutSources(mods, context.modIds)
  if (sources.blockers.length) throw new Error(`无法推导配置档案的 Workshop 清单。${sources.blockers.join(' ')}`)
  return sources.workshopIds
}

export const compareProfileSources = (mods: CompatibilityModRecord[], profile: ModProfile) => {
  const sources = resolveLoadoutSources(mods, profile.loadout.modIds)
  const availableWorkshopIds = new Set(mods.flatMap((mod) =>
    mod.modId && mod.workshopId && !mod.sourceIssue && !mod.sourceUncertainty ? [mod.workshopId] : []
  ))
  const declared = profile.loadout.workshopIds
  const missingWorkshopIds = declared.filter((id) => !availableWorkshopIds.has(id))
  const blockers = [...sources.blockers]
  // A Workshop item might still supply another Mod ID. Check the selected
  // sources as well as the presence of the declared items.
  if (profile.binding.kind === 'server') {
    const declaredSet = new Set(declared)
    const omitted = sources.bindings.find(({ workshopId }) => workshopId && !declaredSet.has(workshopId))
    if (omitted) blockers.push(`服务器档案的 WorkshopItems 未包含 Mod ID “${omitted.modId}”对应的工坊号 ${omitted.workshopId}。已保留原清单，请核对来源后重新创建档案。`)
  } else if (!blockers.length) {
    const mismatch = declared.findIndex((id, index) => id !== sources.workshopIds[index])
    if (mismatch >= 0 || declared.length !== sources.workshopIds.length) {
      const index = mismatch >= 0 ? mismatch : declared.length
      blockers.push(`存档档案记录的 Workshop 清单与当前 Mod ID 对应的来源不一致。第 ${index + 1} 项原为 ${declared[index] ?? '无'}，当前为 ${sources.workshopIds[index] ?? '无'}。请核对来源后重新创建档案。`)
    }
  }
  if (missingWorkshopIds.length && !blockers.length) {
    blockers.push(`${missingWorkshopIds.length} 个 Workshop 项目当前不可用。`)
  }
  return { missingInstalledModIds: sources.missingInstalledModIds, missingWorkshopIds, bindings: sources.bindings, blockers }
}
