export type AgentSource = 'jar' | 'zombiebuddy' | 'zombiebuddy-native'
export type AgentAction = 'enable' | 'disable' | 'remove'

export type AgentIdentity = {
  name: string
  source: AgentSource
  sha256: string
  bytes: number
  premain: string
  classMajor: number
  native?: { version: string; sha256: string; bytes: number }
}

export type AgentPreview = AgentIdentity & {
  path: string
  token: string
  runtime: string
  gameDirectory?: string
}
export type InstalledAgent = AgentIdentity & {
  id: string
  enabled: boolean
  issue: string | null
}
export type AgentList = { entries: InstalledAgent[] }
export type AgentApi = {
  list(target: string): Promise<AgentList>
  preview(target: string, source: AgentSource): Promise<AgentPreview | null>
  install(target: string, token: string, trusted: boolean): Promise<string>
  change(target: string, id: string, action: AgentAction, trusted: boolean): Promise<string>
}

// Main-process data only. Never accept launch options through the renderer.
export type AgentLaunch = {
  names: string[]
  digest: string
  options: string[]
  bin: string
}
