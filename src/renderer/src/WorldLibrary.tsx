import { useEffect, useRef, useState } from 'react'
import { Archive, ChevronDown, CircleAlert, Link2, Link2Off, LoaderCircle, Map, Play, RefreshCw, ShieldCheck } from 'lucide-react'
import type { WorldIndex, WorldRow } from '../../shared/world-library'
import { WorldHistory } from './WorldHistory'
import './WorldLibrary.css'

type OpenAction = 'continue' | 'trial' | 'review' | 'saves'
type Action = OpenAction | 'bind' | 'unbind' | 'refresh'
type Props = { target: string; onOpen(world: WorldRow, action: OpenAction): Promise<void>; changed(): Promise<void> }

const shortDate = (iso: string) => {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}
const displayError = (error: unknown) => error instanceof Error ? error.message : String(error)
const status = { none: '未绑定', current: '绑定一致', changed: '绑定已变化' }
const worldLabel = (item: WorldRow) => [item.name, item.mode, item.versionName, item.version].join(' · ')

export function WorldLibrary({ target, onOpen, changed }: Props) {
  const [index, setIndex] = useState<WorldIndex>()
  const [selectedKey, select] = useState('')
  const [busy, setBusy] = useState<Action | null>('refresh')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [historyBusy, setHistoryBusy] = useState(false)
  const [generation, setGeneration] = useState(0)
  const request = useRef(0)
  const locked = !!busy || historyBusy

  const refresh = async (message = '') => {
    const id = ++request.current
    setBusy('refresh')
    setError('')
    setNotice(message)
    try {
      const result = await window.vault.worlds.list()
      if (request.current !== id) return
      const worlds = [...result.worlds].sort((a, b) => (Date.parse(b.modifiedAt) || 0) - (Date.parse(a.modifiedAt) || 0))
      setIndex({ worlds, warnings: result.warnings })
      setGeneration(n => n + 1)
      select(key => worlds.some(item => item.key === key) ? key : worlds[0]?.key ?? '')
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

  const world = index?.worlds.find(item => item.key === selectedKey)
  const duplicates = new Set<string>()
  const labels = new Set<string>()
  for (const item of index?.worlds ?? []) {
    const label = worldLabel(item)
    if (labels.has(label)) duplicates.add(label)
    labels.add(label)
  }
  const trial = !!world?.copy
  const canContinue = world?.canContinue && world.binding !== 'changed'
  const switching = world && world.target.toLowerCase() !== target.toLowerCase()
  const selectCopy = async (copy: WorldRow, message: string) => {
    // Never launch from a completed background task. Only a fresh click on
    // this newly selected copy can ask the guard for a trial session.
    const id = ++request.current
    setBusy('refresh')
    setIndex(previous => ({
      worlds: [copy, ...(previous?.worlds ?? []).filter(row => row.key !== copy.key)],
      warnings: previous?.warnings ?? []
    }))
    select(copy.key)
    setNotice(message)
    setError('')
    try { await changed() } catch (e) {
      if (request.current === id) setError('副本已创建，版本列表刷新失败。' + displayError(e))
    } finally {
      if (request.current === id) setBusy(null)
    }
  }
  const perform = async (action: Exclude<Action, 'refresh'>) => {
    if (!world || locked || ((action === 'continue' || action === 'trial') && !canContinue)) return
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
  const reload = <button data-world-action="refresh" type="button" title="刷新世界库" aria-label="刷新世界库"
    disabled={locked} onClick={() => void refresh()}>{busy === 'refresh' ? pending : <RefreshCw />}</button>

  return <section className="world-library" data-world-library aria-label="近期世界" aria-busy={locked}>
    {world ? <div className="wl-main">
      <div className="wl-world">
        <span className="wl-mark"><Map /></span>
        <div>
          <div className="wl-caption"><b>近期世界 · {index?.worlds.length}</b><time dateTime={world.modifiedAt}>{shortDate(world.modifiedAt)}</time></div>
          <label className="wl-select">
            <select data-world-select aria-label="选择世界" title={worldLabel(world) + '\n' + world.savePath}
              value={world.key} disabled={locked} onChange={event => { select(event.target.value); setError(''); setNotice('') }}>
              {index?.worlds.map(item => <option value={item.key} key={item.key}>
                {worldLabel(item)}{duplicates.has(worldLabel(item)) ? ' · ' + item.savePath : ''}
              </option>)}
            </select><ChevronDown />
          </label>
        </div>
      </div>
      <div className="wl-environment">
        <b title={world.versionName + ' · Build ' + world.buildId}>{world.version} · {world.versionName}</b>
        <div><span>{world.contextPath ? world.modCount + ' 个 MOD' : '无 MOD 清单'}</span>
          <span data-world-binding={world.binding} title={world.boundAt ? '绑定于 ' + shortDate(world.boundAt) : undefined}>{status[world.binding]}</span>
          {switching && <span className="wl-switch">需切换版本</span>}
        </div>
      </div>
      <div className="wl-actions">
        {world.binding !== 'current' && <button data-world-action="bind" title="先创建独立世界备份，再绑定当前版本与清单"
          disabled={locked || !world.contextPath} onClick={() => void perform('bind')}>
          {busy === 'bind' ? pending : <Link2 />}{busy === 'bind' ? '备份中' : world.binding === 'changed' ? '备份并重绑' : '备份并绑定'}
        </button>}
        {world.binding !== 'none' && <button data-world-action="unbind" title="解除绑定，保留已有备份" disabled={locked} onClick={() => void perform('unbind')}>
          {busy === 'unbind' ? pending : <Link2Off />}解绑
        </button>}
        <button data-world-action="saves" disabled={locked} onClick={() => void perform('saves')}>{busy === 'saves' ? pending : <Archive />}备份与恢复</button>
        <button data-world-action="review" disabled={locked || !world.contextPath} onClick={() => void perform('review')}>{busy === 'review' ? pending : <ShieldCheck />}检查</button>
        <button data-world-action="continue" data-snapshot-run={trial || undefined} disabled={locked || !canContinue}
          onClick={() => void perform(trial ? 'trial' : 'continue')}>
          {busy === 'continue' || busy === 'trial' ? pending : <Play fill="currentColor" />}{trial ? '试运行副本' : '继续世界'}
        </button>
        {reload}
      </div>
    </div> : <div className="wl-empty"><Map /><b>近期世界</b>
      <span>{busy ? '正在读取世界库…' : error ? '无法读取世界库' : '暂未找到可用的世界'}</span>{reload}</div>}
    {world?.binding === 'changed' ? <p className="wl-warning"><CircleAlert />{world.reason || '绑定环境发生变化。请先检查，再决定恢复备份、重新绑定或解绑。'}</p> :
      world?.reason && <p className="wl-reason">{world.reason}</p>}
    {notice && <p role="status" className="wl-success">{notice}</p>}
    {error && <p role="alert" className="wl-error">{error}</p>}
    {window.vault.worldSnapshots && (index || error) && <WorldHistory key={generation + ':' + selectedKey}
      world={world} disabled={!!busy} lock={setHistoryBusy} onCopy={selectCopy} />}
    {!!index?.warnings.length && <details className="wl-warning">
      <summary>扫描提示 · {index.warnings.length}</summary>
      {index.warnings.map((message, i) => <p key={i}>{message}</p>)}
    </details>}
  </section>
}
