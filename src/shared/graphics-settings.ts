export const graphicsPreset = {
  textureCompression: true,
  simpleWeaponTextures: true,
  modelTextureMipmaps: false
} as const

// 42.23 MainOptions.lua uses one-based texture/cloth selectors, but
// subtracts one for skybox, puddles and water before storing the choice.
export const conservativeGraphicsPreset = {
  ...graphicsPreset,
  maxTextureSize: 1,
  maxVehicleTextureSize: 1,
  simpleClothingTextures: 3,
  highResPlacedItems: false,
  bPerfReflections: false,
  perfSkybox: 2,
  perfPuddles: 3,
  water: 2
} as const
export const graphicsLevels = {
  maxTextureSize: { 1: '256', 2: '512', 3: '1024', 4: '2048' },
  maxVehicleTextureSize: { 1: '256', 2: '512', 3: '1024', 4: '2048' },
  simpleClothingTextures: { 1: '不简化', 2: '仅僵尸', 3: '玩家和僵尸' },
  perfSkybox: { 0: '高', 1: '中', 2: '关闭' },
  perfPuddles: { 0: '全部', 1: '地面及车辙', 2: '仅地面', 3: '关闭' },
  water: { 0: '高', 1: '中', 2: '低' }
} as const
export type GraphicsKey = keyof typeof conservativeGraphicsPreset
export const graphicsKeys = Object.keys(conservativeGraphicsPreset) as GraphicsKey[]
export type GraphicsValues = Partial<Record<GraphicsKey, boolean | number>>
export type GraphicsAction = 'optimize' | 'conservative' | 'restore'
export type GraphicsStatus = {
  revision: string
  current: GraphicsValues
  conservativeSupported: boolean
  backup: { savedAt: string; values: GraphicsValues } | null
}
export type GraphicsApi = {
  inspect(target: string): Promise<GraphicsStatus>
  apply(target: string, revision: string, action: GraphicsAction): Promise<GraphicsStatus>
}

export function validGraphicsValue(key: GraphicsKey, value: unknown): value is boolean | number {
  return Object.hasOwn(graphicsLevels, key)
    ? typeof value === 'number' && Object.hasOwn(graphicsLevels[key as keyof typeof graphicsLevels], value)
    : typeof value === 'boolean'
}

export function graphicsDesired(status: GraphicsStatus, action: GraphicsAction): GraphicsValues | undefined {
  if (action === 'restore') return status.backup?.values
  if (action === 'conservative') return status.conservativeSupported ? conservativeGraphicsPreset : undefined
  return graphicsPreset
}

export function graphicsChanges(status: GraphicsStatus, action: GraphicsAction) {
  const { current } = status
  const desired = graphicsDesired(status, action)
  return graphicsKeys.filter(key => desired?.[key] !== undefined && current[key] !== undefined && desired[key] !== current[key])
}

export function createGraphicsPreview(): GraphicsApi {
  const states = new Map<string, GraphicsStatus>()
  const inspect = async (target: string) => {
    if (!target || target === 'Steam') throw new Error('请选择独立的冻结版。')
    const state = states.get(target) ?? {
      revision: '1', conservativeSupported: true, backup: null,
      current: {
        textureCompression: false, simpleWeaponTextures: false, modelTextureMipmaps: true,
        maxTextureSize: 2, maxVehicleTextureSize: 3, simpleClothingTextures: 1,
        highResPlacedItems: true, bPerfReflections: true, perfSkybox: 1, perfPuddles: 0, water: 0
      }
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
      const desired = graphicsDesired(status, action)
      const next = {
        ...status,
        revision: String(Number(revision) + 1),
        current: { ...status.current, ...Object.fromEntries(keys.map(k => [k, desired?.[k]])) },
        backup: action !== 'restore' ? { savedAt: new Date().toISOString(), values } : status.backup
      }
      states.set(target, next)
      return next
    }
  }
}
