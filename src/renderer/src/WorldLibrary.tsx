import { ProtectionStatus } from './ProtectionStatus'
import { useEffect, useRef, useState } from 'react'
import { Archive, Boxes, ChevronDown, CircleAlert, FolderOpen, Link2, Link2Off, LoaderCircle, Map, Play, RefreshCw, ShieldCheck, Wrench } from 'lucide-react'
import type { WorldIndex, WorldRow } from '../../shared/world-library'
import { WorldHistory } from './WorldHistory'
import { chooseWorld, worldReadiness, type Inventory, type WorldAction } from './world-home'
import './WorldLibrary.css'

type Action = WorldAction | 'bind' | 'unbind' | 'refresh'
type Props = {
  target: string
  preferredPath?: string
  preferredSaveId?: string
  requestedBackup?: () => void
  openSaves(): void
  quickStart: boolean
  onOpen(world: WorldRow, action: WorldAction): Promise<void>
  changed(): Promise<void>
}

const shortDate = (iso: string) => {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}
const displayError = (error: unknown) => error instanceof Error ? error.message : String(error)
const status = { none: '未绑定，暂无对照', current: '与绑定记录一致', changed: '与绑定记录不同' }
const worldLabel = (item: WorldRow) => [item.name, item.mode, item.versionName, item.version].join(' · ')

function useInventory(world: WorldRow | undefined, generation: number): Inventory {
  const [result, setResult] = useState<{ row: WorldRow; generation: number; inventory: Inventory }>()
  useEffect(() => {
    if (!world?.contextPath) return
    let active = true
    const check = async () => {
      try {
        const { missing, ambiguous } = await window.vault.worlds.check({ key: world.key, revision: world.revision })
        if (active) setResult({ row: world, generation, inventory: { status: 'checked', missing, ambiguous } })
      } catch (error) {
        if (active) setResult({ row: world, generation, inventory: { status: 'unavailable', message: displayError(error) } })
      }
    }
    const timer = window.setTimeout(() => void check(), 120)
    return () => { active = false; window.clearTimeout(timer) }
  }, [world, generation])
  // A result from another world must not flash on screen before the effect runs.
  return result && result.row === world && result.generation === generation ? result.inventory : { status: 'checking' }
}

function InventoryDetails({ inventory }: { inventory: Inventory }) {
  if (inventory.status !== 'checked' || (!inventory.missing.length && !inventory.ambiguous.length)) return null
  return <details className="wl-issues">
    <summary>查看待处理的 MOD</summary>
    {!!inventory.missing.length && <p>缺失 · {inventory.missing.join('、')}</p>}
    {!!inventory.ambiguous.length && <p>多重来源 · {inventory.ambiguous.join('、')}</p>}
  </details>
}

