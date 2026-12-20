import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react'
import { useRef, useState } from 'react'
import type { CompatibilityContext } from '../../shared/types'
import './world-order.css'

export function contextLabel(item: CompatibilityContext) {
  const mode = item.path.split(/[\\/]/).at(-3)
  return [item.kind === 'save' ? '存档' : '服务器', item.kind === 'save' && mode, item.name, item.modIds.length + ' MOD'].filter(Boolean).join(' · ')
}

export function WorldOrder({ ids, busy, change }: { ids: string[]; busy: boolean; change(next: string[]): void }) {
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
  return <section className="world-order" data-world-order>
    <header><h3>加载顺序</h3><span>拖到目标位置，或用 Alt + ↑ / ↓ 调整。预览会优先满足依赖。</span>
      <input type="search" aria-label="查找清单中的 MOD" placeholder="查找 Mod ID" value={query} onChange={e => filter(e.target.value)} />
    </header>
    <ol ref={list}>
      {ids.map((id, i) => id.toLowerCase().includes(query.trim().toLowerCase()) && <li draggable={!busy} key={id} tabIndex={0}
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
        <GripVertical /><span>{i + 1}</span><code>{id}</code>
        <button disabled={busy || i === 0} aria-label={'上移 ' + id} onClick={() => move(i, i - 1)}><ArrowUp /></button>
        <button disabled={busy || i === ids.length - 1} aria-label={'下移 ' + id} onClick={() => move(i, i + 1)}><ArrowDown /></button>
      </li>)}
    </ol>
    <small aria-live="polite">{!ids.length ? '请从下方的 MOD 列表选择要启用的项目。' :
      !ids.some(id => id.toLowerCase().includes(query.trim().toLowerCase())) ? '没有匹配项。' : message}</small>
  </section>
}
