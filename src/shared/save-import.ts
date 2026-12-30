export type SaveZipImportPreview = {
  token: string
  mode: string
  name: string
  file: string
  targetPath: string
  files: number
  bytes: number
  warnings: string[]
  skipped?: string[]
}
