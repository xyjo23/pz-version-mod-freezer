import { settingsStore } from './preferences'
import { Download, FlaskConical, Puzzle, RefreshCw, ShieldCheck, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Release } from '../../shared/launcher-update'
import { version as currentVersion } from '../../../package.json'
import { AgentWorkspace } from './AgentWorkspace'

const explain = (error: unknown) => String(error instanceof Error ? error.message : error)
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function useUpdates() {
  const [release, setRelease] = useState<Release>()
  const [automatic, setAutomatic] = useState(() => settingsStore.getItem('vault-auto-update') === 'true')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const waiting = useRef(false)
  const schedule = useRef<AbortController | null>(null)
  const run = async (action: 'check' | 'download' | 'install' | 'automatic') => {
    const automaticCheck = action === 'automatic' ? schedule.current?.signal : undefined
    if (waiting.current || automaticCheck?.aborted) return
    waiting.current = true
    setMessage('')
    try {
      if (action === 'install' && release) {
        setBusy('正在复核版本和安装文件…')
        if (await window.vault.updates.install(release.version)) {
          setMessage(release.portable ? '已打开更新文件所在位置。关闭启动器后，可单独使用新的便携版。' : '已打开安装程序，启动器即将退出。')
        }
        return
      }
      setBusy('正在核对稳定版…')
      let next = await window.vault.updates.check()
      setRelease(next)
      if (automaticCheck?.aborted) return
      if (action === 'download' && (release?.version !== next.version || release.sha256 !== next.sha256)) {
        setMessage('稳定版发生变化，请重新核对。')
        return
      }
      if (action !== 'check' && next.available && !next.ready) {
        setBusy('正在下载并核对 SHA-256，可在任务中心查看进度…')
        next = await window.vault.updates.download(next.version)
        setRelease(next)
      }
    } catch (error) {
      setRelease(previous => previous?.ready ? undefined : previous)
      setMessage(explain(error))
    }
    finally { waiting.current = false; setBusy('') }
  }
  useEffect(() => {
    if (!automatic) return
    const controller = new AbortController()
    schedule.current = controller
    const start = window.setTimeout(() => void run('automatic'), 300)
    const interval = window.setInterval(() => void run('automatic'), 24 * 3600_000)
    return () => { controller.abort(); window.clearTimeout(start); window.clearInterval(interval) }
  }, [automatic])
  return { automatic, release, busy, message, run, toggle: () => {
    settingsStore.setItem('vault-auto-update', String(!automatic))
    if (automatic) schedule.current?.abort()
    setAutomatic(!automatic)
  } }
}

function Preference({ label, hint, value, toggle, name }: { label: string; hint: string; value: boolean; toggle(): void; name: string }) {
  return <button className={'setting-row ' + (value ? 'enabled' : '')} role="switch" aria-checked={value} data-option={name} onClick={toggle}>
    <div><b>{label}</b><span>{hint}</span></div><span className="toggle" aria-hidden="true"><i /></span>
  </button>
}

export function LauncherTools({ target, label, quick, toggleQuick, overlay, toggleOverlay, secondary, toggleSecondary, updates, openZombieBuddy }: {
  openZombieBuddy(): void
  secondary: boolean; toggleSecondary(): void
  target: string; label: string; quick: boolean; toggleQuick(): void; overlay: boolean; toggleOverlay(): void; updates: ReturnType<typeof useUpdates>
}) {
  const [showAgents, setShowAgents] = useState(false)
  const [error, setError] = useState('')
  const { release, busy, message, run } = updates
  return <>
    <section className="settings-panel enter exp-panel">
      <div className="settings-heading"><div className="settings-icon amber"><FlaskConical /></div><div><h2>实验功能</h2><p>按需开启。启用前请核对当前版本和来源。</p></div></div>
      <Preference label="极速启动" hint="点击启动后，无风险项时自动进入复检和启动。出现警告、插件或待验证项时仍需手动确认。"
        name="quick" value={quick} toggle={toggleQuick} />
      <Preference label="游戏会话浮窗" hint="在屏幕右上角显示阶段和计时，不接收鼠标。独占全屏可能遮挡浮窗，可改用无边框模式或副屏。"
        name="overlay" value={overlay} toggle={toggleOverlay} />
      <Preference label="浮窗优先显示在副屏" hint="使用第一块非主屏幕。未连接副屏时自动回到主屏幕。"
        name="overlay-secondary" value={secondary} toggle={toggleSecondary} />
      <div className="tc-actions"><button data-experiment="preview" onClick={() => {
        setError('')
        void window.vault.overlay.preview().catch(e => setError(explain(e)))
      }}><Zap />预览浮窗 5 秒</button>
        <button data-experiment="zombiebuddy" onClick={openZombieBuddy}><Puzzle />管理 ZombieBuddy</button>
        <button data-experiment="agents" aria-expanded={showAgents} onClick={() => setShowAgents(!showAgents)}><FlaskConical />{showAgents ? '收起插件管理' : '管理 Java Agent'}</button></div>
      {error && <p role="alert">{error}</p>}
      {showAgents && <AgentWorkspace key={target} target={target} label={label} />}
    </section>
    <section className="settings-panel enter exp-panel" data-workspace="updates">
      <div className="settings-heading"><div className="settings-icon"><RefreshCw /></div><div><h2>启动器更新</h2><p>当前版本 {currentVersion} · 项目 GitHub 发布页 · 稳定通道</p></div></div>
      <Preference name="auto-update" value={updates.automatic} toggle={updates.toggle} label="自动检查并下载稳定版"
        hint="启用时、启动后和每 24 小时检查一次。关闭后不再自动开始下载，已开始的下载会继续。校验通过后等待你确认安装。便携版保留原文件。" />
      {release && <div className="exp-status">
        <b>{release.ready ? '已校验' : release.available ? '发现新版本' : '当前无需更新'} · 稳定版 {release.version}</b>
        <p>上次检查 {new Date(release.checkedAt).toLocaleString('zh-CN', { hour12: false })}</p>
        {release.sha256 && <code>{release.name}<br />SHA-256　{release.sha256}</code>}
      </div>}
      <div className="tc-actions"><button data-update="check" disabled={!!busy} onClick={() => void run('check')}><RefreshCw />检查更新</button>
        {release?.available && !release.ready && <button data-update="download" disabled={!!busy} onClick={() => void run('download')}><Download />下载并校验</button>}
        {release?.ready && <button data-update="install" disabled={!!busy} onClick={() => void run('install')}><ShieldCheck />{release.portable ? '显示便携版文件' : '确认并安装'}</button>}
      </div>
      {(busy || message) && <p role="status">{busy || message}</p>}
    </section>
  </>
}
