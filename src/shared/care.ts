import type { SaveChange } from './save-center'
import type { SaveZipImportPreview } from './save-import'

export type AutoPolicy = { enabled: boolean; keep: number }
export type BackupSpaceItem = {
  id: string; category: 'world' | 'snapshot' | 'other'
  title: string; directoryName: string; date: string; bytes: number; files: number; protected: string
}
export type BackupSpace = { token: string; root: string; free: number; items: BackupSpaceItem[]; warnings: string[] }
export type RecoveryRoute = 'personal' | 'saves' | 'tasks' | 'dedup' | 'care' | 'repair' | 'mod-repair' | 'increment'
export type RecoveryHint = { route: RecoveryRoute; label: string; detail: string; version?: string }
export type RecoveryIndex = { manager: string; hints: RecoveryHint[]; checked: number; warnings: string[] }
export type WorldProtection = {
  enabled: boolean
  latest?: { createdAt: string; kind: 'auto' | 'manual' }
  covered: boolean
  note: string
}
export type CareApi = {
  onSessionChange(notify: () => void): () => void
  diagnostic(sessionId: string): Promise<string>
  saveDiagnostic(sessionId: string, preview: string): Promise<boolean>
  overview(): Promise<RecoveryIndex>
  capacity(): Promise<{ manager: string; free: number }>
  protection(target: string, id: string): Promise<WorldProtection>
  previewZip(target: string): Promise<SaveZipImportPreview | null>
  importZip(target: string, token: string, confirmed: boolean): Promise<SaveChange>
  policy(): Promise<AutoPolicy>
  configure(policy: AutoPolicy): Promise<AutoPolicy>
  space(): Promise<BackupSpace>
  recycle(token: string, id: string, confirmed: boolean): Promise<string>
}
