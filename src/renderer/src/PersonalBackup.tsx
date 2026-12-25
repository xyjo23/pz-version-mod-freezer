import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArchiveRestore, Archive, ArrowDownToLine, CheckCircle2, LoaderCircle, ShieldAlert, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { PersonalBackupCheck, PersonalBackupPlan, PersonalBackupResult } from '../../shared/personal-backup'
import type { SnapshotCheck, SnapshotInterruption } from '../../shared/world-snapshots'
import type { VaultJob } from '../../shared/task-center'
import type { WorldRow } from '../../shared/world-library'
import './PersonalBackup.css'

type Props = {
  world?: WorldRow
  disabled: boolean
  lock(value: boolean): void
  onCopy(copy: WorldRow, message: string): Promise<void>
}
type Action = PersonalBackupPlan['action']
type Rescue = 'verify' | 'scan' | 'inspect' | 'repair'
type Work = { action: Action | Rescue; started: number; applying: boolean }
const jobTitle = { export: '导出个人备份包', import: '导入个人备份包', verify: '完整检查个人备份包',
  scan: '检查当前版本库的中断记录', inspect: '完整检查环境快照', repair: '复核并补登记环境快照' }
const message = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const size = (bytes: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)))
  return (bytes / 1024 ** index).toFixed(index ? 2 : 0) + ' ' + units[index]
}

function BackupProgress({ work }: { work: Work }) {
  const [seconds, setSeconds] = useState(0)
  const [job, setJob] = useState<VaultJob>()
  useEffect(() => {
    let active = true
    let timer: number
    const tick = async () => {
      setSeconds(Math.floor((Date.now() - work.started) / 1000))
      if (work.applying) {
        try {
          const { jobs } = await window.vault.tasks.list()
          if (active) setJob(jobs.find(row => row.kind === 'preservation' && row.title === jobTitle[work.action] &&
            row.started >= work.started && row.state === 'running'))
        } catch { /* A missing progress sample does not change the actual operation. */ }
      }
      if (active) timer = window.setTimeout(tick, 1000)
    }
    void tick()
    return () => { active = false; window.clearTimeout(timer) }
  }, [work])
  return <div className="pb-progress">
    <strong role="status"><LoaderCircle className="spin" />{job?.phase || (work.applying ? jobTitle[work.action] : '选择文件并核对环境和空间')}</strong>
    <progress aria-label="本阶段进度" max={job?.totalBytes || 1} value={job?.totalBytes ? job.completedBytes : undefined} />
    <span>已用时 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒
      {!!job?.totalBytes && <> · {size(job.completedBytes)} / {size(job.totalBytes)}</>}
      {!!job?.bytesPerSecond && <> · {size(job.bytesPerSecond)}/秒</>}
    </span>
    <p>完整环境可能包含数万个文件。请保持启动器打开，等待校验完成。</p>
  </div>
}

function Preview({ plan }: { plan: PersonalBackupPlan }) {
  const restore = plan.action === 'import'
  return <div data-personal-plan={plan.action}>
    <strong>{plan.mode} / {plan.name}</strong>
    <p>版本 {plan.version} · Build {plan.buildId || '未知'}{restore && ' · ' + new Date(plan.createdAt).toLocaleString('zh-CN', { hour12: false })}</p>
    <div className="pb-metrics">
      <div>文件数量<b>{plan.files.toLocaleString()}</b></div>
      <div>原始大小<b>{size(plan.bytes)}</b></div>
      {plan.packageBytes !== null && <div>备份包大小<b>{size(plan.packageBytes)}</b></div>}
      <div>目标可用空间<b>{size(plan.available)}</b></div>
    </div>
    <dl>
      <dt>{restore ? '备份文件' : '所选世界'}</dt><dd data-personal-source>{plan.sourcePath}</dd>
      <dt>{restore ? '新版本目录' : '导出到'}</dt><dd data-personal-target>{plan.targetPath}</dd>
      {plan.heap && <><dt>Java 内存</dt><dd>{plan.heap}</dd></>}
    </dl>
    {!!plan.modIds.length && <details>
      <summary>查看启用顺序 · {plan.modIds.length} 个 MOD</summary>
      <ol>{plan.modIds.map((id, i) => <li key={i}>{id}</li>)}</ol>
    </details>}
    {plan.components.length > 0 && <details>
      <summary>隔离组件 · {plan.components.length} 项</summary>
      <ul>{plan.components.map((text, i) => <li key={i}>{text}</li>)}</ul>
    </details>}
    {!!plan.warnings.length && <ul className="pb-notes">{plan.warnings.map((text, i) => <li key={i}>{text}</li>)}</ul>}
  </div>
}

