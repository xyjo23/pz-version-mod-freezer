import type { WorldRef } from './world-library'
import type { ActionResult, CompatibilityContext, ModLoadoutMutationResult, ModLoadoutPlan } from './types'

export type LaunchGuardFinding = {
  severity: 'blocker' | 'warning' | 'unknown'
  category: string
  title: string
  summary: string
  action: string
  modIds: string[]
}

export type LaunchGuardReport = {
  timing?: { total: number; integrity: number; compatibility: number }
  localModsOnly?: boolean
  vram?: import('./vram').VramReading | null
  resume?: string
  token: string
  canLaunch: boolean
  requiresAcknowledgement: boolean
  checkedAt: string
  source: 'Steam' | 'Frozen'
  sourceLabel: string
  scopeLabel: string
  version: string
  buildId: string
  context: CompatibilityContext | null
  contexts: CompatibilityContext[]
  checkedFiles: number
  installedMods: number
  findings: LaunchGuardFinding[]
  repair: ModLoadoutPlan | null
  integrityPath: string | null
  compatibilityPath: string | null
}

export type GuardStage = 'identity' | 'integrity' | 'compatibility' | 'review' | 'waitingSteam' | 'starting'
export type ScanStatus = { id: string; label: string; checked?: number; total?: number }
export type LaunchGuardApi = {
  onScan?(notify: (status: ScanStatus | null) => void): () => void
  cancelScan?(id: string): Promise<boolean>
  onStage?(notify: (stage: GuardStage) => void): () => void
  inspect(contextPath?: string, resume?: WorldRef): Promise<LaunchGuardReport>
  repair(token: string): Promise<ModLoadoutMutationResult>
  launch(token: string, acknowledged: boolean): Promise<ActionResult>
}
