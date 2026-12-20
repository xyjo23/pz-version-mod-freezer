import type { ServerEdit, ServerSettings } from './server-management'

/** For export select a server, a saved profile, or both with exactly matching lists.
 * For import server can be an existing or a new local name. profileId is comparison-only. */
export type ShareSelection = { server: string | null; profileId: string | null }
export type ShareGame = { version: string; buildId: string; revision: string | null; jarSha256: string }
export type ShareMod = { modId: string; workshopId: string | null; selectedVersion: string | null; sha256: string }
export type ShareManifest = {
  appId: '108600'
  packageId: string
  createdAt: string
  game: ShareGame
  profile: { kind: 'save' | 'server'; modIds: string[]; workshopIds: string[] }
  mods: ShareMod[]
  maps: string[]
  settings: ServerSettings | null
}
export type ShareReview = {
  token: string
  direction: 'export' | 'import'
  selection: ShareSelection
  manifest: ShareManifest
  fingerprint: string
  signer: 'self' | 'trusted' | 'unknown'
  localGame: ShareGame
  blockers: string[]
  warnings: string[]
  /** Actual field edits for server sync. Configuration differences aren't necessarily blockers. */
  changes: ServerEdit[]
  /** Server-only blockers never block a matching profile copy. */
  serverBlockers: string[]
  newServer: boolean
}
export type ShareApplyResult = { message: string; operationId: string | null; backupPath: string | null }
export type ShareV2Api = {
  prepare(target: string, selection: ShareSelection): Promise<ShareReview>
  create(target: string, token: string): Promise<string | null>
  inspect(target: string, selection: ShareSelection, previousToken?: string): Promise<ShareReview | null>
  /** Unknown signer requires an explicit trust decision before apply. */
  trust(target: string, token: string, fingerprint: string): Promise<ShareReview>
  forget(fingerprint: string): Promise<void>
  apply(target: string, token: string, action: 'profile' | 'server'): Promise<ShareApplyResult>
  undo(target: string, operationId: string): Promise<ShareApplyResult>
}
