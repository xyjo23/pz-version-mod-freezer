import { ArrowDown, ArrowUp, FileDiff, GripVertical, LoaderCircle, Plus, RefreshCw, RotateCcw, Server, Share2, ShieldCheck, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { readOnOpen, useInitialRead } from './Preservation'
import { hostFields, iniFields, loadoutFields, newServerDraft, sandboxFields, type ServerField } from '../../shared/server-fields'
import type { ServerChange, ServerCheck, ServerDraft, ServerList, ServerPreview } from '../../shared/server-management'
import './server-workspace.css'

type Props = { target: string; label: string; changed: () => Promise<void>; onShare: (server?: string) => void }
type Kind = 'ini' | 'sandbox'
const pages = ['基本设置', 'MOD 与地图', '沙盒', '其他 INI']
const extra = iniFields.filter(field => !hostFields.includes(field) && !loadoutFields.includes(field))
const date = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })
const message = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const display = (value: string | null) => value === null ? '未设置' : value || '空'

function OrderField({ field, value, change, disabled }: { field: ServerField; value: string; change: (value: string) => void; disabled: boolean }) {
  const dragged = useRef<number | null>(null)
  const [destination, setDestination] = useState<number>()
  const stop = () => {
    dragged.current = null
    setDestination(undefined)
  }
  const parts = value.split(field.key === 'Map' ? /;/ : /[;,]/).map(s => s.trim()).filter(Boolean)
  const swap = (from: number, to: number) => {
    const next = [...parts]
    next.splice(to, 0, ...next.splice(from, 1))
    change(next.join(';'))
  }
  return <div className="server-order">
    <label>{field.label} · {parts.length}
      <textarea data-ini={field.key} rows={3} value={value} placeholder="按加载顺序输入" spellCheck={false}
        onChange={event => change(event.target.value.replace(/\r?\n/g, ';'))} />
    </label>
    <ol onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDestination(undefined)
    }}>{parts.map((id, index) => <li key={index} draggable={!disabled}
      data-drop={destination === index && dragged.current !== null ? dragged.current < index ? 'after' : 'before' : undefined}
      onDragStart={event => {
        dragged.current = index
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-pz-vault-order', field.key)
      }}
      onDragOver={event => {
        if (disabled || dragged.current === null) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setDestination(index === dragged.current ? undefined : index)
      }}
      onDrop={event => {
        if (disabled || dragged.current === null || event.dataTransfer.getData('application/x-pz-vault-order') !== field.key) return
        event.preventDefault()
        if (index !== dragged.current) swap(dragged.current, index)
        stop()
      }}
      onDragEnd={stop}>
      <GripVertical aria-hidden="true" />
      <span>{index + 1}. {id}</span>
      <button aria-label={'上移 ' + id} disabled={!index} onClick={() => swap(index, index - 1)}><ArrowUp /></button>
      <button aria-label={'下移 ' + id} disabled={index === parts.length - 1} onClick={() => swap(index, index + 1)}><ArrowDown /></button>
      <button aria-label={'移除 ' + id} onClick={() => change(parts.filter((_, i) => index !== i).join(';'))}><X /></button>
    </li>)}</ol>
  </div>
}

function NetworkCard({ report }: { report: ServerCheck }) {
  return <section className="la-card" data-server="results">
    <div className="la-split"><h3>本机端口与 Windows 防火墙</h3><small>{date(report.at)}</small></div>
    <div className="la-context">{report.ports.map(port => <div key={port.key}>
      <small>{port.key} · {port.protocol} {port.port}</small>
      <b className={port.state === 'busy' ? 'bad' : port.state === 'free' ? 'ok' : 'caution'}>
        {port.state === 'busy' ? '已有监听' : port.state === 'free' ? '未发现监听' : '占用未知'}
      </b>
    </div>)}</div>
    <div className="la-row">{report.firewall.map(line => <span key={line}>{line}</span>)}</div>
    <p>仅查询本机监听快照和防火墙配置文件。单项规则、路由器映射及外部可达性未知。未打开端口或发起连接。</p>
    {report.warnings.map(note => <p className="caution" key={note}>{note}</p>)}
  </section>
}

