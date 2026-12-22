export const themes = { dark: '深色', light: '浅色', linen: '暖纸', ocean: '深海', system: '跟随系统' } as const
export type Theme = keyof typeof themes
export type Motion = 'system' | 'reduced' | 'off'
export type Appearance = { theme: Theme; motion: Motion; compact: boolean }

export const appearanceKey = 'pz-vault-appearance-v1'
export const legacyMotionKey = 'pz-vault-motion-enabled'

export function readAppearance(raw: string | null, legacyMotion: string | null): Appearance {
  let saved: Partial<Appearance> | undefined
  try {
    saved = raw ? JSON.parse(raw) : undefined
  } catch { /* A damaged preference must not prevent startup. */ }
  const theme = saved?.theme
  const motion = saved?.motion
  return {
    theme: typeof theme === 'string' && Object.hasOwn(themes, theme) ? theme : 'dark',
    motion: motion === 'system' || motion === 'off' || motion === 'reduced'
      ? motion
      : legacyMotion === 'false' ? 'off' : 'system',
    compact: saved?.compact === true
  }
}

export function resolveAppearance(preferences: Appearance, systemDark: boolean, systemReduced: boolean) {
  const { theme, motion, compact } = preferences
  return {
    theme: theme === 'system' ? (systemDark ? 'dark' : 'light') : theme,
    motion: motion === 'system' ? (systemReduced ? 'reduced' : 'full') : motion,
    density: compact ? 'compact' : 'comfortable'
  } as const
}
