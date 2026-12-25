import { useEffect, useRef, useState, type RefObject } from 'react'
import { Archive, ArrowLeft, ArrowRight, Boxes, Check, ChevronRight, Database, FolderOpen, HardDrive, LayoutDashboard, Monitor, RefreshCw, ShieldCheck, X } from 'lucide-react'
import type { LauncherSnapshot, SteamInstallation } from '../../shared/types'
import './welcome-guide.css'

const routes = {
  console: { name: '浏览我的世界', icon: LayoutDashboard, intro: '查看现有存档与游戏版本', button: '进入控制台', hint: '在控制台选择世界，可以先检查 MOD 与备份状态，再决定是否启动游戏。' },
  copy: { name: '保留当前版本', icon: Boxes, intro: '把游戏和 MOD 复制到独立目录', button: '查看版本迁移', hint: '在维护工具核对来源、可用空间和复制方式。需要你确认后才会创建副本。' },
  restore: { name: '恢复个人备份', icon: Archive, intro: '检查或导入 .pzbackup 文件', button: '打开个人备份包', hint: '在个人备份包中选择「完整检查备份包」。确认恢复后会创建独立版本，原世界保留。' },
  mods: { name: '整理 MOD', icon: Database, intro: '检查重复来源、依赖和顺序', button: '进入 MOD 中心', hint: '选择要检查的清单。调整时先查看差异，想测试冲突可以先创建试运行副本。' }
}
export type WelcomeRoute = keyof typeof routes
const steps = ['选择任务', '检查环境', '存档保护']

type Props = {
  dialogRef: RefObject<HTMLElement | null>
  snapshot: LauncherSnapshot | null
  steam: SteamInstallation | null
  registered: number
  initial: boolean
  failure: string
  locked: boolean
  refresh: (pick: boolean) => Promise<void>
  finish: (route?: WelcomeRoute, protection?: boolean) => void
}

function Landscape() {
  return <svg viewBox="0 0 216 212" className="wg-scene" aria-hidden="true">
    <defs>
      <pattern id="wg-contours" patternUnits="userSpaceOnUse" width="22" height="22"><path d="M0 22V0H22" fill="none" stroke="currentColor" strokeWidth="0.6" /></pattern>
      <path id="wg-pine" d="M0 0L-5 12H-3L-8 21H-5L-11 32H-2V39H2V32H11L5 21H8L3 12H5Z" />
    </defs>
    <rect width="216" height="212" fill="url(#wg-contours)" opacity=".25"/>
    <circle cx="145" cy="72" r="36" fill="currentColor" opacity=".63"/>
    <path d="M0 83L33 71L54 88L85 76L114 98L156 82L191 101L216 83V212H0Z" fill="var(--wg-ground)"/>
    <g fill="currentColor" opacity=".24">
      {Array.from({ length: 18 }, (_, i) => <use key={i} href="#wg-pine" transform={'translate(' + i*13 + ' ' + (86 + i*13%17) + ') scale(' + (0.55 + i*7%8/10) + ')'}/>)}
      <path d="M0 118L53 113L132 135L216 121V212H0Z" />
    </g>
    <g fill="var(--wg-ink)">
      <path d="M0 130L78 145L94 141L94 122L85 124L112 102L128 113V102H134V117L144 125H136V139L216 127V212H0Z" />
      {[[7,53,2.5],[43,90,1.6],[62,115,1],[176,105,1.2],[207,55,2.35]].map(([x,y,s]) => <use key={x} href="#wg-pine" transform={'translate('+x+' '+y+') scale('+s+')'}/>)}
    </g>
    <path d="M104 124h5v8h-5zm8 0h5v8h-5z" fill="currentColor"/>
    <path d="M126 141Q70 153 123 169T104 213H55Q172 189 111 175T126 141" fill="currentColor" opacity=".3"/>
  </svg>
}

