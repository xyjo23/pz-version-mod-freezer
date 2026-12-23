export const graphicsPreset = {
  textureCompression: true,
  simpleWeaponTextures: true,
  modelTextureMipmaps: false
} as const

export type GraphicsKey = keyof typeof graphicsPreset
export const graphicsKeys = Object.keys(graphicsPreset) as GraphicsKey[]
export type GraphicsValues = Partial<Record<GraphicsKey, boolean>>
export type GraphicsAction = 'optimize' | 'restore'
export type GraphicsStatus = {
  revision: string
  current: GraphicsValues
  backup: { savedAt: string; values: GraphicsValues } | null
}
export type GraphicsApi = {
  inspect(target: string): Promise<GraphicsStatus>
  apply(target: string, revision: string, action: GraphicsAction): Promise<GraphicsStatus>
}

export function graphicsChanges({ current, backup }: GraphicsStatus, action: GraphicsAction) {
  const desired = action === 'optimize' ? graphicsPreset : backup?.values
  return graphicsKeys.filter(key => desired?.[key] !== undefined && current[key] !== undefined && desired[key] !== current[key])
}

export function createGraphicsPreview(): GraphicsApi {
  const states = new Map<string, GraphicsStatus>()
  const inspect = async (target: string) => {
    if (!target || target === 'Steam') throw new Error('请选择独立的冻结版。')
    const state = states.get(target) ?? {
      revision: '1', current: { textureCompression: false, simpleWeaponTextures: false, modelTextureMipmaps: true }, backup: null
    }
    states.set(target, state)
    return state
  }
  return {
    inspect,
    async apply(target, revision, action) {
      const status = await inspect(target)
      if (status.revision !== revision) throw new Error('请重新检查画面设置。')
      const keys = graphicsChanges(status, action)
      if (!keys.length) return status
      const values = Object.fromEntries(keys.map(key => [key, status.current[key]]))
      const next = {
        revision: String(Number(revision) + 1),
        current: { ...status.current, ...(action === 'optimize' ? graphicsPreset : status.backup?.values) },
        backup: action === 'optimize' ? { savedAt: new Date().toISOString(), values } : status.backup
      }
      states.set(target, next)
      return next
    }
  }
}
