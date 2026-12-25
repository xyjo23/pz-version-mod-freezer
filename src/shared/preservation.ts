import type { SaveCenter, SaveChange, SaveRestorePreview, RestoreMode } from './save-center'
import type { IncrementalPreview, IncrementalReceipt } from './incremental'

/** The target is a stale-view guard only. Paths are always resolved by the main process. */
export type PreservationApi = {
  getSaves(target: string): Promise<SaveCenter>
  backupSave(target: string, saveId: string): Promise<SaveChange>
  exportSaveZip(target: string, saveId: string): Promise<SaveChange | null>
  previewRestore(target: string, backupId: string, mode: RestoreMode): Promise<SaveRestorePreview>
  restoreSave(target: string, backupId: string, mode: RestoreMode, token: string): Promise<SaveChange>
  previewIncrement(target: string, sourceId: string | null): Promise<IncrementalPreview>
  applyIncrement(target: string, sourceId: string, ids: string[], token: string): Promise<IncrementalReceipt>
  rollbackIncrement(target: string, receiptId: string): Promise<IncrementalReceipt>
}
