export type SaveContext = {
  managerRoot: string
  cachePath: string
  version: string
  buildId: string
  source: 'Steam' | 'Frozen'
  managed: boolean
}

export type SaveEntry = { id: string; contextPath?: string; name: string; mode: string; modifiedAt: string }
export type SaveBackup = {
  id: string
  sourceSaveId?: string
  kind: 'auto' | 'manual' | 'safety' | 'migration' | 'legacy'
  name: string
  mode: string
  createdAt: string
  bytes: number | null
  files: number | null
  canCopy: boolean
  canReplace: boolean
  note: string
}

export type SaveCenter = {
  saves: SaveEntry[]
  backups: SaveBackup[]
  backupRoot: string
  warnings: string[]
  interrupted?: InterruptedSaveSwitch[]
}

export type InterruptedSaveSwitch = Pick<SaveBackup, 'name' | 'mode' | 'createdAt'> & { backupId: string }

export type RestoreMode = 'copy' | 'replace'
export type SaveRestorePreview = {
  backupId: string
  mode: RestoreMode
  targetPath: string
  token: string
  files: number
  bytes: number
  added: number
  changed: number
  removed: number
  unchanged: number
  warnings: string[]
}

export type SaveChange = {
  message: string
  path: string
  canceled?: boolean
  safetyBackupPath?: string
  verifiedId?: string
  retentionWarning?: boolean
  retentionSkipped?: number
  retentionPaused?: boolean
}