export function ServerWorkspace({ target, label, changed, onShare }: Props) {
  const [listing, setListing] = useState<ServerList>()
  const [selection, setSelection] = useState('')
  const [draft, setDraft] = useState<ServerDraft>()
  const [base, setBase] = useState<ServerDraft>()
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState('')
  const [preview, setPreview] = useState<ServerPreview>()
  const [report, setReport] = useState<ServerCheck>()
  const [undo, setUndo] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState('')
  const available = !!target && target !== 'Steam'
  const api = window.vault.servers
  const last = listing?.last
  const reset = () => {
    setPreview(undefined)
    setReport(undefined)
    setError('')
    setNote('')
    setUndo(false)
  }
  const run = async (status: string, task: () => Promise<void>) => {
    if (busy) return
    setBusy(status)
    reset()
    try { await task() }
    catch (e) { setError(message(e)) }
    finally { setBusy('') }
  }
  const open = async (name: string) => {
    setSelection(name)
    setDraft(undefined)
    setFilter('')
    setPage(0)
    const data = name ? await api.read(target, name) : newServerDraft('')
    setDraft(data)
    setBase(data)
  }
  const load = async (name?: string) => {
    const list = await api.list(target)
    setListing(list)
    await open(name && list.names.includes(name) ? name : list.names[0] ?? '')
  }
  const finish = async (result: ServerChange) => {
    setNote(result.message + '\n本机备份目录 ' + result.backupPath)
    await load(result.name)
    await changed()
  }
  const cancelInitialRead = useInitialRead(current => void run('正在读取服务器配置…', async () => {
    await readOnOpen(current, () => load())
  }), available)
  const update = (kind: Kind, key: string, value: string) => {
    if (!draft) return
    reset()
    const next = { ...draft[kind] }
    if (!value && !Object.hasOwn(base![kind], key)) delete next[key]
    else next[key] = value
    setDraft({ ...draft, [kind]: next })
  }
  const kind = page === 2 ? 'sandbox' : 'ini'
  const fields = [hostFields, loadoutFields, sandboxFields, extra][page]
  const visible = fields.filter(f => (f.key + f.label).toLowerCase().includes(filter.trim().toLowerCase()))
  const named = !!draft?.name.trim()
  const valid = named && !busy && !last?.pending
  return <div className="launch-space server-space enter" data-workspace="servers">
    <section className="la-card">
      <div className="la-split">
        <div className="la-head"><Server /><div><h2>服务器配置</h2><small>{label} · 离线编辑，不启动游戏或服务器</small></div></div>
        <button className="la-link" disabled={!!busy} onClick={() => onShare(draft?.revision ? draft.name : undefined)}><Share2 />配置共享 v2</button>
      </div>
      {available ? <div className="server-actions">
        <select data-server="select" aria-label="服务器配置" disabled={!!busy || !listing} value={selection}
          onChange={event => void run('正在载入…', () => open(event.target.value))}>
          <option value="">新建服务器配置</option>
          {listing?.names.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button className="la-filter" data-server="new" disabled={!!busy || !listing} onClick={() => void run('新建…', () => open(''))}><Plus />新建</button>
        <button className="la-filter" disabled={!!busy} onClick={() => {
          cancelInitialRead()
          void run('正在重读…', () => load(selection))
        }}><RefreshCw />重读</button>
        {last && <button className="la-filter" data-server="undo" disabled={!!busy} onClick={() => { reset(); setUndo(!undo) }}><RotateCcw />{last.pending ? '恢复中断变更' : '撤销上次变更'}</button>}
      </div> : <p className="caution">请先切换到本库受管且健康的完整或去重冻结版。Steam 原版和薄版本无法编辑。</p>}
      {available && <small>密码、账号、令牌和未知字段保留在原文件。原始备份可能含机密，请妥善保管。切换或重读配置会放弃未保存的编辑。</small>}
      {last?.pending && <p className="bad">检测到中断的写入，请先核对并恢复 {last.name}。</p>}
      {last && undo && <div className="la-row">
        <span className="caution">恢复「{last.name}」在 {date(last.at)} 变更前的状态？新建的文件将移入备份目录。</span>
        <button className="la-filter" data-server="confirm-undo" disabled={!!busy} onClick={() => void run('正在核对并撤销…', async () => finish(await api.undo(target, last.id)))}>确认撤销</button>
        <button className="la-link" onClick={() => setUndo(false)}>取消</button>
      </div>}
    </section>
    {busy && <div role="status" className="la-message"><LoaderCircle className="spin" />{busy}</div>}
    {error && <div role="alert" className="la-message bad">{error}</div>}
    {note && <div role="status" className="la-message ok">{note}</div>}
    {draft && <fieldset disabled={!!busy}>
      <section className="la-card">
        <div className="server-actions">
          {draft.revision ? <h3>{draft.name}</h3> : <input type="text" data-server="name" aria-label="配置名" value={draft.name}
            maxLength={80} placeholder="输入配置名，无需扩展名" onChange={e => { reset(); setDraft({ ...draft, name: e.target.value }) }} />}
          <button data-server="preflight" className="la-filter" disabled={!named} onClick={() => void run('正在读取本机监听和防火墙…', async () => setReport(await api.preflight(target, draft)))}><ShieldCheck />本机预检</button>
          <button data-server="preview" className="la-main" disabled={!valid} onClick={() => void run('正在复核配置…', async () => setPreview(await api.preview(target, draft)))}><FileDiff />预览变更</button>
        </div>
      </section>
      {report && <NetworkCard report={report} />}
      {preview && <section className="la-card" data-server="changes">
        <h3>{preview.name} · {preview.changes.length ? preview.changes.length + ' 项变更' : '没有变化'}</h3>
        {preview.changes.length > 0 && <div className="server-diff">
          {preview.changes.map(row => <div key={row.file + row.key}>
            <b>{row.file === 'ini' ? 'INI' : '沙盒'} · {row.key}</b><span>{display(row.before)}</span><span className="ok">→ {display(row.after)}</span>
          </div>)}
        </div>}
        {preview.warnings.map(note => <p key={note} className="caution">{note}</p>)}
        {preview.changes.length > 0 && <div className="la-row">
          <button data-server="apply" className="la-main" disabled={!valid} onClick={() => void run('正在复核、备份并写入…', async () => {
            try { await finish(await api.apply(target, preview.token)) }
            catch (e) { setListing(await api.list(target)); throw e }
          })}>确认备份并写入</button>
          <button className="la-link" onClick={() => setPreview(undefined)}>取消</button>
          <small>仅可撤销本版本最近一次变更。</small>
        </div>}
      </section>}
      <section className="la-card">
        <div className="server-actions server-tabs">{pages.map((title, index) => <button key={title} className="la-filter"
          data-server={'tab-' + index} aria-pressed={page === index} onClick={() => { setPage(index); setFilter('') }}>{title}</button>)}
          {page !== 1 && <input value={filter} type="search" aria-label="筛选设置" placeholder="筛选设置或字段名" onChange={event => setFilter(event.target.value)} />}
        </div>
        {page === 1 ? <>
          <p>分号或换行分隔，地图名中的逗号会保留。在同一清单内拖动或使用箭头调整顺序。此处只编辑服务器清单，不更改订阅或安装目录。</p>
          <div className="server-columns">{loadoutFields.map(field => <OrderField key={field.key} field={field} disabled={!!busy} value={draft.ini[field.key] ?? ''}
            change={value => update('ini', field.key, value)} />)}</div>
        </> : <>
          <p>{page === 2 ? 'SandboxVars 仅编辑静态数值与开关。档位和可用选项随游戏版本而异。' : '未设置的项目沿用游戏默认值。'} 仅更改需要的字段。</p>
          <div className="server-columns">
            {visible.map(({ key, label, type, min, max }) => {
              const attrs = { ['data-' + kind]: key, value: draft[kind][key] ?? '', onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => update(kind, key, e.target.value) }
              return <label key={key} title={key}>{label}
                {type === 'boolean' ? <select {...attrs}>
                  {!Object.hasOwn(base![kind], key) && <option value="">未设置</option>}
                  {attrs.value && !['true', 'false'].includes(attrs.value) && <option value={attrs.value}>{attrs.value}</option>}
                  <option value="true">开启</option><option value="false">关闭</option>
                </select> : <input type="text" {...attrs} placeholder={min !== undefined && max !== undefined ? min + ' – ' + max : '未设置'} />}
              </label>
            })}
          </div>
          {!visible.length && <p>当前分组无匹配项。</p>}
        </>}
      </section>
    </fieldset>}
  </div>
}
