import type { MigrationRequest } from './types'
import type { DownloadCommand } from './mod-download'

export type JobKind = 'migration' | 'download' | 'storage' | 'preservation' | 'mod' | 'analysis' | 'update' | 'share'
export type JobState = 'running' | 'queued' | 'pausing' | 'paused' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'interrupted'
export type JobProgress = {
  phase: string
  completedBytes: number
  totalBytes: number | null
  bytesPerSecond: number | null
  etaSeconds: number | null
  canControl: boolean
}
export type VaultJob = JobProgress & {
  id: string
  kind: JobKind
  title: string
  state: JobState
  started: number
  finished: number | null
  message: string
  commands: DownloadCommand[]
  migration?: { request: MigrationRequest; managerRoot: string }
}
export type JobFeed = { jobs: VaultJob[]; warning: string }
export type TaskApi = {
  list(): Promise<JobFeed>
  command(id: string, command: DownloadCommand): Promise<void>
}
export const isOngoing = (job: VaultJob) => ['queued', 'running', 'pausing', 'paused', 'cancelling'].includes(job.state)
