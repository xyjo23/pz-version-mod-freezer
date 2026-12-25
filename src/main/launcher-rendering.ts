import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJsonIfChanged } from './safe-write'

// Electron can change its hardware acceleration setting only before ready.
// A malformed preference must never prevent the launcher from opening.
export function launcherRendering(base: string, disableAcceleration: () => void, ready: boolean) {
  const file = join(base, 'launcher-rendering.json')
  const read = () => {
    let stat
    try { stat = lstatSync(file) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw e
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) throw new Error('启动器画面配置文件异常。')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (saved?.schema !== 1 || typeof saved.software !== 'boolean') throw new Error('无法识别启动器画面配置。')
    return saved.software as boolean
  }
  let active = false
  try {
    if (!ready && read()) {
      disableAcceleration()
      active = true
    }
  } catch { /* Keep default rendering and expose the error on inspection. */ }
  return {
    // Only act on the active rendering mode, never a pending restart.
    minimizeAfterLaunch: (ok: boolean, watching: boolean) => ok && watching && active,
    inspect: () => ({ active, next: read() }),
    async set(software: boolean) {
      if (typeof software !== 'boolean') throw new Error('无效的渲染选项。')
      if (software !== read()) await atomicWriteJsonIfChanged(file, { schema: 1, software })
      return { active, next: read() }
    }
  }
}
