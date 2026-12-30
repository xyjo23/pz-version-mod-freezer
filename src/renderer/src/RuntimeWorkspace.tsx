import { AlertTriangle, CheckCircle2, Cpu, FlaskConical, History, MemoryStick, Puzzle, RefreshCw, RotateCcw, Save } from 'lucide-react'
import { useEffect, useState, type ComponentProps } from 'react'
import type { InstalledAgent } from '../../shared/experimental-agents'
import { heapFlags, heapIssue, sameHeap, type HeapSettings, type RuntimeChange, type RuntimeStatus } from '../../shared/runtime-settings'
import type { ZombieStatus } from '../../shared/zombiebuddy'
import { AgentWorkspace } from './AgentWorkspace'
import { readOnOpen, useInitialRead } from './Preservation'
import { LoaderTarget, ZombieBuddyWorkspace, loaderTargets } from './ZombieBuddyWorkspace'
import './RuntimeWorkspace.css'

type MemoryProps = { target: string; label: string }
type MemoryCenter = {
  status: RuntimeStatus
  changed(status: RuntimeStatus): void
  lock(busy: boolean): void
}
type Review = 'reset' | 'restore'

const explain = (error: unknown) => String(error instanceof Error ? error.message : error)
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const flags = (heap: HeapSettings | null) => heap ? heapFlags(heap).join('  ') : '使用游戏默认值'
const displayMb = (amount: number) => amount.toLocaleString() + ' MiB'
const parseMb = (value: string) => /^\d+$/.test(value) ? Number(value) : NaN

