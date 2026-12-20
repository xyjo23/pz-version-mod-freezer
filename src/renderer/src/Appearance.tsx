import { Check, Palette } from 'lucide-react'
import { useLayoutEffect, useState, useSyncExternalStore } from 'react'

import { appearanceKey, legacyMotionKey, readAppearance, resolveAppearance, type Appearance } from './appearance-model'
import './appearance.css'

const themes = { dark: '深色', light: '浅色', system: '跟随系统' } as const
const motions = { system: '跟随系统', reduced: '减少', off: '关闭' } as const

function useSystemPreference(query: string) {
  const [watch] = useState(() => {
    const media = window.matchMedia(query)
    return {
      subscribe: (update: () => void) => {
        media.addEventListener('change', update)
        return () => media.removeEventListener('change', update)
      },
      read: () => media.matches
    }
  })
  return useSyncExternalStore(watch.subscribe, watch.read)
}

function initialPreferences() {
  try {
    return readAppearance(window.localStorage.getItem(appearanceKey), window.localStorage.getItem(legacyMotionKey))
  } catch {
    return readAppearance(null, null)
  }
}

export function useAppearance() {
  const [preferences, setPreferences] = useState(initialPreferences)
  const [unsaved, setUnsaved] = useState(false)
  const systemDark = useSystemPreference('(prefers-color-scheme: dark)')
  const systemReduced = useSystemPreference('(prefers-reduced-motion: reduce)')
  const { theme, motion, density } = resolveAppearance(preferences, systemDark, systemReduced)

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    root.dataset.motion = motion
    root.dataset.density = density
  }, [theme, motion, density])

  function change(patch: Partial<Appearance>) {
    const next = { ...preferences, ...patch }
    setPreferences(next)
    try {
      window.localStorage.setItem(appearanceKey, JSON.stringify(next))
      setUnsaved(false)
    } catch {
      setUnsaved(true)
    }
  }
  return { preferences, change, motionEnabled: motion === 'full', motion, theme, unsaved }
}

export function AppearanceSettings({ preferences, change, theme, motion, unsaved }: ReturnType<typeof useAppearance>) {
  const motionHint = motion === 'full' ? '启用转场和环境光效，系统要求减少动态效果时自动跟随。'
    : motion === 'off' ? '停止界面动画、平滑滚动和过渡效果。'
    : (preferences.motion === 'system' ? '系统已要求减少动态效果。' : '') + '只保留短暂的颜色反馈。'
  return <section className="settings-panel appearance-panel enter delay-1" aria-labelledby="appearance-title">
    <div className="settings-heading">
      <div className="settings-icon"><Palette /></div>
      <div><h2 id="appearance-title">外观与动效</h2><p role="status">{unsaved
        ? '本机无法保存设置，本次更改仅在当前窗口生效。'
        : '更改即时生效，偏好保存在本机。'}</p></div>
    </div>
    <fieldset className="appearance-themes">
      <legend>窗口主题</legend>
      <div className="appearance-picks">
        {(Object.keys(themes) as Array<keyof typeof themes>).map(value =>
          <label key={value}>
            <input type="radio" name="theme" value={value} checked={preferences.theme === value}
              onChange={() => change({ theme: value })} />
            <span aria-hidden="true" className={'theme-swatch swatch-' + value} />
            <span>{themes[value]}{value === 'system' && preferences.theme === 'system' && <small> · {themes[theme]}</small>}</span>
            <Check aria-hidden="true" />
          </label>)}
      </div>
    </fieldset>
    <button className={'setting-row' + (preferences.compact ? ' enabled' : '')} role="switch"
      data-appearance="compact" aria-checked={preferences.compact} onClick={() => change({ compact: !preferences.compact })}>
      <div><b>紧凑模式</b><span>缩小导航、面板和列表的间距，保留正文字号。</span></div>
      <span className="toggle" aria-hidden="true"><i /></span>
    </button>
    <div className="appearance-motion">
      <div><b id="motion-label">动态效果</b><p role="status">{motionHint}</p></div>
      <div className="appearance-picks" role="radiogroup" aria-labelledby="motion-label">
        {(Object.keys(motions) as Array<keyof typeof motions>).map(value =>
          <label key={value}>
            <input type="radio" name="motion" value={value} checked={preferences.motion === value}
              onChange={() => change({ motion: value })} />{motions[value]}
          </label>)}
      </div>
    </div>
  </section>
}
