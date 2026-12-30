export type DownloadSource = 'GitHub' | 'Steam' | 'Nexus'
export type NexusAccess = 'unconfigured' | 'standard' | 'premium'
export type NexusSsoStatus = 'unavailable' | 'ready' | 'waiting'
export type WorkshopState = 'not-found' | 'details-only' | 'installed' | 'needs-update' | 'unknown'
export type WorkshopClient = 'not-running' | 'unassigned' | 'assigned' | 'unknown'
/** Machine-local evidence. Steam Workshop logs do not identify the signed-in account. */
export type WorkshopActivity = { kind: 'subscribe' | 'unsubscribe'; at: string }
export const workshopBuilds = ['Build 42', 'Build 41', 'Build 40'] as const
export const workshopCategories = {
  Animals: '动物', Audio: '音效', Balance: '平衡', Building: '建造', 'Clothing/Armor': '服装与护甲',
  Farming: '种植', Food: '食物', Framework: '前置框架', Hardmode: '高难度', Interface: '界面',
  Items: '物品', 'Language/Translation': '语言与翻译', Literature: '读物', Map: '地图', Military: '军事',
  Misc: '其他', Models: '模型', Multiplayer: '多人', 'Pop Culture': '流行文化', QoL: '便利性',
  Realistic: '写实', 'Silly/Fun': '趣味', Skills: '技能', Textures: '贴图', Traits: '特性',
  Vehicles: '载具', Weapons: '武器', WIP: '制作中'
} as const
export type WorkshopBrowseOptions = {
  query: string
  build: '' | typeof workshopBuilds[number]
  category: '' | keyof typeof workshopCategories
  sort: 'trend' | 'lastupdated' | 'mostrecent' | 'totaluniquesubscribers'
  page: number
}
/** Direct links from the public Workshop page. Local evidence never implies subscription. */
export type WorkshopRequirement = { workshopId: string; title: string; state: WorkshopState }
export type WorkshopRequirements = { items: WorkshopRequirement[]; warning?: string }
export type WorkshopPreview = {
  author?: string
  summary?: string
  cover: boolean
  subscribers?: number
  updated?: number
  tags: string[]
}
export type WorkshopBrowsePage = {
  items: DownloadEntry[]
  official: DownloadEntry
  page: number
  pages?: number
  total?: number
  warning?: string
}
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
  /** Only present on eligible Nexus manager files. Grants stay in the main process. */
  nexusDownload?: 'connect' | 'confirm' | 'granted' | 'premium'
  /** Unix seconds supplied by Nexus, never stored on tasks. */
  nexusExpiresAt?: number
  bytes?: number
  version?: string
  repositoryId?: string
  assetId?: string
  /** Public metadata eligibility is distinct from a user's authorization to download. */
  candidate?: boolean
  upstreamSha256?: string
  workshopId?: string
  workshopVerified?: boolean
  workshopPreview?: WorkshopPreview
  modIds?: string[]
  workshopState?: WorkshopState
  workshopClient?: WorkshopClient
  workshopSubscription?: 'unknown'
  workshopSubscriberMatched?: true
  workshopActivity?: WorkshopActivity
  workshopManifest?: string
  workshopLatest?: string
  workshopInstalledTime?: number
}
export const workshopUpdateBatch = 20
export type WorkshopUpdate = {
  entryId: string
  status: 'changed' | 'same' | 'unknown'
  reason: string
  updated?: number
}
export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'verifying' | 'completed' | 'failed' | 'cancelled'
export type DownloadCommand = 'pause' | 'resume' | 'retry' | 'cancel'
export type DownloadTask = {
  /** Computed on list(), never persisted. The worker rechecks the actual authorization. */
  nexusRequired?: 'connect' | 'confirm'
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
export type NexusPackageReport = {
  taskId: string
  sha256: string
  gameVersion: string | null
  roots: number
  luaFiles: number
  candidates: { modId: string | null; layer: string | null; issue: string | null }[]
}
export type DownloadApi = {
  nexusPackage(taskId: string, gameVersion?: string): Promise<NexusPackageReport>
  workshopUpdates(entryIds: string[]): Promise<WorkshopUpdate[]>
  workshopBrowse(options: WorkshopBrowseOptions, requestId?: string): Promise<WorkshopBrowsePage>
  cancelWorkshopBrowse(requestId: string): Promise<void>
  workshopCover(entryId: string): Promise<string | null>
  workshopRequired(entryId: string): Promise<WorkshopRequirements>
  workshop(includeIncomplete?: boolean): Promise<DownloadEntry[]>
  workshopRefresh(entryId: string): Promise<DownloadEntry>
  nexusStatus(): Promise<NexusAccess>
  nexusSsoStatus(): Promise<NexusSsoStatus>
  connectNexusSso(): Promise<NexusAccess>
  cancelNexusSso(): Promise<void>
  openNexusKeys(): Promise<void>
  connectNexus(key: string): Promise<NexusAccess>
  recheckNexus(): Promise<NexusAccess>
  cancelNexusCheck(): Promise<void>
  disconnectNexus(): Promise<void>
  nexusLink(expectedEntryId?: string): Promise<DownloadEntry[]>
  search(source: DownloadSource, query: string): Promise<DownloadEntry[]>
  open(entryId: string): Promise<void | false>
  start(entryId: string): Promise<DownloadTask>
  importZip(): Promise<DownloadTask | null>
  list(): Promise<DownloadTask[]>
  control(taskId: string, command: DownloadCommand): Promise<DownloadTask>
}
