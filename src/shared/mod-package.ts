import type { DownloadTask } from './mod-download'

export type ManagedMod = {
  id: string
  name: string
  modId: string
  directory: string
  files: number
  bytes: number
  installedAt: string
  task: DownloadTask
  previous: { version: string; name: string; nexus?: { project: string; file: string; sha256: string } } | null
}
export type PackageItem = {
  id: string
  name: string
  modId: string | null
  files: number
  bytes: number
  requires: string[]
  bundled: string[]
  missing: string[]
  blocker: string | null
  update: ManagedMod | null
}
export type PackagePlan = {
  task: DownloadTask
  target: string
  token: string
  items: PackageItem[]
  luaFiles: number
  warnings: string[]
}
export type PackageChange = { message: string; receiptPath: string }
export type PackageDependency = {
  modId: string
  name: string
  origin: { source: 'Steam'; workshopId: string } | { source: 'ZIP'; task: DownloadTask }
}
export type PackageDependencies = { matches: PackageDependency[]; skippedArchives: number; notes: string[] }
export type PackageApi = {
  inspect(target: string, taskId: string): Promise<PackagePlan>
  selection(token: string, ids: string[]): Promise<string | null>
  dependencies(target: string, token: string): Promise<PackageDependencies>
  install(target: string, token: string, ids: string[], trusted: boolean): Promise<PackageChange>
  installed(target: string): Promise<ManagedMod[]>
  change(target: string, id: string, action: 'rollback' | 'uninstall'): Promise<PackageChange>
}
