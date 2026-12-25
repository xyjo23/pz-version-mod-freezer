import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, Copy, FileClock, History, LoaderCircle } from 'lucide-react'
import type { WorldRow } from '../../shared/world-library'
import type { SnapshotList, SnapshotPlan, SnapshotRequest } from '../../shared/world-snapshots'
import './WorldHistory.css'
import { PersonalBackup } from './PersonalBackup'

type Action = SnapshotRequest['action']
type Props = {
  world?: WorldRow
  requestedBackup?: () => void
  backupAction: ReactNode
  disabled: boolean
  lock(value: boolean): void
  onCopy(copy: WorldRow, message: string): Promise<void>
}

const operation = { capture: '创建环境快照', restore: '恢复为独立版本', trial: '创建试运行副本' }
const displayError = (error: unknown) => error instanceof Error ? error.message : String(error)
const timestamp = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const elapsed = (start: number) => ((performance.now() - start) / 1000).toFixed(1) + ' 秒'
const formatBytes = (value: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
  return (value / 1024 ** index).toFixed(index ? 2 : 0) + ' ' + units[index]
}

type Job = { task: 'preview' | 'apply' | 'verify'; start: number }
function Activity({ task, start }: Job) {
  const [duration, setDuration] = useState(() => elapsed(start))
  useEffect(() => {
    const timer = window.setInterval(() => setDuration(elapsed(start)), 1000)
    return () => window.clearInterval(timer)
  }, [start])
  return <div className="wh-activity" role="status">
    <LoaderCircle className="spin" />{task === 'preview' ? '正在核对环境、文件和可用空间' :
      task === 'verify' ? '正在逐文件核验快照，可在任务中心查看进度' : '正在复制并校验文件，可在任务中心查看进度'} · {duration}
  </div>
}

function Environment({ changes, modIds }: { changes: string[]; modIds: string[] }) {
  return <>
    {changes.length > 0 && <div data-snapshot-changes>
      <b>与上一次快照的环境差异</b>
      <ul>{changes.map((text, i) => <li key={i}>{text}</li>)}</ul>
    </div>}
    {modIds.length > 0 && <details>
      <summary>查看 MOD 清单 · {modIds.length}</summary>
      <ol>{modIds.map((name, i) => <li key={i}>{name}</li>)}</ol>
    </details>}
  </>
}