function MemoryPanel({ target, label, center }: MemoryProps & { center?: MemoryCenter }) {
  const [status, setStatus] = useState<RuntimeStatus>()
  const [initial, setInitial] = useState('')
  const [maximum, setMaximum] = useState('')
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<Review>()
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const available = !!target && target !== 'Steam'
  function edit(heap: HeapSettings | null) {
    setInitial(heap ? String(heap.initialMb) : '')
    setMaximum(heap ? String(heap.maximumMb) : '')
    setReview(undefined)
    setError('')
    setMessage('')
  }
  function load(row: RuntimeStatus) {
    setStatus(row)
    edit(row.current ?? row.recommended)
  }
  async function refresh(current?: () => boolean) {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const inspect = () => window.vault.runtime.inspect(target)
      const row = current ? await readOnOpen(current, inspect) : await inspect()
      if (!row) return
      load(row)
      center?.changed(row)
    } catch (e) { setError(explain(e)) }
    finally { setBusy(false) }
  }
  const cancelInitialRead = useInitialRead(refresh, available && !center)
  useEffect(() => {
    if (available && center) load(center.status)
  }, [target])
  useEffect(() => { center?.lock(busy || !!review) }, [busy, review])
  async function apply(change: RuntimeChange) {
    if (!status || busy) return
    setReview(undefined)
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.vault.runtime.apply(target, status.revision, change)
      load(next)
      center?.changed(next)
      setMessage(({ save: '已保存', reset: '已重置', restore: '已恢复' })[change.action] + '，下次启动此版本时生效。')
    } catch (e) { setError(explain(e)) }
    finally { setBusy(false) }
  }
  const draft = { initialMb: parseMb(initial), maximumMb: parseMb(maximum) }
  const issue = status && (status.conflict ?? heapIssue(draft, status.ceilingMb))
  const backup = status?.backup
  const disabled = busy || !!review
  const unchanged = status && !status.issue && sameHeap(draft, status.current)
  return <section className="runtime-memory enter" data-workspace="runtime-memory" aria-busy={busy}>
    <header>
      <div className="settings-heading">
        <div className="settings-icon"><MemoryStick /></div>
        <div><h2>Java 堆内存</h2><p>{label}{status?.javaVersion && ' · Java ' + status.javaVersion}</p></div>
      </div>
      {!center && available && <button className="secondary-button" disabled={disabled} onClick={() => {
        cancelInitialRead()
        void refresh()
      }}>
        <RefreshCw className={busy ? 'spin' : ''} />重新读取
      </button>}
    </header>
    {!available && <p>请先在版本管理中选择冻结版。Steam 原版沿用自己的启动设置。</p>}
    {busy && <p role="status">正在核对本版内存设置…</p>}
    {error && <p className="runtime-failure" role="alert">{error}</p>}
    {message && <p className="runtime-success" data-runtime="result" role="status"><CheckCircle2 />{message}</p>}
    {status && <>
      <div className="runtime-overview">
        <div><span>物理内存</span><b>{displayMb(status.totalMb)}</b></div>
        <div><span>当前空闲</span><b>{displayMb(status.availableMb)}</b></div>
        <div><span>可设上限</span><b>{displayMb(status.ceilingMb)}</b></div>
      </div>
      <div className="runtime-current">
        <span>本版设置</span>
        <b data-runtime="current">{status.issue ? '需要检查' : status.current ? <code>{flags(status.current)}</code> : '使用游戏默认值'}</b>
        <span>默认最大堆　{status.defaults?.maximumMb ? displayMb(status.defaults.maximumMb) : '未指定或无法读取'}</span>
      </div>
      {status.issue && <p role="alert" className="runtime-failure">{status.issue}</p>}
      <div className="runtime-proposal">
        <div>
          <h3>{status.recommended ? '建议初始 ' + displayMb(status.recommended.initialMb) + '，最大 ' + displayMb(status.recommended.maximumMb) : '建议继续使用游戏默认值'}</h3>
          <p>最大堆按物理内存的 50% 估算，最多推荐 10 GiB。为系统预留至少 25% 且不少于 2 GiB。</p>
        </div>
        <button className="secondary-button" data-runtime="recommend" disabled={disabled || !status.recommended} onClick={() => {
          edit(status.recommended)
          setMessage(sameHeap(status.current, status.recommended) ? '当前设置与推荐值一致。' : '已填入推荐值，保存后生效。')
        }}>填入推荐值</button>
      </div>
      <div className="runtime-fields">
        <label>初始堆内存 · Xms
          <span><input data-runtime="initial" inputMode="numeric" disabled={disabled} value={initial}
            onChange={e => { setInitial(e.target.value); setMessage('') }} />MiB</span>
        </label>
        <label>最大堆内存 · Xmx
          <span><input data-runtime="maximum" inputMode="numeric" disabled={disabled} value={maximum}
            onChange={e => { setMaximum(e.target.value); setMessage('') }} />MiB</span>
        </label>
      </div>
      {issue ? <p className="runtime-failure" role="alert">{issue}</p> : <>
        <p>保存后传入 <code data-runtime="preview">{flags(draft)}</code></p>
        {draft.initialMb > status.availableMb && <p className="runtime-caution"><AlertTriangle />初始堆超过当前空闲内存，启动前请释放内存或降低初始值。</p>}
      </>}
      <p>只保存在本机启动器中，启动时传给此冻结版。不会改写游戏 JSON、存档或正在运行的进程。</p>
      <div className="runtime-actions">
        <button className="primary-button" data-runtime="save" disabled={disabled || !!issue || unchanged} onClick={() => void apply({ action: 'save', ...draft })}>
          <Save />保存设置
        </button>
        <button className="secondary-button" data-runtime="reset" disabled={disabled || (!status.current && !status.issue)} onClick={() => setReview('reset')}>
          <RotateCcw />使用游戏默认值
        </button>
      </div>
      <div className="runtime-history">
        <div><h3><History />上次备份</h3>
          <p>{status.backupIssue ?? (backup ? new Date(backup.savedAt).toLocaleString() + ' · ' + flags(backup.heap) : '首次保存时会备份原设置。每次变更保留上一份。')}</p>
        </div>
        <button className="secondary-button" data-runtime="restore" disabled={disabled || !backup || (!status.issue && sameHeap(status.current, backup.heap))} onClick={() => setReview('restore')}>恢复备份</button>
      </div>
      {review && <div className="runtime-review" role="group" aria-label="确认变更">
        <h3>{review === 'reset' ? '恢复游戏默认值' : '恢复上次备份'}</h3>
        <p>下次启动将{review === 'restore' && backup?.heap ? '传入 ' + flags(backup.heap) : '使用游戏默认值'}。{status.issue ? '损坏的设置不会覆盖有效备份。' : '当前设置将成为新的备份。'}</p>
        <div className="runtime-actions">
          <button className="primary-button" data-runtime="confirm" onClick={() => void apply({ action: review })}>确认{review === 'reset' ? '重置' : '恢复'}</button>
          <button className="secondary-button" onClick={() => setReview(undefined)}>取消</button>
        </div>
      </div>}
    </>}
  </section>
}

export function RuntimeMemory(props: MemoryProps) {
  return <MemoryPanel key={props.target} {...props} />
}

type Props = Omit<ComponentProps<typeof ZombieBuddyWorkspace>, 'center'>
type Tab = 'zombiebuddy' | 'agents' | 'memory'
type Inventory = {
  zombie?: ZombieStatus
  agents?: InstalledAgent[]
  memory?: RuntimeStatus
  errors: Partial<Record<Tab, string>>
}

const loaderStates = { absent: '未安装', manual: '手动安装', damaged: '需要修复', installed: '已安装', blocked: '存在冲突' }

