import type { WorldRef, WorldRow } from './world-library'

export type SnapshotRecord = {
  id: string
  sourceSaveId?: string
  key: string
  createdAt: string
  label: string
  version: string
  buildId: string
  versionName: string
  mode: string
  name: string
  sourcePath: string
  folder: string
  bytes: number
  files: number
  modIds: string[]
  changes: string[]
}
export type SnapshotList = {
  records: SnapshotRecord[]
  warnings: string[]
  lastBackupAt?: string
}
export type SnapshotRequest =
  | { action: 'capture' | 'trial'; ref: WorldRef; label: string }
  | { action: 'restore'; id: string; label: string }
export type SnapshotPlan = {
  token: string
  action: SnapshotRequest['action']
  sourcePath: string
  targetPath: string
  label: string
  version: string
  buildId: string
  mode: string
  name: string
  modIds: string[]
  files: number
  bytes: number
  available: number
  warnings: string[]
  changes: string[]
}
export type SnapshotResult = {
  message: string
  path: string
  world?: WorldRow
  snapshotId?: string
}
export type WorldSnapshotApi = {
  verify(id: string, pending: boolean): Promise<SnapshotCheck>
  interruptions(): Promise<SnapshotInterruption[]>
  repairIndex(token: string, confirmed: boolean): Promise<string>
  list(ref?: WorldRef): Promise<SnapshotList>
  preview(request: SnapshotRequest): Promise<SnapshotPlan>
  apply(token: string): Promise<SnapshotResult>
}
export type SnapshotCheck = { label: string; files: number; bytes: number; warnings: string[]; token?: string }
export type SnapshotInterruption = { path: string; reason: string; pendingId?: string }
