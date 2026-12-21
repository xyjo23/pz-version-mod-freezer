import { ArrowDown, ArrowUp, GripVertical, Minus } from 'lucide-react'
import { useRef, useState } from 'react'
import type { CompatibilityContext, CompatibilityModRecord } from '../../shared/types'
import type { LoadoutIssue } from '../../shared/mod-loadout-planner'
import './world-order.css'

export function contextLabel(item: CompatibilityContext) {
  const mode = item.path.split(/[\\/]/).at(-3)
  return [item.kind === 'save' ? '存档' : '服务器', item.kind === 'save' && mode, item.name, item.modIds.length + ' MOD'].filter(Boolean).join(' · ')
}

type OrderProps = {
  ids: string[]
  busy: boolean
  selected: Map<string, CompatibilityModRecord>
  issues: Map<string, LoadoutIssue[]>
  change(next: string[]): void
  remove(id: string): void
  inspect(id: string): void
}

export function WorldOrder({ ids, busy, selected, issues, change, remove, inspect }: OrderProps) {
  const [query, filter] = useState('')
  const [over, highlight] = useState(-1)
  const drag = useRef<number | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const [message, announce] = useState('')
  const move = (from: number, to: number) => {
    if (busy || from === to || !ids[from] || !ids[to]) return
    const next = ids.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    filter('')
    change(next)
    announce(ids[from] + ' 已移至第 ' + (to + 1) + ' 位')
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[data-position="' + (to + 1) + '"]')?.focus())
  }
  const stopDrag = () => { drag.current = null; highlight(-1) }
  const needle = query.trim().toLowerCase()
  const matching = ids.map((id, i) => ({ id, i, source: selected.get(id), problems: issues.get(id) }))
    .filter(({ id, source }) => !needle || [id, source?.name, source?.workshopId].some(text => text?.toLowerCase().includes(needle)))
  return <section className="world-order" data-world-order>
    <header><h3>启用清单 <b>{ids.length}</b></h3><span>拖动排序 · Alt + ↑ / ↓</span>
      <input type="search" aria-label="查找清单中的 MOD" placeholder="查找名称、Mod ID 或工坊号" value={query} onChange={e => filter(e.target.value)} />
    </header>
    <ol ref={list}>
      {matching.map(({ id, i, source, problems }) => <li draggable={!busy} key={id} tabIndex={0}
        data-position={i + 1} data-mod-id={id} className={over === i ? 'drop' : ''}
        onDragStart={e => { drag.current = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id) }}
        onDragOver={e => { if (drag.current !== null) { e.preventDefault(); highlight(i) } }}
        onDrop={e => { e.preventDefault(); if (drag.current !== null) move(drag.current, i); stopDrag() }}
        onDragEnd={stopDrag}
        onKeyDown={e => {
          if (!e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
          e.preventDefault()
          move(i, i + (e.key === 'ArrowUp' ? -1 : 1))
        }}>
        <GripVertical /><span>{i + 1}</span>
        <div className="mw-label">
          <b title={source?.name ?? id}>{source?.name ?? id}</b>
          <code title={id}>{source ? id : problems?.some(p => p.kind === 'duplicate') ? '存在多个来源' : '未找到可用来源'}</code>
          {problems && <button className="mw-problem" onClick={() => inspect(id)} title={problems.map(item => item.message).join('\n')}>{problems[0].message}</button>}
        </div>
        <button disabled={busy || i === 0} title="上移" aria-label={'上移 ' + id} onClick={() => move(i, i - 1)}><ArrowUp /></button>
        <button disabled={busy || i === ids.length - 1} title="下移" aria-label={'下移 ' + id} onClick={() => move(i, i + 1)}><ArrowDown /></button>
        <button className="mw-minus" disabled={busy} title="从草稿停用" aria-label={'停用 ' + id} onClick={() => remove(id)}><Minus /></button>
      </li>)}
    </ol>
    <small aria-live="polite">{!ids.length ? '从左侧添加要启用的 MOD。' : !matching.length ? '没有匹配项。' : message}</small>
  </section>
}