export function PersonalBackup({ world, disabled, lock, onCopy, onRepair, requestedBackup }: Props & { onRepair(): void; requestedBackup?: () => void }) {
  const [open, setOpen] = useState(false)
  const [work, setWork] = useState<Work>()
  const [plan, setPlan] = useState<PersonalBackupPlan>()
  const [confirmed, setConfirmed] = useState(false)
  const [result, setResult] = useState<PersonalBackupResult>()
  const [error, setError] = useState('')
  const [report, setReport] = useState<PersonalBackupCheck>()
  const [leftovers, setLeftovers] = useState<SnapshotInterruption[]>()
  const [snapshot, setSnapshot] = useState<SnapshotCheck & { path: string }>()
  const [repaired, setRepaired] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const alive = useRef(false)
  const busy = disabled || !!work
  useLayoutEffect(() => {
    alive.current = true
    return () => { alive.current = false; lock(false) }
  }, [lock])
  useLayoutEffect(() => {
    if (open) dialog.current?.showModal()
  }, [open])

  useEffect(() => {
    if (!busy && requestedBackup) { setOpen(true); requestedBackup() }
  }, [busy, requestedBackup])

  const reset = () => {
    setPlan(undefined)
    setConfirmed(false)
    setError('')
    setResult(undefined)
    setReport(undefined)
    setLeftovers(undefined)
    setSnapshot(undefined)
    setRepaired('')
  }
  const rescue = async (action: Rescue, item?: SnapshotInterruption) => {
    if (busy) return
    setError('')
    setReport(undefined)
    setRepaired('')
    setSnapshot(undefined)
    setLeftovers(undefined)
    lock(true)
    setWork({ action, started: Date.now(), applying: true })
    try {
      const api = window.vault.worldSnapshots
      if (action === 'verify') {
        const result = await window.vault.personalBackup.verify()
        if (result && alive.current) setReport(result)
      } else if (action === 'scan') {
        const rows = await api.interruptions()
        if (alive.current) setLeftovers(rows)
      } else if (action === 'inspect' && item?.pendingId) {
        const checked = await api.verify(item.pendingId, true)
        if (alive.current) setSnapshot({ ...checked, path: item.path })
      } else if (action === 'repair' && snapshot?.token) {
        const result = await api.repairIndex(snapshot.token, true)
        if (alive.current) { setRepaired(result); onRepair() }
      }
    } catch (error) {
      if (alive.current) setError(message(error))
    } finally {
      if (alive.current) { setWork(undefined); lock(false) }
    }
  }
  const run = async (action: Action, preview?: PersonalBackupPlan) => {
    if (busy || (preview && !confirmed) || (action === 'export' && !world)) return
    reset()
    lock(true)
    setWork({ action, started: Date.now(), applying: !!preview })
    try {
      const api = window.vault.personalBackup
      if (!preview) {
        const next = await api.preview(action === 'import' ? { action } :
          { action, ref: { key: world!.key, revision: world!.revision } })
        if (alive.current && next) setPlan(next)
      } else {
        const done = await api.apply(preview.token, confirmed)
        if (!alive.current) return
        setResult(done)
        if (done.world) {
          dialog.current?.close()
          await onCopy(done.world, done.message + ' 请核对新副本的存档位置和 MOD 清单，再决定是否启动。')
        }
      }
    } catch (e) {
      if (alive.current) setError(message(e))
    } finally {
      if (alive.current) { setWork(undefined); lock(false) }
    }
  }
  const restore = plan?.action === 'import'
  return <>
    <button type="button" data-world-action="personal" disabled={busy} aria-haspopup="dialog"
      onClick={() => { reset(); setOpen(true) }}><Archive />个人备份包</button>
    {open && createPortal(<dialog ref={dialog} data-personal-dialog className="pb-dialog" aria-modal="true" aria-labelledby="pb-title"
      onCancel={event => { if (busy) event.preventDefault() }} onClose={() => setOpen(false)}>
      <header>
        <Archive /><h2 id="pb-title">{plan ? restore ? '预览导入' : '预览导出' : '个人备份包'}</h2><code>.pzbackup</code>
        <button type="button" data-personal-close disabled={busy} aria-label="关闭个人备份包" onClick={() => dialog.current?.close()}><X /></button>
      </header>
      <div className="pb-body" aria-busy={!!work}>
        {work ? <BackupProgress work={work} /> : result ? <div role="status" data-personal-success>
          <strong><CheckCircle2 />{result.message}</strong>
          <p>备份包大小 {size(result.packageBytes)}。妥善保管文件，换电脑后可从首页的「个人备份包」导入。</p>
          <code>{result.path}</code>
        </div> : plan ? <Preview plan={plan} /> : report || leftovers || snapshot || repaired ? <div className="pb-recovery">
          {report && <>
            <strong data-personal-verified><CheckCircle2 />完整性检查通过 · {report.name}</strong>
            <p>{report.version} · {report.files.toLocaleString()} 个文件 · {size(report.bytes)}。已逐文件解压核验，尚未创建副本。</p>
            <code>{report.path}</code>
            {report.warnings.map(note => <p key={note}>{note}</p>)}
            {report.blocked && <p role="alert">当前无法恢复。{report.blocked}</p>}
            {report.plan && <button type="button" data-personal-restore-preview disabled={busy}
              onClick={() => { setConfirmed(false); setPlan(report.plan) }}>预览恢复到新版本</button>}
          </>}
          {leftovers && <>
            <strong>当前版本库 · {leftovers.length} 项待核对</strong>
            <p>未改动任何文件。导出中断的 .partial 文件需另行选择检查。</p>
            {leftovers.map(row => <div key={row.path}>
              <code>{row.path}</code><p>{row.reason}</p>
              {row.pendingId && <button type="button" disabled={busy} data-pending-check onClick={() => void rescue('inspect', row)}>完整检查快照</button>}
            </div>)}
          </>}
          {snapshot && <>
            <strong>快照校验通过 · {snapshot.label}</strong>
            <code>{snapshot.path}</code>
            <p>{snapshot.files.toLocaleString()} 个文件 · {size(snapshot.bytes)}。补登记只会重建缺失的快照索引，请核对来源。</p>
            {snapshot.warnings.map(note => <p key={note}>{note}</p>)}
            <button type="button" data-pending-repair disabled={busy || !snapshot.token} onClick={() => void rescue('repair')}>确认复核并补登记</button>
          </>}
          {repaired && <p role="status">{repaired}</p>}
          <button type="button" disabled={busy} onClick={reset}>返回</button>
        </div> : <>
          <strong>迁移一个单人世界和完整游戏环境</strong>
          <p>包含所选世界、完整游戏、全部本地 MOD、支持的配置、Java 内存设置和隔离组件。导入会新增独立版本，保留原世界和订阅，不继承组件信任，也不会自动启动游戏。</p>
          <div className="pb-choices">
            <button type="button" data-personal-export disabled={busy || !world} onClick={() => void run('export')}>
              <ArrowDownToLine /><b>导出当前世界</b>
              <span>{world ? world.mode + ' / ' + world.name + ' · ' + world.version : '请先在首页选择一个世界'}</span>
            </button>
            <button type="button" data-personal-import disabled={busy} onClick={() => void run('import')}>
              <ArchiveRestore /><b>导入备份包</b><span>选择文件，预览新版本和所需空间</span>
            </button>
          </div>
          <div className="pb-choices">
            <button type="button" data-personal-verify disabled={busy} onClick={() => void rescue('verify')}>
              <CheckCircle2 /><b>完整检查备份包</b><span>只读校验 .pzbackup 或 .partial，确认后可恢复副本</span>
            </button>
            <button type="button" data-personal-scan disabled={busy} onClick={() => void rescue('scan')}>
              <ShieldAlert /><b>排查中断记录</b><span>查找暂存目录、快照索引缺失和可补登记的快照</span>
            </button>
          </div>
          <div className="pb-caution"><ShieldAlert />文件未加密，包含可执行程序和个人数据。请勿公开分享，只导入自己的可信备份。</div>
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
      {plan && <footer>
        <label><input type="checkbox" data-personal-confirm checked={confirmed} disabled={busy}
          onChange={event => setConfirmed(event.target.checked)} />
          {restore ? '我确认这是自己的可信备份，同意将游戏和 MOD 恢复到新版本。' : '我知道备份包未加密，含有游戏文件和个人数据，仅供自己使用。'}
        </label>
        <div>
          <button type="button" data-personal-back disabled={busy} onClick={reset}>返回</button>
          <button type="button" data-personal-apply disabled={busy || !confirmed} onClick={() => void run(plan.action, plan)}>
            {restore ? '校验并导入新版本' : '导出备份包'}
          </button>
        </div>
      </footer>}
    </dialog>, document.body)}
  </>
}
