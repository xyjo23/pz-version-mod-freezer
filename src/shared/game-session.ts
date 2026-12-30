/** Main-process only. Never accept the history directory from a renderer. */
export type GameSessionContext = {
  onExit?: (session: GameSession) => Promise<string | undefined>
  monitorVram?: boolean
  directory: string
  /** Ordered IDs from preflight. An unselected (inventory-only) scope has no enabled ID claims. */
  modIds: string[]
  /** Inventory evidence for explicit Lua and storage warning IDs. Never an activation list. */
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

export type StorageWarnings = {
  /** Counts of log lines, not the number of different MODs. */
  total: number
  unmatched: number
  omitted: number
  /** Exact inventory matches only. Selected refers to the preflight list. */
  mods: { modId: string; selected: boolean; count: number }[]
}

/** Per-source, per-process evidence. Never persist call sites or file paths. */
export type LuaSourceGroup = { mods: string[]; unlistedLines: number }
export type LuaSources = { workshop: LuaSourceGroup; cache: LuaSourceGroup }
export type SourceCounts = { local: number; external: number; unknown: number; total: number }

export type WorldLoad = {
  /** Milliseconds from process start to first observation, never reconstructed from a replay. */
  enteredMs?: number
  savedMs?: number
  seconds: number | null
  entered: boolean
  saveSeen: boolean
  target: 'matched' | 'different' | 'unknown'
  mods: number
  order: 'matched' | 'different' | 'unknown'
}

export type GameSession = {
  /** Opaque save directory identities only. A missing list is never evidence of a successful backup. */
  backedUpSaveIds?: string[]
  verifiedBackupIds?: string[]
  backupNote?: string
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
  continueBlockedExternal?: boolean
  storageWarnings?: StorageWarnings
  luaSources?: LuaSources
  /** One menu observation before auto-continue, independent of the Lua samples. */
  sourceCounts?: SourceCounts | null
  /** Most recent observed OnGameStart sample, never inferred from menu counts. */
  worldSourceCounts?: SourceCounts | null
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
