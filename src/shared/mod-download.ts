export type DownloadSource = 'GitHub' | 'Steam' | 'Nexus'
export type WorkshopState = 'not-found' | 'downloading' | 'installed' | 'needs-update' | 'unknown'
export type DownloadEntry = {
  id: string
  source: DownloadSource
  title: string
  detail: string
  /** Safe public page for display. Opening always uses the main-process lookup by id. */
  page: string
  query?: string
  /** Only a verified release asset listing enables a download. */
  canDownload: boolean
  bytes?: number
  version?: string
  repositoryId?: string
  assetId?: string
  workshopState?: WorkshopState
}
export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled'
export type DownloadCommand = 'pause' | 'resume' | 'retry' | 'cancel'
export type DownloadTask = {
  id: string
  source: 'GitHub' | 'Local'
  name: string
  version?: string
  repository?: string
  repositoryId?: string
  assetId?: string
  status: DownloadStatus
  received: number
  total: number | null
  sha256: string | null
  error: string | null
  createdAt: string
}
export type DownloadApi = {
  search(source: DownloadSource, query: string): Promise<DownloadEntry[]>
  open(entryId: string): Promise<void>
  start(entryId: string): Promise<DownloadTask>
  importZip(): Promise<DownloadTask | null>
  list(): Promise<DownloadTask[]>
  control(taskId: string, command: DownloadCommand): Promise<DownloadTask>
}
