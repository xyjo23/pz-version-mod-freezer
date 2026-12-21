import { ArrowDownToLine, ArrowLeftRight, ArrowUpCircle, Boxes, CircleAlert, Database, Fingerprint, LoaderCircle, PackageCheck, Power, Puzzle, RefreshCw, ShieldCheck, Trash2, Wrench } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FreezeVersionSummary } from '../../shared/types'
import type { ZombieAction, ZombieChoice, ZombiePreview, ZombieSource, ZombieStatus } from '../../shared/zombiebuddy'
import './zombiebuddy.css'

type Props = {
  target: string
  label: string
  versions: FreezeVersionSummary[]
  switching: boolean
  activate(id: string): Promise<void>
  changed(): Promise<void>
  prepareVersion(): void
  openVersions(): void
  openMods(): void
  center?: {
    status?: ZombieStatus
    changed(status: ZombieStatus): void
    lock(busy: boolean): void
  }
}

const actions = {
  install: ['一键安装', '信任并安装', ArrowDownToLine],
  adopt: ['接管已有安装', '信任并接管', PackageCheck],
  repair: ['修复当前版本', '信任并修复', Wrench],
  update: ['更新', '信任并更新', ArrowUpCircle],
  switch: ['切换版本', '信任并切换', ArrowLeftRight],
  enable: ['启用', '信任并启用', Power],
  disable: ['停用', '确认停用', Power],
  remove: ['卸载', '确认卸载', Trash2]
} as const

const sources: Record<ZombieSource, string> = { cache: '本版缓存', workshop: '本机工坊', library: '本地版本库', official: '官方在线包' }
const states = { absent: '未安装', manual: '已手动安装', damaged: '需要修复', installed: '已安装', blocked: '存在冲突' }
const rootKey = (root: string) => root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const explain = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function Fingerprints({ choice }: { choice: ZombieChoice }) {
  return <details className="zb-hashes">
    <summary><Fingerprint />文件指纹 · SHA-256</summary>
    <code>ZombieBuddy.jar　{choice.jar}</code><code>zbNative.dll　{choice.dll}</code>
  </details>
}

function InstallControls({ status, busy, preview }: {
  status: ZombieStatus
  busy: boolean
  preview(action: ZombieAction, choice?: ZombieChoice): void
}) {
  const [selection, setSelection] = useState('')
  const { state, enabled, choices, version } = status
  const current = choices.filter(row => row.version === version)
  const options = state === 'manual' || state === 'damaged' ? current : choices
  const recommended = options.find(row => row.id === status.recommended)
  const selected = options.find(row => row.id === selection) ?? recommended ?? options[0]
  const different = !!selected && !!version && selected.version !== version
  const newer = different && selected.version.localeCompare(version, 'en', { numeric: true }) > 0
  const repairSource = selected?.version === version ? selected : current[0]

  function button(action: ZombieAction, primary: boolean, choice?: ZombieChoice) {
    const [title, , Icon] = actions[action]
    return <button className={primary ? 'primary-button' : 'secondary-button'} data-zb={action}
      disabled={busy} onClick={() => preview(action, choice)}>
      <Icon />{title}{choice ? ' ' + choice.version : action === 'enable' && different ? ' ' + version : ''}
    </button>
  }

  if (state === 'blocked') return null
  return <>
    {enabled ? <p>{newer && '有新版本 ' + selected.version + ' 可用。'}请先停用加载器，再更新、切换版本、修复或卸载。</p> : selected ? <>
      <div className="zb-source">
        <label>安装版本与来源
          <select data-zb="source" value={selected.id} disabled={busy} onChange={event => setSelection(event.target.value)}>
            {options.map(row => <option key={row.id} value={row.id} data-version={row.version} data-source={row.source}>
              {row.version} · {sources[row.source]}{row.id === status.recommended ? ' · 推荐' : ''}{row.version === version ? ' · 当前版' : ''}
            </option>)}
          </select>
        </label>
        <div className="zb-origin">
          <strong>{selected.source === 'official' ? '确认后联网下载' : '使用本地文件'}</strong>
          <p>{selected.label}</p>
        </div>
      </div>
      <Fingerprints choice={selected} />
    </> : <p className="zb-warning">{version ? '没有可用于当前版本的匹配来源。' : '未发现可用的安装来源。'}请核对支持版本与本机缓存后重新检查。</p>}
    <div className="zb-actions">
      {enabled ? button('disable', true) : <>
        {state === 'absent' && selected && button('install', true, selected)}
        {state === 'manual' && selected && button('adopt', true, selected)}
        {state === 'installed' && different && button(newer ? 'update' : 'switch', true, selected)}
        {state === 'installed' && button('enable', !different)}
        {(state === 'installed' || state === 'damaged') && <>
          {repairSource && button('repair', state === 'damaged', repairSource)}
          {button('remove', false)}
        </>}
      </>}
    </div>
    {state === 'installed' && !enabled && <p>若配套 MOD 仍在启用清单中，游戏可能提示“未安装”。在这里启用加载器即可，无需重复安装。</p>}
  </>
}

