import type { FreezeStorageMode } from './types'

export type ThinAction = 'materialize' | 'rebind' | 'archive'
export type ThinDependent = { root: string; name: string; mods: number; managed: boolean }
export type ThinVersion = {
  root: string; name: string; mode: FreezeStorageMode; active: boolean
  base: string | null; dependents: ThinDependent[]
}
export type ThinCatalog = { managerRoot: string; versions: ThinVersion[]; issues: string[] }
export type ThinPlan = {
  token: string; action: ThinAction; target: string; destination: string; dependents: ThinDependent[]
  notes: string[]; blockers: string[]; requiredBytes: number; availableBytes: number; files: number
}

export type ThinMaintenanceApi = {
  scan(): Promise<ThinCatalog>
  preview(action: ThinAction, target: string, replacement?: string): Promise<ThinPlan>
  apply(token: string, confirmed: boolean): Promise<string>
}
