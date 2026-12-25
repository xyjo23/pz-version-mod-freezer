export type ModRepairOptions = {
  // No context means check default.txt plus all installed roots in the baseline.
  contextPath?: string
  modId?: string
  workshop?: boolean
  archives?: boolean
}
export type ModRepairChoice = {
  id: string
  kind: 'frozen' | 'workshop' | 'archive'
  label: string
  modId: string
  requires: string[]
  workshopId: string | null
  incompatible: string[]
  digest: string
  bytes: number
  files: number
  luaFiles: number
}
export type ModRepairIssue = {
  id: string
  kind: 'missing' | 'damaged' | 'dependency' | 'ambiguous'
  modId: string | null
  directory: string | null
  reason: string
  requiredBy: string[]
  // Shortest discovery path, which may depend on an unselected candidate.
  path: string[]
  choices: ModRepairChoice[]
  // No default when multiple candidate sources exist.
  recommended: string | null
  blocker: string | null
}
export type ModRepairReceipt = {
  id: string
  status: 'applied' | 'pending' | 'undone'
  date: string
  directories: string[]
  path: string
}
export type ModRepairScan = {
  revision: string
  contexts: { path: string; name: string }[]
  issues: ModRepairIssue[]
  warnings: string[]
  last: ModRepairReceipt | null
  advice?: ModRepairAdvice
}
export type ModRepairAdvice = {
  selected: string[]
  choices: Record<string, string>
  items: ModRepairPreview['items']
  skipped: string[]
  limited: boolean
}
export type ModRepairRequest = {
  options: ModRepairOptions
  revision: string
  selected: string[]
  // Issue id -> candidate id, including any required transitive dependency.
  choices: Record<string, string>
}
export type ModRepairPreview = {
  token: string | null
  items: {
    modId: string
    directory: string
    source: string
    action: 'add' | 'restore'
    dependency: boolean
    chain: string[]
    bytes: number
    files: number
    luaFiles: number
  }[]
  blockers: string[]
  warnings: string[]
}
export type ModRepairResult = { message: string; receipt: ModRepairReceipt; warning?: string }
export type ModRepairApi = {
  scan(target: string, options: ModRepairOptions): Promise<ModRepairScan>
  preview(target: string, request: ModRepairRequest): Promise<ModRepairPreview>
  apply(target: string, token: string, confirmed: boolean): Promise<ModRepairResult>
  undo(target: string, receiptId: string): Promise<ModRepairResult>
  recover(target: string, receiptId: string): Promise<ModRepairResult>
}
