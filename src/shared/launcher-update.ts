export type Release = {
  version: string
  checkedAt: number
  available: boolean
  portable: boolean
  name: string
  sha256: string | null
  ready: boolean
}
export type LauncherUpdateApi = {
  check(): Promise<Release>
  download(version: string): Promise<Release>
  install(version: string): Promise<boolean>
}
