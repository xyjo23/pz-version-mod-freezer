import { ArrowDown, ArrowUp, GripVertical, Minus } from 'lucide-react'
import { memo, useMemo, useRef, useState } from 'react'
import { useRowAction } from './mod-workbench-action'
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

const RowControls = memo(function RowControls({ id, i, last, busy, name, detail, problem, reason, move, inspect, remove }: {
  id: string; i: number; last: boolean; busy: boolean; name: string; detail: string
  problem?: string; reason?: string
  move(from: number, to: number): void
  inspect(id: string): void
  remove(id: string): void
}) {
  return <>
    <GripVertical /><span>{i + 1}</span>
    <div className="mw-label">
      <b title={name}>{name}</b>
      <code title={id}>{detail}</code>
      {problem && <button className="mw-problem" onClick={() => inspect(id)} title={reason}>{problem}</button>}
    </div>
    <button disabled={busy || i === 0} title="上移" aria-label={'上移 ' + id} onClick={() => move(i, i - 1)}><ArrowUp /></button>
    <button disabled={busy || last} title="下移" aria-label={'下移 ' + id} onClick={() => move(i, i + 1)}><ArrowDown /></button>
    <button className="mw-minus" disabled={busy} title="从草稿停用" aria-label={'停用 ' + id} onClick={() => remove(id)}><Minus /></button>
  </>
})

export function WorldOrder({ ids, busy, selected, issues, change, remove, inspect }: OrderProps) {
  const [query, filter] = useState('')
  const [over, highlight] = useState(-1)
  const drag = useRef<number | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const [message, announce] = useState('')
  const inspectItem = useRowAction(inspect)
  const removeItem = useRowAction(remove)
  const move = useRowAction((from: number, to: number) => {
    if (busy || from === to || !ids[from] || !ids[to]) return
    const next = ids.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    filter('')
    change(next)
    announce(ids[from] + ' 已移至第 ' + (to + 1) + ' 位')
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[data-position="' + (to + 1) + '"]')?.focus())
  })
  const stopDrag = () => { drag.current = null; highlight(-1) }
  const needle = query.trim().toLowerCase()
  const rows = useMemo(() => ids.map((id, i) => {
    const source = selected.get(id)
    const problems = issues.get(id)
    return {
      id, i, name: source?.name ?? id,
      detail: source ? id : problems?.some(p => p.kind === 'duplicate') ? '存在多个来源' : '未找到可用来源',
      problem: problems?.[0]?.message, reason: problems?.map(item => item.message).join('\n'),
      search: [id, source?.name, source?.workshopId].join('\n').toLowerCase()
    }
  }), [ids, selected, issues])
  const found = !needle || rows.some(row => row.search.includes(needle))
  return <section className="world-order" data-world-order>
    <header><h3>启用清单 <b>{ids.length}</b></h3><span>拖动排序 · Alt + ↑ / ↓</span>
      <input type="search" aria-label="查找清单中的 MOD" placeholder="查找名称、Mod ID 或工坊号" value={query} onChange={e => filter(e.target.value)} />
    </header>
    <ol ref={list}>
      {rows.map(({ id, i, search, ...info }) => <li draggable={!busy} key={id} tabIndex={0} hidden={!!needle && !search.includes(needle)}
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
        <RowControls {...info} id={id} i={i} last={i === ids.length - 1} busy={busy}
          move={move} inspect={inspectItem} remove={removeItem} />
      </li>)}
    </ol>
    <small aria-live="polite">{!ids.length ? '从左侧添加要启用的 MOD。' : !found ? '没有匹配项。' : message}</small>
  </section>
}
