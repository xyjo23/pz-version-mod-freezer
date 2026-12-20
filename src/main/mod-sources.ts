import type { CompatibilityModRecord } from '../shared/types'

export const unresolvedModSource = (mods: readonly CompatibilityModRecord[]): string | null => {
  const unknown = mods.find((mod) => !mod.sourceIssue && !mod.modId)
  return unknown ? `无法确认“${unknown.name}”的 Mod ID。请核对其 mod.info 后重新分析。` : null
}

// Only exclude roots the game cannot discover. A discoverable but incompatible
// entry can shadow another entry with the same ID, so it must stay in the group.
export const groupModCandidates = <T extends Pick<CompatibilityModRecord, 'modId' | 'sourceIssue'>>(mods: readonly T[]): Map<string, T[]> => {
  const groups = new Map<string, T[]>()
  for (const mod of mods) {
    if (!mod.modId || mod.sourceIssue) continue
    const group = groups.get(mod.modId)
    if (group) group.push(mod)
    else groups.set(mod.modId, [mod])
  }
  return groups
}
