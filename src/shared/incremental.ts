import type { FreezeConfig } from './types'

// Resolved by the main process. The renderer only sends registered source IDs.
export type IncrementalTarget = { managerRoot: string; config: FreezeConfig }
export type IncrementalSource =
  | { kind: 'Frozen'; modsPath: string }
  | { kind: 'Workshop'; modsPath: string; project?: { id: string; manifest: string } }

export type IncrementalItem = {
  id: string
  name: string
  modId: string | null
  workshopId: string | null
  destination: string
  files: number
  bytes: number
  blocker: string | null
  requires: string[]
  incompatible: string[]
}

export type IncrementalReceipt = {
  id: string
  status: 'Prepared' | 'Applied' | 'RollingBack' | 'RolledBack'
  createdAt: string
  names: string[]
  files: number
  bytes: number
  path: string
  warning?: string
}

export type IncrementalPreview = {
  token: string
  items: IncrementalItem[]
  last: IncrementalReceipt | null
}
