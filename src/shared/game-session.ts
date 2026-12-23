/** Main-process only. Never accept the history directory from a renderer. */
export type GameSessionContext = {
  monitorVram?: boolean
  directory: string
  /** Ordered IDs from preflight. An unselected (inventory-only) scope has no enabled ID claims. */
  modIds: string[]
  /** Inventory evidence for explicit Lua MOD labels only. Never an activation list. */
  installedIds?: string[]
  context?: 'save' | 'server' | 'installed'
  /** Used to scope comparisons; the absolute path is never written into session records. */
  contextPath?: string
}

export type SessionStatus = 'starting' | 'running' | 'normal' | 'crash' | 'early-exit' | 'launch-failed' | 'unknown' | 'interrupted'
export type SessionEvidence = {
  kind: 'memory' | 'graphics' | 'native' | 'java' | 'lua' | 'fatal' | 'error' | 'warning'
  message: string
  modId: string | null
  count: number
}

export type WorldLoad = {
  seconds: number | null
  entered: boolean
  saveSeen: boolean
  target: 'matched' | 'different' | 'unknown'
  mods: number
  order: 'matched' | 'different' | 'unknown'
}

export type GameSession = {
  vram?: import('./vram').SessionVram | null
  id: string
  source: 'Steam' | 'Frozen'
  version: string
  buildId: string
  context: 'save' | 'server' | 'installed'
  modIds: string[]
  startedAt: string
  updatedAt: string
  endedAt: string | null
  pid: number | null
  exitCode: number | null
  status: SessionStatus
  summary: string
  suggestion: string
  menuSeen: boolean
  worldSeen: boolean
  /** Only evidence from this process. Older records have no per-load details. */
  loads?: WorldLoad[]
  continueRequested?: boolean
  evidence: SessionEvidence[]
  limitations: string[]
  comparison: {
    sessionId: string
    startedAt: string
    version: string
    buildId: string
    versionChanged: boolean
    added: string[]
    removed: string[]
    orderChanged: boolean
  } | null
}
