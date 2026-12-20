export type ZombieAction = 'install' | 'adopt' | 'repair' | 'update' | 'switch' | 'remove' | 'enable' | 'disable'
export type ZombieSource = 'cache' | 'workshop' | 'library' | 'official'
export type ZombieChoice = {
  id: string
  source: ZombieSource
  version: string
  label: string
  jar: string
  dll: string
}
export type ZombieStatus = {
  state: 'absent' | 'manual' | 'installed' | 'damaged' | 'blocked'
  enabled: boolean
  version: string | null
  game: string
  cache: string
  choices: ZombieChoice[]
  recommended: string | null
  notes: string[]
  supported: string[]
}
export type ZombiePreview = {
  token: string
  action: ZombieAction
  version: string
  source: ZombieChoice | null
  steps: string[]
  game: string
  warnings: string[]
}
export type ZombieApi = {
  inspect(target: string): Promise<ZombieStatus>
  preview(target: string, action: ZombieAction, choiceId?: string): Promise<ZombiePreview>
  apply(target: string, token: string, confirmed: boolean): Promise<string>
}
