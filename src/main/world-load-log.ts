import path from 'node:path'
import type { GameSession, WorldLoad } from '../shared/game-session'

// Never serialize file paths with the session. Only live loads can trigger a backup.
const observed = new WeakMap<WorldLoad, string>()
export const observedSave = (row: WorldLoad) => observed.get(row)

export const maxWorldLoads = 12

export function validLoads(session: GameSession) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0
  return (session.continueRequested === undefined || typeof session.continueRequested === 'boolean') &&
    (session.continueBlockedExternal === undefined || typeof session.continueBlockedExternal === 'boolean') &&
    (session.loads === undefined || (Array.isArray(session.loads) && session.loads.length <= maxWorldLoads &&
      session.loads.every(row => row && typeof row.entered === 'boolean' && typeof row.saveSeen === 'boolean' &&
        (row.enteredMs === undefined || (row.entered && count(row.enteredMs))) &&
        (row.savedMs === undefined || (row.saveSeen && row.enteredMs !== undefined && count(row.savedMs) && row.savedMs >= row.enteredMs)) &&
        count(row.mods) && (row.seconds === null || Number.isFinite(row.seconds) && row.seconds >= 0) &&
        [row.order, row.target].every(status => ['matched', 'different', 'unknown'].includes(status)))))
}

// Store counts and comparisons only. A WorldDictionary read identifies a save,
// but neither that read nor a loading duration proves that a player entered it.
export class WorldLoadLog {
  private current?: WorldLoad
  private count = 0
  private matches = true
  private partial = false
  private readonly expected?: string
  private readonly session: GameSession

  constructor(session: GameSession, contextPath?: string, private readonly elapsed?: () => number) {
    this.session = session
    if (session.context === 'save' && contextPath && path.isAbsolute(contextPath)) {
      const dir = path.basename(contextPath).toLowerCase() === 'mods.txt' ? path.dirname(contextPath) : contextPath
      this.expected = path.resolve(dir, 'WorldDictionary.bin').toLowerCase()
    }
  }

  reset(partial = false) {
    this.current = undefined
    this.partial = partial
    this.count = 0
    this.matches = true
  }

  line(line: string) {
    const mod = /^LOG\s*:\s*Mod\s+f:\d+>\s*loading (.+)$/.exec(line)
    if (mod) {
      if (this.session.modIds[this.count] !== mod[1].trim()) this.matches = false
      this.count++
      return
    }
    const message = line.replace(/^LOG\s*:\s*(?:General|Lua)\s+f:\d+>\s*/, '')
    if (message === 'PZVAULT_CONTINUE_REQUESTED') this.session.continueRequested = true
    if (this.session.source === 'Frozen' && this.session.context === 'save' &&
        /^LOG\s*:\s*(?:General|Lua)\s+f:\d+>\s*PZVAULT_CONTINUE_EXTERNAL_MOD\s*$/.test(line)) {
      this.session.continueBlockedExternal = true
    }
    if (/^STATE:\s*exit\s+(?:zombie\.gameStates\.)?MainScreenState\s*$/.test(message)) {
      const loads = this.session.loads ??= []
      if (loads.length >= maxWorldLoads) {
        loads.shift()
        const note = '同一进程只显示最近 ' + maxWorldLoads + ' 次载入。'
        if (!this.session.limitations.includes(note)) this.session.limitations.push(note)
      }
      this.current = {
        mods: this.count, seconds: null, entered: false, saveSeen: false, target: 'unknown',
        order: this.partial || !this.count || this.session.context !== 'save' ? 'unknown' :
          this.matches && this.count === this.session.modIds.length ? 'matched' : 'different'
      }
      loads.push(this.current)
      this.count = 0
      this.partial = false
      this.matches = true
      return
    }
    if (!this.current) return
    if (/^STATE:\s*exit\s+(?:zombie\.gameStates\.)?IngameState\s*$/.test(message)) {
      this.current.entered = true
      this.reset()
      return
    }
    const file = /^Loading WorldDictionary:\s*(.+[\\/]WorldDictionary\.bin)\s*$/i.exec(message)?.[1]
    if (file && path.isAbsolute(file)) {
      const folder = path.dirname(path.resolve(file)).toLowerCase()
      const prior = observed.get(this.current)
      observed.set(this.current, (prior === undefined ? !this.current.entered : prior === folder) ? folder : '')
    }
    if (file && this.expected && path.isAbsolute(file)) {
      this.current.target = path.resolve(file).toLowerCase() === this.expected ? 'matched' : 'different'
    }
    const seconds = /^game loading took (\d{1,6}(?:\.\d+)?) seconds\s*$/.exec(message)
    if (seconds) this.current.seconds = Number(seconds[1])
    if (this.current.entered && /^Saving GlobalModData\s*$/.test(message) && !this.current.saveSeen) {
      this.current.saveSeen = true
      const at = this.elapsed?.()
      if (at !== undefined && this.current.enteredMs !== undefined && at >= this.current.enteredMs) this.current.savedMs = at
    }
  }

  entered() {
    if (this.current && !this.current.entered) {
      this.current.entered = true
      if (this.elapsed) this.current.enteredMs = this.elapsed()
    }
  }
}

export function incompleteResume(session: GameSession) {
  return session.continueBlockedExternal ||
    session.continueRequested && !session.loads?.some(load => load.entered && load.target === 'matched')
}
