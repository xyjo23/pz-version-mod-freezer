export type DownloadSource = 'GitHub' | 'Steam' | 'Nexus'
export type NexusAccess = 'unconfigured' | 'standard' | 'premium'
export type NexusSsoStatus = 'unavailable' | 'ready' | 'waiting'
export type WorkshopState = 'not-found' | 'details-only' | 'installed' | 'needs-update' | 'unknown'
export type WorkshopClient = 'not-running' | 'unassigned' | 'assigned' | 'unknown'
/** Machine-local evidence. Steam Workshop logs do not identify the signed-in account. */
export type WorkshopActivity = { kind: 'subscribe' | 'unsubscribe'; at: string }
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
  /** Public metadata eligibility is distinct from a user's authorization to download. */
  candidate?: boolean
  upstreamSha256?: string
  workshopId?: string
  workshopVerified?: boolean
  modIds?: string[]
  workshopState?: WorkshopState
  workshopClient?: WorkshopClient
  workshopSubscription?: 'unknown'
  workshopSubscriberMatched?: true
  workshopActivity?: WorkshopActivity
  workshopManifest?: string
  workshopLatest?: string
}
export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled'
export type DownloadCommand = 'pause' | 'resume' | 'retry' | 'cancel'
export type DownloadTask = {
  id: string
  source: 'GitHub' | 'Nexus' | 'Local'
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
  workshop(includeIncomplete?: boolean): Promise<DownloadEntry[]>
  workshopRefresh(entryId: string): Promise<DownloadEntry>
  nexusStatus(): Promise<NexusAccess>
  nexusSsoStatus(): Promise<NexusSsoStatus>
  connectNexusSso(): Promise<NexusAccess>
  cancelNexusSso(): Promise<void>
  connectNexus(key: string): Promise<NexusAccess>
  disconnectNexus(): Promise<void>
  nexusLink(): Promise<DownloadEntry[]>
  search(source: DownloadSource, query: string): Promise<DownloadEntry[]>
  open(entryId: string): Promise<void>
  start(entryId: string): Promise<DownloadTask>
  importZip(): Promise<DownloadTask | null>
  list(): Promise<DownloadTask[]>
  control(taskId: string, command: DownloadCommand): Promise<DownloadTask>
}