function Review({ plan, cancel, confirm, busy }: { plan: ZombiePreview; cancel(): void; confirm(): void; busy: boolean }) {
  const panel = useRef<HTMLDivElement>(null)
  const [title, confirmLabel, Icon] = actions[plan.action]
  const trust = plan.action !== 'remove' && plan.action !== 'disable'
  useEffect(() => { panel.current?.focus() }, [])
  return <div className="zb-review" data-zb="preview" data-action={plan.action} tabIndex={-1} ref={panel}>
    <h3><Icon />{title} {plan.version} · 操作预览</h3>
    <code>{plan.game}</code>
    {plan.source && <>
      <p>{plan.source.label}{plan.source.source === 'official' && ' · 确认后联网下载'}</p>
      <Fingerprints choice={plan.source} />
    </>}
    <ol>{plan.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
    {plan.warnings.map((warning, i) => <p className="zb-warning" key={i}>{warning}</p>)}
    {trust && <p className="zb-warning">启用后，游戏会执行第三方 Java 和原生代码，可访问游戏目录以外的文件。请仅在信任来源时继续。</p>}
    {plan.action === 'remove' && <p>保留 MOD 缓存和工坊订阅。</p>}
    <div className="zb-actions">
      <button className="secondary-button" data-zb="cancel" disabled={busy} onClick={cancel}>取消</button>
      <button className="primary-button" data-zb="confirm" disabled={busy} onClick={confirm}>
        {busy ? <LoaderCircle className="spin" /> : trust ? <ShieldCheck /> : <Icon />}{busy ? '正在执行…' : confirmLabel}
      </button>
    </div>
  </div>
}

export function loaderTargets(versions: FreezeVersionSummary[], target: string) {
  const managed = versions.filter(row => row.origin === 'Managed' && row.isHealthy && row.shareInstallStatus !== 'Quarantined'
    && (row.storageMode === 'FullCopy' || row.storageMode === 'Deduplicated'))
  const active = managed.find(row => row.isActive && rootKey(row.freezeRoot) === rootKey(target))
  return { managed, active }
}

export function LoaderTarget({ target, label, versions, switching, activate, openVersions }:
  Pick<Props, 'target' | 'label' | 'versions' | 'switching' | 'activate' | 'openVersions'>) {
  const { managed, active } = loaderTargets(versions, target)
  return <section className="zb-target">
    <label htmlFor="zb-target"><Boxes />切换当前游戏版本</label>
    <select id="zb-target" aria-label="切换当前游戏版本" data-zb="target" title={label} value={active?.id ?? ''}
      disabled={switching || !managed.length} onChange={event => { if (event.target.value) void activate(event.target.value) }}>
      {!active && <option value="" disabled>{label}</option>}
      {managed.map(row => <option key={row.id} value={row.id}>{row.version} · {row.name}</option>)}
    </select>
    <button className="secondary-button" disabled={switching} onClick={openVersions}>版本管理</button>
  </section>
}

export function ZombieBuddyWorkspace({ target, label, versions, switching, activate, changed, prepareVersion, openVersions, openMods, center }: Props) {
  const [status, setStatus] = useState<ZombieStatus | undefined>(center?.status)
  const [plan, setPlan] = useState<ZombiePreview>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const locked = useRef(false)
  const { managed, active } = loaderTargets(versions, target)
  const disabled = switching || !!busy
  const available = !!active

  async function run(task: string, operation: () => Promise<void>) {
    if (locked.current || switching) return
    locked.current = true
    setBusy(task)
    setMessage('')
    setError('')
    try {
      await operation()
    } catch (e) {
      setError(explain(e))
    } finally {
      setBusy('')
      locked.current = false
    }
  }

  async function inspect() {
    setPlan(undefined)
    setStatus(undefined)
    const next = await window.vault.zombieBuddy.inspect(target)
    setStatus(next)
    center?.changed(next)
  }
  useEffect(() => { center?.lock(!!busy || !!plan) }, [busy, plan])
  useEffect(() => {
    if (!available || switching || center) return
    const timer = window.setTimeout(() => void run('正在核对安装与来源', inspect), 0)
    return () => window.clearTimeout(timer)
  }, [target, available, switching])

  function preview(action: ZombieAction, choice?: ZombieChoice) {
    void run('正在核对操作', async () => setPlan(await window.vault.zombieBuddy.preview(target, action, choice?.id)))
  }

  function confirm() {
    if (!plan) return
    void run('正在执行并复核', async () => {
      const errors: string[] = []
      try {
        setMessage(await window.vault.zombieBuddy.apply(target, plan.token, true))
      } catch (e) {
        errors.push(explain(e))
      }
      const checks = await Promise.allSettled([inspect(), changed()])
      for (const check of checks) if (check.status === 'rejected') errors.push('重新检查失败。' + explain(check.reason))
      setError(errors.join('　'))
    })
  }

  return <div className="zb-workspace" data-workspace="zombiebuddy" aria-busy={disabled}>
    {!center && <><section className="page-heading enter">
      <div><span className="eyebrow">NATIVE LOADER · WINDOWS X64</span><h1>ZombieBuddy</h1>
        <p>按游戏版本独立管理。安装后默认停用，不更改 Steam 订阅或存档。</p>
      </div>
      <button data-zb="refresh" className="secondary-button" disabled={!available || disabled || !!plan} onClick={() => void run('正在核对安装与来源', inspect)}>
        <RefreshCw className={busy ? 'spin' : ''} />重新检查
      </button>
    </section>
    <LoaderTarget target={target} label={label} versions={versions} switching={disabled || !!plan} activate={activate} openVersions={openVersions} /></>}
    {!available && !switching && <section className="zb-panel">
      <h2><Boxes />请选择受管游戏副本</h2>
      <p>{managed.length ? '从上方列表切换当前游戏版本。' : '请先通过维护工具制作完整或去重副本。'}Steam 原版、引用版和外部版本无法在这里安装加载器。</p>
      {!managed.length && <div className="zb-actions"><button className="primary-button" data-zb="prepare" onClick={prepareVersion}><Boxes />前往创建冻结版</button></div>}
    </section>}
    {disabled && <p role="status" className="zb-feedback"><LoaderCircle className="spin" />{switching ? '正在切换游戏版本' : busy}…</p>}
    {error && <p role="alert" className="zb-feedback zb-error"><CircleAlert />{error}</p>}
    {message && <p role="status" className="zb-feedback zb-success" data-zb="result"><PackageCheck />{message}</p>}
    {available && status && <section className="zb-panel" data-zb="status" data-state={status.state} data-enabled={status.enabled}>
      <header>
        <div className="zb-emblem"><Puzzle /></div>
        <div><h2>{states[status.state]} {status.version}
          {(status.state === 'installed' || status.state === 'damaged') && <span>{status.enabled ? '已启用' : '已停用'}</span>}
        </h2><code>{status.game}</code></div>
      </header>
      {status.notes.map((note, i) => <p key={i} className="zb-note">{note}</p>)}
      {plan ? <Review plan={plan} busy={disabled} cancel={() => setPlan(undefined)} confirm={confirm} /> :
        <InstallControls status={status} busy={disabled} preview={preview} />}
    </section>}
    {available && status && <section className="zb-meta">
      <div><h3><ShieldCheck />支持的加载器版本</h3><p>{status.supported.join(' · ') || '暂无匹配版本'}</p></div>
      <div><h3><Database />本版 MOD 缓存 · 启用清单需单独核对</h3><code>{status.cache}</code></div>
      <button className="secondary-button" disabled={disabled || !!plan} onClick={openMods}>打开 MOD 中心</button>
    </section>}
  </div>
}