export function WelcomeGuide({ dialogRef, snapshot, steam, registered, initial, failure, locked, refresh, finish }: Props) {
  const [step, change] = useState(0)
  const [route, choose] = useState<WelcomeRoute>('console')
  const [protection, protect] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const info = routes[route]
  const needsLibrary = route === 'copy' || route === 'restore'
  const missing = needsLibrary && !snapshot?.managerRoot
  const blocked = busy || (step > 0 && missing) || (step > 0 && !snapshot && route !== 'console')
  useEffect(() => { heading.current?.focus() }, [step])
  async function check(pick: boolean) {
    if (busy || locked) return
    setBusy(true); setError('')
    try { await refresh(pick) }
    catch (e) { setError(e instanceof Error ? e.message : '环境读取失败，请稍后重试。') }
    finally { setBusy(false) }
  }
  return <div className="onboarding-backdrop">
    <section className="welcome-guide" ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="wg-title" tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); if (!busy) finish() }
      }}>
      <aside>
        <div className="wg-brand">ZOMBOID VAULT</div>
        <ol>{steps.map((title, i) => <li key={title} aria-current={step === i ? 'step' : undefined} className={i < step ? 'done' : ''}>
          <span>{i < step ? <Check size={16}/> : i + 1}</span>{title}</li>)}</ol>
        <Landscape/>
      </aside>
      <div className="wg-main">
        <header><span>首次使用引导 · {step + 1} / 3</span><button type="button" className="icon-button" data-welcome-skip disabled={busy} onClick={() => finish()} aria-label="跳过引导，保留已有偏好"><X/></button></header>
        <div className="wg-body" data-welcome-step={step + 1} key={step}>
          <h2 id="wg-title" tabIndex={-1} ref={heading} data-autofocus>{['你想先做什么？', '确认游戏与版本库', '迁移前多留一份备份'][step]}</h2>
          {step === 0 && <>
            <p>选一个起点。引导结束后，你仍可以使用全部功能。</p>
            <div className="wg-options" role="group" aria-label="开始任务">
              {(Object.keys(routes) as WelcomeRoute[]).map(key => {
                const { name, icon: Icon, intro } = routes[key]
                return <button type="button" key={key} data-welcome-route={key} aria-pressed={route === key} onClick={() => choose(key)}>
                  <Icon/><b>{name}</b><small>{intro}</small>{route === key && <Check className="wg-selected"/>}
                </button>
              })}
            </div>
          </>}
          {step === 1 && <>
            <p>{needsLibrary ? '请先连接一个版本库，用来保存独立副本。' : '可以稍后在设置中选择版本库。'} 检查环境不会启动游戏。</p>
            <div className="wg-status"><Monitor/><div><b>{steam?.detected ? 'Steam 原版 · ' + (steam.fullVersion || steam.version || '已识别') : steam ? '未检测到 Steam 原版' : '尚未获取游戏位置'}</b>
              <small>{steam?.gamePath || steam?.issue || '从原版复制前，请确认已通过 Steam 安装游戏。'}</small></div></div>
            <div className="wg-status"><HardDrive/><div><b>{snapshot?.managerRoot ? '已连接版本库 · ' + registered + ' 个受管版本' : '尚未连接版本库'}</b>
              <small>{snapshot?.managerRoot || '选择空文件夹或已有版本库，建议用纯英文路径，避开游戏与存档目录。'}</small></div></div>
            {needsLibrary && snapshot?.managerRoot && /[^\x20-\x7e]/.test(snapshot.managerRoot) &&
              <small role="status">路径含非 ASCII 字符。恢复个人备份或创建独立游戏缓存前，请改用纯英文路径。</small>}
            <div className="wg-tools">
              <button className="secondary-button" data-welcome-root disabled={busy || locked || (!snapshot && !failure)} onClick={() => void check(true)}><FolderOpen/>{snapshot?.managerRoot ? '更换版本库' : '选择版本库'}</button>
              <button className="wg-link" data-welcome-refresh disabled={busy || locked} onClick={() => void check(false)}><RefreshCw size={15}/>{busy ? '正在核对' : '重新检测'}</button>
            </div>
            <small>选定文件夹会立即保存位置，并按需创建版本与日志目录。</small>
            {route === 'copy' && steam && !steam.detected && registered === 0 && <small>还没有可复制的来源。可以先查看迁移页面，或返回选择恢复备份。</small>}
            {(error || failure || locked) && <p role="alert">{error || failure || '有任务正在执行，请等待任务完成。'}</p>}
          </>}
          {step === 2 && <>
            <p>先备份原来的存档、数据库和配置，再迁移版本。快照会额外占用磁盘空间。</p>
            <label className="wg-protection"><ShieldCheck/><span><b>迁移前创建安全快照</b><small>建议开启。可随时在设置中调整。</small></span>
              <input type="checkbox" data-welcome-protection checked={protection} onChange={e => protect(e.target.checked)}/></label>
            <div className="wg-summary"><b>下一步 · {info.name}</b><p>{info.hint}</p></div>
            <small>完成引导只会保存快照偏好并打开相应页面。</small>
          </>}
        </div>
        <footer className="onboarding-actions">
          {step > 0 ? <button className="wg-link" data-welcome-back disabled={busy} onClick={() => change(step - 1)}><ArrowLeft size={16}/>上一步</button>
            : <button className="wg-link" onClick={() => finish()}>跳过，以后从帮助打开</button>}
          <button className="primary-button" data-welcome-next disabled={blocked} onClick={() => step === 2 ? finish(route, protection) : change(step + 1)}>
            {step === 2 ? <>{info.button}<ArrowRight/></> : <>下一步<ChevronRight/></>}
          </button>
        </footer>
      </div>
    </section>
  </div>
}
