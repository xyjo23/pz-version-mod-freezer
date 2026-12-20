export type ServerSettings = {
  ini: Record<string, string>
  sandbox: Record<string, string>
}

export type ServerDraft = ServerSettings & { name: string; revision: string | null }
export type ServerEdit = { file: 'ini' | 'sandbox'; key: string; before: string | null; after: string }
export type ServerPreview = { token: string; name: string; changes: ServerEdit[]; warnings: string[] }
export type ServerChange = { id: string; name: string; message: string; backupPath: string }
export type ServerList = { names: string[]; last: { id: string; name: string; at: string; pending?: boolean } | null }
export type ServerPort = {
  key: string
  protocol: 'UDP' | 'TCP'
  port: number
  state: 'busy' | 'free' | 'unknown'
}
export type ServerCheck = {
  at: string
  ports: ServerPort[]
  firewall: string[]
  warnings: string[]
}

export type ServerApi = {
  list(target: string): Promise<ServerList>
  read(target: string, name: string): Promise<ServerDraft>
  preview(target: string, draft: ServerDraft): Promise<ServerPreview>
  apply(target: string, token: string): Promise<ServerChange>
  undo(target: string, operationId: string): Promise<ServerChange>
  preflight(target: string, draft: ServerDraft): Promise<ServerCheck>
}
