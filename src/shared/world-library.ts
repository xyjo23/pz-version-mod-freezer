export type WorldRef = { key: string; revision: string }
export type WorldRow = WorldRef & {
  saveId?: string
  name: string
  mode: string
  modifiedAt: string
  version: string
  versionName: string
  buildId: string
  target: string
  savePath: string
  copy?: 'trial' | 'restore'
  contextPath: string | null
  modCount: number
  binding: 'none' | 'current' | 'changed'
  boundAt?: string
  canContinue: boolean
  reason: string
}
export type WorldIndex = {
  worlds: WorldRow[]
  warnings: string[]
  interrupted?: { target: string; name: string; mode: string }[]
}
export type WorldApi = {
  list(): Promise<WorldIndex>
  check(ref: WorldRef): Promise<{ missing: string[]; ambiguous: string[] }>
  bind(ref: WorldRef, enabled: boolean): Promise<string>
  prepare(ref: WorldRef, action: 'continue' | 'review' | 'saves'): Promise<WorldRow>
}
