import { useEffect, useRef, useState } from 'react'
import { workshopUpdateBatch, type DownloadEntry, type WorkshopUpdate } from '../../shared/mod-download'
import { WorkshopProtection } from './WorkshopProtection'
import './workshop-updates.css'

const labels = { changed: '有变化', unknown: '待核对', same: '清单一致' }
type Status = keyof typeof labels
const eligible = (e: DownloadEntry) => !!e.workshopManifest && (e.workshopState === 'installed' || e.workshopState === 'needs-update')
const date = (stamp: number) => new Date(stamp * 1000).toLocaleDateString('zh-CN')

export function WorkshopUpdates({ disabled, inspect }: { disabled: boolean; inspect: (id: string) => void }) {
  const [rows, setRows] = useState<DownloadEntry[]>()
  const [checks, setChecks] = useState<WorkshopUpdate[]>([])
  const [filter, setFilter] = useState<Status | 'all'>('all')
  const [stage, setStage] = useState<'local' | 'remote' | ''>('')
  const [message, setMessage] = useState('')
  const [protect, setProtect] = useState<DownloadEntry>()
  const [protecting, setProtecting] = useState(false)
  const generation = useRef(0)
  const panel = useRef<HTMLDetailsElement>(null)
  const stop = () => { generation.current++; setStage('') }
  useEffect(() => () => { generation.current++ }, [])

  const scan = async () => {
    const run = ++generation.current
    setProtect(undefined); setRows(undefined); setChecks([]); setMessage(''); setFilter('all'); setStage('local')
    try {
      const items = await window.vault.downloads.workshop(true)
      if (run === generation.current) setRows(items)
    } catch {
      if (run === generation.current) setMessage('本机清单读取失败，请检查 Steam 库路径后重试。')
    } finally { if (run === generation.current) setStage('') }
  }
  const projects = rows?.filter(eligible) ?? []
  const online = async () => {
    const run = ++generation.current
    const offset = checks.length === projects.length ? 0 : checks.length
    if (!offset) setChecks([])
    setMessage(''); setStage('remote')
    try {
      for (let i = offset; i < projects.length; i += workshopUpdateBatch) {
        if (run !== generation.current) return
        const ids = projects.slice(i, i + workshopUpdateBatch).map(row => row.id)
        const items = await window.vault.downloads.workshopUpdates(ids)
        if (run !== generation.current) return
        setChecks(previous => [...previous, ...items])
      }
    } catch {
      if (run === generation.current) setMessage('联网核对中断。可稍后继续，若项目已失效请重新扫描本机。')
    } finally { if (run === generation.current) setStage('') }
  }
  const results = new Map(checks.map(item => [item.entryId, item]))
  const groups: Record<Status, { row: DownloadEntry; status: Status; detail: string }[]> = { changed: [], same: [], unknown: [] }
  for (const row of rows ?? []) {
    const check = results.get(row.id)
    const stale = row.workshopState === 'needs-update'
    const status = stale ? 'changed' : check?.status ?? 'unknown'
    const detail = [
      stale && '本机已安装清单与 Steam 缓存清单不同',
      !eligible(row) ? '本机记录不完整，未联网核对' : check?.reason ?? (!stale && '未核对公开版本'),
      row.workshopInstalledTime && '本机版本 ' + date(row.workshopInstalledTime),
      check?.updated && '公开更新 ' + date(check.updated)
    ].filter(Boolean).join(' · ')
    groups[status].push({ row, status, detail })
  }
  const shown = filter === 'all' ? Object.values(groups).flat() : groups[filter]
  const blocked = disabled || !!stage || protecting
  const summary = stage === 'local' ? '读取本机清单中…' : rows?.length
    ? [groups.changed.length && groups.changed.length + ' 项有变化', groups.unknown.length && groups.unknown.length + ' 项待核对']
      .filter(Boolean).join(' · ') || '清单一致'
    : rows ? '无本机记录' : ''
  return <details className="ws-updates" ref={panel} data-download="updates"
    onToggle={event => {
      if (!event.currentTarget.open) stop()
      else if (!rows && !stage) void scan()
    }}>
    <summary>检查工坊更新{summary && ' · ' + summary}</summary>
    <p>先读取本机清单，点击「联网核对」再查询公开版本。通过「更新保护」查看受影响的世界或创建快照。</p>
    <div className="dl-actions">
      <button className="la-filter" disabled={blocked} onClick={() => void scan()} data-download="updates-local">
        {stage === 'local' ? '读取本机清单中…' : '重新扫描本机'}</button>
      {stage === 'remote'
        ? <button className="la-filter" data-download="updates-stop" onClick={stop}>停止后续批次</button>
        : !!projects.length && <button className="la-filter" disabled={blocked} data-download="updates-online" onClick={() => void online()}>
          {checks.length && checks.length < projects.length ? '继续联网核对' : '联网核对 ' + projects.length + ' 项'}</button>}
      {!!projects.length && <small aria-live="polite">已核对 {checks.length} / {projects.length} · 联网时仅向 Steam 提交这些工坊号</small>}
    </div>
    {message && <p role="alert">{message}</p>}
    {rows?.length === 0 && <p>未读到可比对的本机工坊记录，请检查 Steam 库路径。</p>}
    {!!rows?.length && <>
      <div className="dl-actions" aria-label="更新状态筛选">
        {(['all', 'changed', 'unknown', 'same'] as const).map(key =>
          <button className="la-filter" key={key} aria-pressed={filter === key} data-update-filter={key} onClick={() => setFilter(key)}>
            {key === 'all' ? '全部 ' + rows.length : labels[key] + ' ' + groups[key].length}</button>)}
      </div>
      {protect && <WorkshopProtection row={protect} key={protect.id} disabled={blocked} busy={setProtecting} close={() => setProtect(undefined)}/>}
      <div className="dl-scroll" aria-label="工坊更新结果">
        {!shown.length && <p>没有符合此筛选条件的项目。</p>}
        {shown.map(({ row, status, detail }) => <div className="dl-item dl-record" key={row.id} data-update-state={status}>
          <div><b>{row.title}</b> <small>{labels[status]} · {row.workshopId}</small><small>{detail}</small></div>
          <button className="la-link" disabled={blocked} onClick={() => {
            if (panel.current) panel.current.open = false
            inspect(row.workshopId!)
          }}>核对详情</button>
          {row.workshopId && <button className="la-filter" disabled={blocked} data-update-protect={row.workshopId}
            onClick={() => setProtect(row)}>更新保护</button>}
        </div>)}
      </div>
    </>}
  </details>
}