export function WorldLibrary({ target, preferredPath, preferredSaveId, requestedBackup, openSaves, quickStart, onOpen, changed }: Props) {
  const [index, setIndex] = useState<WorldIndex>()
  // The last choice survives an empty scan or a failed refresh. Derive the
  // visible selection exclusively from the current list and that identity.
  const [choice, select] = useState<Pick<WorldRow, 'key' | 'saveId'>>()
  const [busy, setBusy] = useState<Action | null>('refresh')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [historyBusy, setHistoryBusy] = useState(false)
  const [generation, setGeneration] = useState(0)
  const request = useRef(0)
  const locked = !!busy || historyBusy

  const refresh = async (message = '', copy?: WorldRow) => {
    const id = ++request.current
    if (copy) select(copy)
    setBusy('refresh')
    setError('')
    setNotice(message)
    try {
      const result = await window.vault.worlds.list()
      if (request.current !== id) return
      const worlds = [...result.worlds].sort((a, b) => (Date.parse(b.modifiedAt) || 0) - (Date.parse(a.modifiedAt) || 0))
      if (copy && !chooseWorld(worlds, target, copy.key, undefined, copy.saveId)) {
        throw new Error('已创建副本，但暂时无法在世界库中找到它。请刷新后核对写入位置。')
      }
      setIndex({ ...result, worlds })
      setGeneration(n => n + 1)
      if (!copy && !choice) {
        const key = chooseWorld(worlds, target, '', preferredPath, preferredSaveId)
        select(worlds.find(item => item.key === key))
      }
    } catch (e) {
      if (request.current === id) { setIndex(undefined); setError(displayError(e)) }
    } finally {
      if (request.current === id) setBusy(null)
    }
  }
  useEffect(() => {
    setIndex(undefined)
    setBusy('refresh')
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => { ++request.current; window.clearTimeout(timer) }
  }, [target])

  const selectedKey = choice && index ? chooseWorld(index.worlds, target, choice.key, undefined, choice.saveId) : ''
  const world = index?.worlds.find(item => item.key === selectedKey)
  const inventory = useInventory(world, generation)
  const state = world && worldReadiness(world, inventory)
  const missing = inventory.status === 'checked' ? inventory.missing.length : 0
  const ambiguous = inventory.status === 'checked' ? inventory.ambiguous.length : 0
  const duplicates = new Set<string>()
  const labels = new Set<string>()
  for (const item of index?.worlds ?? []) {
    const label = worldLabel(item)
    if (labels.has(label)) duplicates.add(label)
    labels.add(label)
  }
  const trial = !!world?.copy
  const switching = world && world.target.toLowerCase() !== target.toLowerCase()
  const selectCopy = async (copy: WorldRow, message: string) => {
    // Never launch from a completed background task. Only a fresh click on
    // this newly selected copy can ask the guard for a trial session.
    const id = ++request.current
    setBusy('refresh')
    setNotice('副本已创建，正在核对世界库…')
    setError('')
    try {
      await changed()
      // Register the new root with the read-only inventory before selecting it.
      if (request.current === id) await refresh(message, copy)
    } catch (e) {
      if (request.current === id) {
        setNotice('')
        setError('副本已创建，版本列表刷新失败。' + displayError(e))
      }
    } finally {
      if (request.current === id) setBusy(null)
    }
  }
  const perform = async (action: Exclude<Action, 'refresh'>) => {
    if (!world || locked || ((action === 'continue' || action === 'trial') && !state?.ready)) return
    const id = ++request.current
    setBusy(action)
    setNotice('')
    setError('')
    try {
      if (action === 'bind' || action === 'unbind') {
        const { key, revision } = world
        const message = await window.vault.worlds.bind({ key, revision }, action === 'bind')
        if (request.current === id) await refresh(message)
      } else {
        await onOpen(world, action)
      }
    } catch (e) {
      if (request.current === id) setError(displayError(e))
    } finally {
      if (request.current === id) setBusy(null)
    }
  }
  const pending = <LoaderCircle className="spin" />
  const saves = <button data-world-action="saves" disabled={locked} onClick={() => void perform('saves')}>
    {busy === 'saves' ? pending : <Archive />}备份与恢复
  </button>
  const reload = <button data-world-action="refresh" type="button" title="刷新世界库" aria-label="刷新世界库"
    disabled={locked} onClick={() => void refresh()}>{busy === 'refresh' ? pending : <RefreshCw />}</button>
  const picker = <label className="wl-select">
    <select data-world-select aria-label="选择世界" title={world && worldLabel(world) + '\n' + world.savePath}
      value={selectedKey} disabled={locked} onChange={event => {
        const next = index?.worlds.find(item => item.key === event.target.value)
        if (!next) return
        select(next)
        setGeneration(n => n + 1)
        setError('')
        setNotice('')
      }}>
      {!world && <option value="" disabled>请重新选择世界</option>}
      {index?.worlds.map(item => <option value={item.key} key={item.key}>
        {worldLabel(item)}{duplicates.has(worldLabel(item)) ? ' · ' + item.savePath : ''}
      </option>)}
    </select><ChevronDown />
  </label>

  const interrupted = index?.interrupted?.filter(item => item.target === target)
  return <section className="world-library" data-world-library aria-label="近期世界" aria-busy={locked}>
    {!!interrupted?.length && <div role="alert" className="va-protection" data-state="review" data-world-interrupted>
      <b>当前版本有整档替换中断 · {interrupted[0].mode} / {interrupted[0].name}{interrupted.length > 1 ? ' 等 ' + interrupted.length + ' 个世界' : ''}</b>
      <span>恢复前备份仍在。请先到存档中心核对，只恢复为新副本。</span>
      <button className="va-all" disabled={locked} onClick={openSaves}>查看恢复前备份</button>
    </div>}
    {world && state ? <>
      <div className="wl-main">
        <div className="wl-world">
          <span className="wl-mark"><Map /></span>
          <div>
            <div className="wl-caption">
              <b>选择世界 · {index?.worlds.length}</b>
              {world.copy && <strong>{world.copy === 'trial' ? '试运行副本' : '恢复副本'}</strong>}
              <time dateTime={world.modifiedAt}>最近修改 {shortDate(world.modifiedAt)}</time>
            </div>
            {picker}
          </div>
        </div>
        <div className="wl-actions">
          {reload}
          <button data-world-action="review" disabled={locked || !world.contextPath} onClick={() => void perform('review')}>{busy === 'review' ? pending : <ShieldCheck />}启动检查</button>
          <button data-world-action="continue" data-snapshot-run={trial || undefined} disabled={locked || !state.ready}
            aria-describedby="wl-readiness" onClick={() => void perform(trial ? 'trial' : 'continue')}>
            {busy === 'continue' || busy === 'trial' ? pending : <Play fill="currentColor" />}{trial ? '试运行副本' : '继续世界'}
          </button>
        </div>
      </div>
      <div className="wl-version">
        <span>{world.versionName} · {world.version} · Build {world.buildId || '未知'}</span>
        {switching && <b className="wl-switch">进入检查、MOD 或存档管理时将切换至此版本</b>}
      </div>
      <div className="wl-path"><span><FolderOpen />存档写入位置</span><code data-world-path>{world.savePath}</code></div>
      {world.saveId && <ProtectionStatus key={world.key + ':' + world.saveId + ':' + generation} target={world.target} saveId={world.saveId} />}
      <div className="wl-checks">
        <div className="wl-check">
          <div>
            <span>绑定环境{world.boundAt && ' · ' + shortDate(world.boundAt)}</span>
            <b data-world-binding={world.binding}>{status[world.binding]}</b>
          </div>
          <div className="wl-tools">
            {world.binding !== 'current' && <button data-world-action="bind" title="先备份这个世界，再记录版本、运行设置和 MOD 清单"
              disabled={locked || !world.contextPath} onClick={() => void perform('bind')}>
              {busy === 'bind' ? pending : <Link2 />}{busy === 'bind' ? '备份中' : world.binding === 'changed' ? '备份并重绑' : '备份并绑定'}
            </button>}
            {world.binding !== 'none' && <button data-world-action="unbind" title="解除绑定，保留已有备份" disabled={locked} onClick={() => void perform('unbind')}>
              {busy === 'unbind' ? pending : <Link2Off />}解绑
            </button>}
          </div>
        </div>
        <div className="wl-check" data-world-inventory={world.contextPath ? inventory.status : 'none'}>
          <div>
            <span>MOD 清单{world.contextPath && ' · ' + world.modCount + ' 项'}</span>
            <b className={missing || ambiguous ? 'wl-warning' : ''}>{!world.contextPath ? '无独立清单' :
              inventory.status === 'checking' ? '正在核对…' : inventory.status === 'unavailable' ? '核对失败' :
              missing || ambiguous ? [missing && '缺失 ' + missing + ' 项', ambiguous && '多重来源 ' + ambiguous + ' 项'].filter(Boolean).join(' · ') :
              world.modCount ? '清单 ID 均已找到' : '清单为空'}</b>
          </div>
          {world.contextPath && (inventory.status === 'unavailable'
            ? <button data-world-action="retry" disabled={locked} onClick={() => void refresh()}><RefreshCw />重试</button>
            : missing ? <button data-world-action="repair" disabled={locked} onClick={() => void perform('repair')}>{busy === 'repair' ? pending : <Wrench />}修复 MOD</button>
              : <button data-world-action="mods" disabled={locked} onClick={() => void perform('mods')}>{busy === 'mods' ? pending : <Boxes />}MOD 中心</button>)}
        </div>
      </div>
      <div id="wl-readiness" role="status" className="wl-readiness" data-world-ready={state.ready}>
        {state.ready ? <ShieldCheck /> : !state.detail ? pending : <CircleAlert />}
        <b>{state.title}</b>
        <span>{state.ready && quickStart && !trial ? '极速启动已开启，检查无提示时会自动启动。' : state.detail}</span>
      </div>
      <InventoryDetails inventory={inventory} />
      {inventory.status === 'unavailable' && <p role="alert" className="wl-error">{inventory.message}</p>}
      {!window.vault.worldSnapshots && saves}
    </> : index?.worlds.length ? <div className="wl-empty wl-warning" data-world-unavailable>
      <CircleAlert /><div><b>所选世界已移除或替换</b>{picker}</div>{reload}
    </div> : <div className="wl-empty"><Map /><b>近期世界</b>
      <span>{busy ? '正在读取世界库…' : error ? '无法读取世界库' : '暂未找到可用的世界'}</span>{reload}</div>}
    {notice && <p role="status" className="wl-success">{notice}</p>}
    {error && <p role="alert" className="wl-error">{error}</p>}
    {window.vault.worldSnapshots && (index || error) && <WorldHistory key={generation + ':' + selectedKey}
      requestedBackup={requestedBackup} world={world} backupAction={saves} disabled={!!busy} lock={setHistoryBusy} onCopy={selectCopy} />}
    {!!index?.warnings.length && <details className="wl-warning">
      <summary>扫描提示 · {index.warnings.length}</summary>
      {index.warnings.map((message, i) => <p key={i}>{message}</p>)}
    </details>}
  </section>
}