export function WorldHistory({ world, requestedBackup, backupAction, disabled, lock, onCopy }: Props) {
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState(!world)
  const [list, setList] = useState<SnapshotList>()
  const [backup, setBackup] = useState<{ date?: string; failed: boolean }>()
  const [refresh, setRefresh] = useState(0)
  const [listError, setListError] = useState('')
  const [selectedId, select] = useState('')
  const [label, setLabel] = useState('')
  const [plan, setPlan] = useState<SnapshotPlan>()
  const [confirmed, confirm] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [job, setJob] = useState<Job>()
  const alive = useRef(false)
  const locked = disabled || !!job
  const selected = list?.records.find(record => record.id === selectedId)
  const current = !!world && !all && !selectedId
  const showHistory = !all || open

  useLayoutEffect(() => {
    alive.current = true
    return () => { alive.current = false; lock(false) }
  }, [lock])

  useEffect(() => {
    if (!showHistory) return
    let active = true
    const ref = world && !all ? { key: world.key, revision: world.revision } : undefined
    window.vault.worldSnapshots.list(ref).then(result => {
      if (!active) return
      setList(result)
      if (ref) setBackup({ date: result.lastBackupAt, failed: result.warnings.length > 0 })
    }).catch(e => {
      if (!active) return
      if (ref) setBackup({ failed: true })
      setListError(displayError(e))
    })
    return () => { active = false }
  }, [world, all, refresh, showHistory])

  const reset = (id = '') => {
    setPlan(undefined)
    confirm(false)
    select(id)
    setLabel('')
    setMessage('')
    setError('')
  }
  const reload = (global: boolean, id = '') => {
    reset(id)
    setAll(global)
    setList(undefined)
    setListError('')
    setRefresh(n => n + 1)
  }
  const toggle = () => {
    if (all) reload(!world)
    else reset()
    setOpen(!open)
  }
  const verify = async () => {
    if (locked || !selected) return
    setMessage('')
    setError('')
    lock(true)
    setJob({ task: 'verify', start: performance.now() })
    try {
      const result = await window.vault.worldSnapshots.verify(selected.id, false)
      if (alive.current) {
        setMessage('快照已逐文件核验 · ' + result.files.toLocaleString() + ' 个文件 · ' + formatBytes(result.bytes))
        setError(result.warnings.join(' '))
      }
    } catch (e) {
      if (alive.current) setError(displayError(e))
    } finally {
      if (alive.current) { lock(false); setJob(undefined) }
    }
  }
  const preview = async (action: Action) => {
    if (locked) return
    let request: SnapshotRequest
    if (action === 'restore') {
      if (!selected) return
      request = { action, id: selected.id, label: label.trim() }
    } else {
      if (!current) return
      request = { action, ref: { key: world.key, revision: world.revision }, label: label.trim() }
    }
    setOpen(true)
    setMessage('')
    setError('')
    confirm(false)
    lock(true)
    setJob({ task: 'preview', start: performance.now() })
    try {
      const result = await window.vault.worldSnapshots.preview(request)
      if (alive.current) setPlan(result)
    } catch (e) {
      if (alive.current) setError(displayError(e))
    } finally {
      if (alive.current) { lock(false); setJob(undefined) }
    }
  }
  const apply = async () => {
    if (locked || !confirmed || !plan) return
    const start = performance.now()
    lock(true)
    setJob({ task: 'apply', start })
    try {
      const result = await window.vault.worldSnapshots.apply(plan.token)
      if (!alive.current) return
      const notice = result.message + '耗时 ' + elapsed(start)
      if (result.world) {
        await onCopy(result.world, notice + '。请核对副本的写入位置和 MOD 状态。')
      } else {
        reload(!world, result.snapshotId)
        setMessage(notice)
      }
    } catch (e) {
      if (alive.current) setError(displayError(e))
    } finally {
      if (alive.current) {
        setPlan(undefined)
        confirm(false)
        lock(false)
        setJob(undefined)
      }
    }
  }

  return <div className="world-history" data-world-history>
    <div className="wh-bar">
      {world && <>
        <span data-world-backup><FileClock />最近存档备份
          {backup?.date ? <time dateTime={backup.date}>{timestamp(backup.date)}</time> :
            <b>{backup ? backup.failed ? '未能确认' : '暂无' : all ? '未读取' : '读取中…'}</b>}
        </span>
        {backupAction}
      </>}
      <button type="button" data-world-action="history" disabled={locked} aria-expanded={open} onClick={toggle}>
        <History />环境快照{list && !all ? ' · ' + list.records.length : ''}<ChevronDown />
      </button>
      {!open && world && <button type="button" data-world-action="trial" disabled={locked}
        title="预览复制当前世界及其环境，确认后生成独立版本" onClick={() => void preview('trial')}><Copy />复制试运行</button>}
      <PersonalBackup requestedBackup={requestedBackup} world={world} disabled={locked} lock={lock} onCopy={onCopy} onRepair={() => reload(true)} />
    </div>
    {open && <div className="wh-panel" data-snapshot-panel aria-busy={!!job}>
      <div className="wh-sidebar">
        <div className="wh-row">
          <b>{all ? '所有世界' : '本世界历史'}</b>
          {world && <button type="button" data-snapshot-all disabled={locked} onClick={() => reload(!all)}>{all ? '返回本世界' : '查看全部'}</button>}
        </div>
        <div className="wh-list">
          {world && !all && <button type="button" data-snapshot-current aria-pressed={current} disabled={locked} onClick={() => reset()}>
            <b>当前世界 · {world.name}</b><span>{world.versionName} · {world.modCount} 个 MOD</span>
          </button>}
          {list?.records.map(row => <button type="button" data-snapshot-record={row.id} key={row.id} aria-pressed={row.id === selectedId}
            disabled={locked} onClick={() => reset(row.id)} title={row.sourcePath}>
            <b>{row.label}</b>
            <span>{timestamp(row.createdAt)} · {row.modIds.length} 个 MOD</span>
            {all && <span>{row.name} · {row.mode} · {row.versionName}</span>}
          </button>)}
        </div>
        {listError ? <p role="alert" className="wl-error">{listError} <button type="button" disabled={locked} onClick={() => reload(all)}>重试</button></p> :
          !list ? <p role="status">正在读取历史…</p> : !list.records.length && <p>暂无环境快照</p>}
        {list?.warnings.map((text, i) => <p className="wl-warning" key={i}>{text}</p>)}
      </div>
      <div className="wh-detail">
        {message && <p className="wl-success" role="status" data-snapshot-success>{message}</p>}
        {error && <p role="alert" className="wl-error">{error}</p>}
        {plan ? <div data-snapshot-plan={plan.action}>
          <b>{operation[plan.action]} · {plan.label}</b>
          <p>{plan.name} · {plan.mode} · {plan.version} · Build {plan.buildId}</p>
          <dl>
            <dt>来源</dt><dd data-snapshot-source>{plan.sourcePath}</dd>
            <dt>写入位置</dt><dd data-snapshot-target>{plan.targetPath}</dd>
            <dt>需要复制</dt><dd>{formatBytes(plan.bytes)} · {plan.files.toLocaleString()} 个文件 · 可用 {formatBytes(plan.available)}</dd>
          </dl>
          <Environment changes={plan.changes} modIds={plan.modIds} />
          {plan.warnings.map((text, i) => <p key={i} className="wl-warning">{text}</p>)}
          <label className="wh-confirm">
            <input type="checkbox" data-snapshot-confirm checked={confirmed} disabled={locked} onChange={event => confirm(event.target.checked)} />
            {plan.action === 'capture' ? '已核对来源和空间，保存独立快照。' : '已核对来源和空间，创建独立版本，保留原世界。试运行需另行确认。'}
          </label>
          <div className="wh-row">
            <button type="button" className="wh-primary" data-snapshot-apply disabled={locked || !confirmed} onClick={() => void apply()}>{operation[plan.action]}</button>
            <button type="button" data-snapshot-cancel disabled={locked} onClick={() => { setPlan(undefined); confirm(false) }}>取消</button>
          </div>
        </div> : <>
          {selected ? <>
            <b>{selected.label} · {selected.mode} / {selected.name}</b>
            <p>{selected.versionName} · {selected.version} · Build {selected.buildId} · {formatBytes(selected.bytes)} · {selected.files.toLocaleString()} 个文件</p>
            <dl>
              <dt>原始位置</dt><dd>{selected.sourcePath}</dd>
              <dt>快照目录</dt><dd data-snapshot-folder>{selected.folder}</dd>
            </dl>
            <Environment changes={selected.changes} modIds={selected.modIds} />
          </> : current ? <>
            <b>{world.mode} / {world.name} · {world.version} · Build {world.buildId}</b>
            <dl><dt>写入位置</dt><dd>{world.savePath}</dd></dl>
            <p>快照保存当前世界、游戏文件、MOD 和配置。恢复和试运行都会创建独立版本，原世界保留。</p>
          </> : <p>选择一份快照查看详情。即使原世界已移除，也可以恢复到独立版本。</p>}
          {(selected || current) && <>
            <label className="wh-label">{selected ? '副本名称' : '快照或副本名称'}
              <input data-snapshot-label value={label} maxLength={90} disabled={locked} placeholder="留空自动命名" onChange={event => setLabel(event.target.value)} />
            </label>
            <div className="wh-row">
              {selected ? <>
                <button type="button" className="wh-primary" data-snapshot-preview="restore" disabled={locked}
                  onClick={() => void preview('restore')}>预览恢复副本</button>
                <button type="button" data-snapshot-verify disabled={locked} onClick={() => void verify()}>完整检查快照</button>
              </> : <>
                <button type="button" className="wh-primary" data-snapshot-preview="capture" disabled={locked} onClick={() => void preview('capture')}>预览创建快照</button>
                <button type="button" data-snapshot-preview="trial" disabled={locked} onClick={() => void preview('trial')}><Copy />预览复制试运行</button>
              </>}
            </div>
          </>}
        </>}
        {job && <Activity start={job.start} task={job.task} />}
      </div>
    </div>}
  </div>
}
