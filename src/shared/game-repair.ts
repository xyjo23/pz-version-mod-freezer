export type GameRepairMode = 'full' | 'increment' | 'complete' | 'recover' | 'blocked'

export type GameRepairPlan = {
  target: string
  mode: GameRepairMode
  reason: string
  source: string | null
  version: string | null
  buildId: string | null
  files: number
  bytes: number
  sample: string[]
  skipped: number
  warnings: string[]
  token: string | null
}

export type GameRepairApi = {
  preview(target: string, sourceId: string): Promise<GameRepairPlan>
  apply(target: string, token: string, confirmed: boolean): Promise<{ files: number; bytes: number; message: string; report: string }>
}
