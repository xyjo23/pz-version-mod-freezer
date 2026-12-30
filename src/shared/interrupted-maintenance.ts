export type InterruptedItem = {
  kind: 'mod' | 'zombie' | 'thin'
  root: string
  path: string
  action: 'finish' | 'rollback' | 'manual'
  detail: string
  token: string
}

export type InterruptedMaintenanceApi = {
  scan(): Promise<InterruptedItem[]>
  apply(token: string, confirmed: boolean): Promise<string>
}
