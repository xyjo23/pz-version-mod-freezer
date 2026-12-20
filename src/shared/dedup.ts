export type DedupPlan = {
  token: string
  target: string
  action: 'deduplicate' | 'detach' | 'recover'
  files: number
  bytes: number
  /** Logical payload already stored, before any unreferenced objects are collected. */
  savedBytes: number
  requiredBytes: number
  availableBytes: number
  blockers: string[]
  warnings: string[]
}

export type DedupIssue = {
  hash: string | null
  message: string
  /** Version directory names, relative to the library's frozen folder. */
  affected: string[]
}

export type DedupAudit = {
  token: string
  root: string
  objects: number
  objectBytes: number
  references: number
  savedBytes: number
  reclaimable: number
  reclaimableBytes: number
  versions: { name: string; files: number; bytes: number }[]
  issues: DedupIssue[]
}

export type DedupChange = { message: string; files: number; bytes: number }

export type DedupApi = {
  inspect(target: string): Promise<DedupPlan>
  apply(target: string, token: string): Promise<DedupChange>
  recover(target: string, token: string): Promise<DedupChange>
  audit(): Promise<DedupAudit>
  collect(token: string): Promise<DedupChange>
}