function Components(props: Props) {
  const { target, label, versions, switching } = props
  const { active } = loaderTargets(versions, target)
  const [tab, setTab] = useState<Tab>('zombiebuddy')
  const [inventory, setInventory] = useState<Inventory>()
  const [revision, setRevision] = useState(0)
  const [locked, setLocked] = useState(false)
  const [staleLoader, setStaleLoader] = useState(false)
  const frozen = !!target && target !== 'Steam'

  useEffect(() => {
    if (switching) return
    setInventory(undefined)
    setStaleLoader(false)
    let cancelled = false
    const next: Inventory = { errors: {} }
    // The main-process operations share one exclusive task gate. Inspect the
    // three sources in sequence and reuse each result in its management panel.
    const timer = window.setTimeout(async () => {
      if (active) {
        try { next.zombie = await window.vault.zombieBuddy.inspect(target) }
        catch (e) { next.errors.zombiebuddy = explain(e) }
        if (cancelled) return
        try { next.agents = (await window.vault.agents.list(target)).entries }
        catch (e) { next.errors.agents = explain(e) }
      }
      if (cancelled) return
      if (frozen) {
        try { next.memory = await readOnOpen(() => !cancelled, () => window.vault.runtime.inspect(target)) }
        catch (e) { next.errors.memory = explain(e) }
      }
      if (!cancelled) setInventory(next)
    }, revision ? 0 : 120)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [target, !!active, switching, revision])

  const disabled = switching || locked || !inventory
  const zombie = inventory?.zombie
  const agents = inventory?.agents?.filter(entry => !entry.native)
  const issues = agents?.filter(entry => !!entry.issue).length ?? 0
  const memory = inventory?.memory
  const tabs = [
    { id: 'zombiebuddy', title: 'ZombieBuddy', Icon: Puzzle, warning: zombie?.state === 'damaged' || zombie?.state === 'blocked',
      detail: !zombie ? '需要受管冻结版' : staleLoader ? '切换后重新检查' :
        zombie.state === 'installed' ? [zombie.version, zombie.enabled ? '已启用' : '已停用'].join(' · ') : loaderStates[zombie.state] },
    { id: 'agents', title: 'Java 扩展', Icon: FlaskConical, warning: !!issues,
      detail: !agents ? '需要受管冻结版' : issues ? issues + ' 项需要复核' :
        agents.length ? agents.filter(entry => entry.enabled).length + ' / ' + agents.length + ' 项已启用' : '尚未导入' },
    { id: 'memory', title: 'Java 内存', Icon: Cpu, warning: !!memory?.issue || !!(memory?.conflict && memory.current),
      detail: !memory ? '请选择冻结版' : memory.issue ? '需要检查' : memory.current ? '最大 ' + displayMb(memory.current.maximumMb) : '游戏默认值' }
  ] as const
  function select(next: Tab) {
    if (next === 'zombiebuddy' && staleLoader) setRevision(value => value + 1)
    setTab(next)
  }
  return <div className="runtime-components" data-workspace="runtime-components">
    <div className="zb-workspace">
      <section className="page-heading enter">
        <div><span className="eyebrow">RUNTIME COMPONENTS</span><h1>组件管理</h1>
          <p>按冻结版核对加载器、Java 扩展与内存设置。新安装的组件默认停用。</p>
        </div>
        <button className="secondary-button" data-zb="refresh" disabled={disabled || !frozen} onClick={() => setRevision(value => value + 1)}>
          <RefreshCw className={!inventory ? 'spin' : ''} />重新检查
        </button>
      </section>
      <LoaderTarget {...props} switching={disabled} />
    </div>
    <nav className="runtime-tabs" aria-label="组件类别">
      {tabs.map(({ id, title, Icon, warning, detail }) => <button key={id} data-runtime-tab={id} aria-pressed={tab === id}
        disabled={disabled} data-warning={warning || !!inventory?.errors[id]} onClick={() => select(id)}>
        <Icon /><span><b>{title}</b><small>{!inventory ? '正在检查…' : inventory.errors[id] ? '检查失败' : detail}</small></span>
      </button>)}
    </nav>
    {!inventory ? <p role="status" className="zb-feedback">{switching ? '正在切换游戏版本…' : '正在核对本版组件与内存设置…'}</p>
      : inventory.errors[tab] ? <p role="alert" className="zb-feedback zb-error">{inventory.errors[tab]}</p>
      : tab === 'zombiebuddy' ? <ZombieBuddyWorkspace {...props} center={{ status: zombie, lock: setLocked,
          changed: status => setInventory({ ...inventory, zombie: status }) }} />
      : tab === 'agents' ? <AgentWorkspace target={active ? target : ''} label={label} center={{ entries: inventory.agents, lock: setLocked,
          openLoader: () => select('zombiebuddy'), changed: entries => {
            setInventory({ ...inventory, agents: entries })
            if (inventory.agents?.some(entry => entry.source === 'zombiebuddy')) setStaleLoader(true)
          } }} />
      : <MemoryPanel target={target} label={label} center={memory && { status: memory, lock: setLocked,
          changed: status => setInventory({ ...inventory, memory: status }) }} />}
  </div>
}

export function RuntimeComponents(props: Props) {
  return <Components key={props.target} {...props} />
}
