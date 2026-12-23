import type { WorldRef, WorldRow } from './world-library'

export type PersonalBackupRequest = { action: 'export'; ref: WorldRef } | { action: 'import' }
export type PersonalBackupPlan = {
  token: string
  action: 'import' | 'export'
  sourcePath: string
  targetPath: string
  mode: string
  name: string
  version: string
  buildId: string
  modIds: string[]
  files: number
  bytes: number
  packageBytes: number | null
  available: number
  createdAt: string
  heap: string | null
  components: string[]
  warnings: string[]
}
export type PersonalBackupResult = {
  message: string
  path: string
  packageBytes: number
  world?: WorldRow
}
export type PersonalBackupApi = {
  preview(request: PersonalBackupRequest): Promise<PersonalBackupPlan | null>
  apply(token: string, confirmed: boolean): Promise<PersonalBackupResult>
}
