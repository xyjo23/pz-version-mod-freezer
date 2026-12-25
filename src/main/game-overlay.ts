import { BrowserWindow, screen } from 'electron'
import { overlayLayout, needsOverlayMove } from './overlay-layout'
import { liveSession } from './game-session'
import { liveVramWarning, sustainedVramMs } from '../shared/vram'

// A click-through desktop window. No access to game memory, input or graphics APIs.
export function createGameOverlay(sessionNow = liveSession) {
  let enabled = false
  let preferSecondary = false
  let previewId = 0
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let window: BrowserWindow | null = null
  let previous = ''
  let timer: ReturnType<typeof setInterval> | undefined
  function clearPreview() {
    clearTimeout(previewTimer)
    previewTimer = undefined
    previewId = 0
  }
  function hide() {
    if (window && !window.isDestroyed()) window.destroy()
    window = null
    previous = ''
  }
  function tick() {
    const session = enabled ? sessionNow() : undefined
    if (session) clearPreview()
    const preview = !session && !!previewId
    if (!session && !preview) {
      hide()
      if (!enabled && timer) { clearInterval(timer); timer = undefined }
      return
    }
    const stage = !session ? '浮窗预览' : session.worldSeen ? '已进入世界' : session.menuSeen ? '已到达菜单' :
      session.status === 'starting' ? '正在启动' : '游戏运行中'
    const primary = screen.getPrimaryDisplay()
    const layout = overlayLayout(primary, screen.getAllDisplays(), preferSecondary)
    if (!layout) { clearPreview(); hide(); return }
    const { bounds } = layout
    if (window && !window.isDestroyed() && needsOverlayMove(window.getBounds(), bounds)) window.setBounds(bounds)
    const warning = liveVramWarning(session?.vram)
      ? (session?.vram?.pressure?.currentMs ?? 0) >= sustainedVramMs ? '整卡持续紧张' : '整卡显存紧张'
      : ''
    const key = [stage, session?.id, previewId, warning].join('/')
    if (window && !window.isDestroyed() && previous === key) {
      // Windows can clear topmost when an inactive window is first shown,
      // or on a display mode transition. Restore it without stealing focus.
      if (window.isVisible() && !window.isAlwaysOnTop()) window.setAlwaysOnTop(true, 'pop-up-menu')
      return
    }
    if (!window || window.isDestroyed()) {
      window = new BrowserWindow({
        ...bounds, frame: false, focusable: false, show: false,
        alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false, backgroundColor: '#111913', opacity: 0.94,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
      })
      window.setIgnoreMouseEvents(true)
      window.setAlwaysOnTop(true, 'pop-up-menu')
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      window.webContents.on('will-navigate', event => event.preventDefault())
    }
    const start = session ? Date.parse(session.startedAt) : Date.now() - 625000
    const markup = '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">' +
      '<style>body{margin:0;color:#e2ebdc;display:flex;align-items:center;justify-content:space-between;border-left:3px solid #b8eb59;height:54px;padding:0 16px;font:600 13px system-ui}small{display:block;color:#acbeac;font:10px system-ui;letter-spacing:2px}b{font:600 16px monospace;color:#c4f282}</style>' +
      '<div>' + (warning ? '<small style="color:#ffc872">' + warning + '</small>' : '<small>PZ VAULT</small>') +
      stage + '</div><b></b><script>function update(){const n=Math.max(0,Math.floor((Date.now()-' + start +
      ')/1000));document.querySelector("b").textContent=[Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(i=>String(i).padStart(2,"0")).join(":")}update();setInterval(update,1000)</script>'
    const current = window
    previous = key
    void current.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(markup)).then(() => {
      if (window !== current || previous !== key || current.isDestroyed()) return
      // Windows can adjust bounds after crossing a monitor DPI boundary.
      if (needsOverlayMove(current.getBounds(), bounds)) current.setBounds(bounds)
      current.showInactive()
      if (!current.isAlwaysOnTop()) current.setAlwaysOnTop(true, 'pop-up-menu')
      current.moveTop()
      // Start the five seconds only once the preview is ready to display.
      if (preview) previewTimer = setTimeout(() => { clearPreview(); tick() }, 5000)
    }).catch(() => {
      if (window === current && previous === key) {
        clearPreview()
        hide()
      }
    })
  }
  const start = () => {
    timer ??= setInterval(tick, 1000)
    tick()
  }
  return {
    configure(value: boolean, secondary = false) {
      enabled = value === true
      preferSecondary = secondary === true
      clearPreview()
      start()
    },
    preview() {
      clearTimeout(previewTimer)
      previewId++
      start()
    },
    dispose() {
      clearPreview()
      if (timer) clearInterval(timer)
      timer = undefined
      hide()
    }
  }
}
