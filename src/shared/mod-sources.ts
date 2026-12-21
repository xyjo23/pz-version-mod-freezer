import type { CompatibilityModRecord } from './types'

export const parseVersion = (value: string): { major: number; minor: number; patch: number; key: number } | null => {
  const match = value.trim().match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  const patch = Number(match[3] ?? 0)
  return { major, minor, patch, key: major * 1_000_000 + minor * 1_000 + patch }
}

export const gameVersionKey = (value: string): number => parseVersion(value)?.key ?? -1

export const modVersionIssue = (
  { versionMin, versionMax }: Pick<CompatibilityModRecord, 'versionMin' | 'versionMax'>,
  targetVersion?: string
): string | null => {
  if (!versionMin && !versionMax) return null
  const key = targetVersion ? gameVersionKey(targetVersion) : -1
  const min = versionMin ? gameVersionKey(versionMin) : -1
  const max = versionMax ? gameVersionKey(versionMax) : -1
  if (key < 0 || (versionMin && min < 0) || (versionMax && max < 0)) return '游戏版本范围无法验证。'
  if (key < min || (max >= 0 && key > max)) return `声明支持 ${versionMin ?? '不限'} ～ ${versionMax ?? '不限'}，不包含当前游戏 ${targetVersion}。`
  return null
}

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
