import { JobMeter } from './TaskCenter'
import type { VaultJob } from '../../shared/task-center'
import { PendingReview, VolumeReminder, type OpenRecovery } from './ProtectionStatus'
import type { RecoveryIndex } from '../../shared/care'
import { Archive, HardDrive, History, RefreshCw, ShieldCheck, Trash2, Wrench } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AutoPolicy, BackupSpace, BackupSpaceItem } from '../../shared/care'
import type { InterruptedItem } from '../../shared/interrupted-maintenance'
import { useOperation } from './Preservation'
import './care.css'

const size = (bytes: number) => {
  const unit = Math.min(4, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)))
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B','KiB','MiB','GiB','TiB'][unit]
}
const categories = { snapshot: '环境快照', world: '单档备份', other: '其余目录' }
const operations = { mod: '受管 MOD', zombie: 'ZombieBuddy', thin: '薄版维护' }

export function ExitBackupSettings() {
  const [policy, setPolicy] = useState<AutoPolicy>()
  const [issue, setIssue] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let cancelled = false
    window.vault.care?.policy().then(p => { if (!cancelled) setPolicy(p) })
      .catch(() => setIssue('无法读取退出备份设置，请检查启动器配置目录。'))
    return () => { cancelled = true }
  }, [])
  const update = async (p: AutoPolicy) => {
    setSaving(true)
    setIssue('')
    try { setPolicy(await window.vault.care.configure(p)) }
    catch { setIssue('设置未保存，请等待其他任务完成后重试。') }
    finally { setSaving(false) }
  }
  return <>
    {policy && <div className="care-settings">
      <button className={'setting-row ' + (policy.enabled ? 'enabled' : '')} disabled={saving}
        data-care="toggle" role="switch" aria-checked={policy.enabled} onClick={() => void update({ ...policy, enabled: !policy.enabled })}>
        <div><b>游戏退出时自动备份</b><span>保持启动器运行。受管冻结版正常退出后，备份本次确认进入并保存过的单人世界。下次启动游戏生效。</span></div>
        <span className="toggle"><i /></span>
      </button>
      <label>每个世界保留
        <select data-care="keep" disabled={saving} value={policy.keep}
          onChange={event => void update({ ...policy, keep: Number(event.target.value) })}>
          {Array.from({ length: 30 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 份</option>)}
        </select>
      </label>
      <small>新备份核验成功后，超出份数的旧自动备份会永久删除。手动备份、恢复前备份和快照独立保留。</small>
    </div>}
    {issue && <p role="alert">{issue}</p>}
  </>
}

export function CareWorkspace({ changed, manager, target, open, scanJob }: {
  scanJob?: VaultJob
  changed(): Promise<void>; manager: string; target: string; open: OpenRecovery
}) {
  const [cancelIssue, setCancelIssue] = useState('')
  const [page, setPage] = useState(0)
  const [index, setIndex] = useState<RecoveryIndex>()
  const [items, setItems] = useState<InterruptedItem[]>()
  const [chosen, choose] = useState<InterruptedItem>()
  const [space, setSpace] = useState<BackupSpace>()
  const [selected, select] = useState<BackupSpaceItem>()
  const [filter, setFilter] = useState('all')
  const [accepted, accept] = useState(false)
  const { busy, run, status } = useOperation()
  const reset = () => { choose(undefined); select(undefined); accept(false) }
  const overview = () => run('只读检查本库的操作记录、暂存目录和中断历史…', async () => {
    reset()
    setIndex(undefined)
    const result = await window.vault.care.overview()
    if (result.manager !== manager) throw Error('版本库已变化，请重新打开维护工具。')
    setIndex(result)
  })
  const inspect = () => run('正在核对操作记录和备份…', async () => {
    reset()
    setItems(undefined)
    setItems(await window.vault.interrupted.scan())
  })
  const recover = () => chosen && accepted && run('正在复核并恢复，期间请保持游戏关闭…', async () => {
    reset()
    setItems(undefined)
    setIndex(undefined)
    const message = await window.vault.interrupted.apply(chosen.token, true)
    try {
      await changed()
      setItems(await window.vault.interrupted.scan())
    } catch { return message + ' 后续刷新未完成，请重新检查中断记录。' }
    return message
  })
  const scan = () => run('正在统计本库的文件大小，大型快照可能需要几分钟…', async () => {
    reset()
    setCancelIssue('')
    setPage(0)
    setSpace(undefined)
    setSpace(await window.vault.care.space())
  })
  const recycle = () => selected && space && accepted && run('正在核验所选备份和最新保留副本…', async () => {
    reset()
    setSpace(undefined)
    setIndex(undefined)
    const message = await window.vault.care.recycle(space.token, selected.id, true)
    try { setSpace(await window.vault.care.space()) }
    catch { return message + ' 后续统计未完成，请重新统计磁盘占用。' }
    return message
  })
  const rows = space?.items ?? []
  const visible = rows.filter(row => filter === 'all' || row.category === filter)
  const lastPage = Math.max(0, Math.ceil(visible.length / 50) - 1)
  const currentPage = Math.min(page, lastPage)
  return <section className="preserve enter care" data-panel="care">
    <header><div><span className="eyebrow">RECOVERY</span><h2>中断恢复与备份空间</h2>
      <p>先退出游戏，再检查当前版本库。扫描不会移动文件。</p></div></header>
    {manager && <VolumeReminder manager={manager} refresh={space?.free} />}
    <article className="va-pending">
      <div><h3>全部中断线索</h3><p>汇总当前库的迁移、存档、快照、去重、增量、修复和组件维护记录。只读检查，不会自动恢复。</p></div>
      <button className="pv-link" disabled={busy} data-care="overview" onClick={overview}><History />检查全部中断</button>
    </article>
    {index && <PendingReview index={index} target={target} open={open} inspect={inspect} busy={busy}/>}
    <div className="pv-columns care-tiles">
      <article><h3><History />中断恢复</h3>
        <p>检查受管 MOD、ZombieBuddy 安装和薄版维护未完成的操作。</p>
        <button data-care="scan" disabled={busy} className="pv-link" onClick={inspect}><Wrench />检查中断记录</button>
      </article>
      <article><h3><HardDrive />备份空间</h3>
        <p>统计单档备份、环境快照和迁移记录。逐项核验后可移入回收站。</p>
        <button className="pv-link" disabled={busy} data-care="space" onClick={scan}><RefreshCw />统计磁盘占用</button>
      </article>
    </div>
    {status}
    {scanJob && <article><JobMeter job={scanJob} />
      <button className="pv-link" data-care="cancel-scan" disabled={!scanJob.commands.includes('cancel')} onClick={() => {
        void window.vault.tasks.command(scanJob.id, 'cancel').catch(() => setCancelIssue('任务状态已变化，请重新查看统计结果。'))
      }}>取消统计</button>{cancelIssue && <p>{cancelIssue}</p>}</article>}
    {items && !items.length && <div className="pv-info done" data-care="clear"><ShieldCheck />未发现以上三类中断记录。</div>}
    {items?.map(item => <article key={item.path} data-care="entry">
      <h3>{operations[item.kind]}<small>{item.action === 'finish' ? '可完成' : item.action === 'rollback' ? '可回退' : '需手动核对'}</small></h3>
      <code>{item.path}</code><p>{item.detail}</p>
      {item.action !== 'manual' && item.token && <button className="pv-link" disabled={busy}
        onClick={() => { reset(); choose(item) }}>核对恢复方案</button>}
    </article>)}
    {chosen && <article className="pv-plan"><h3>确认{chosen.action === 'finish' ? '完成登记' : '回退变更'}</h3>
      <code>{chosen.root}</code><p>{chosen.detail}</p>
      <label className="pv-ack"><input type="checkbox" checked={accepted} onChange={e => accept(e.target.checked)} />已核对版本和操作，允许按上述方案恢复。</label>
      <div className="pv-actions"><button className="pv-primary" disabled={!accepted || busy} onClick={recover}>确认恢复</button>
        <button className="pv-link" onClick={reset}>取消</button></div></article>}
    {space && <article>
      <h3><Archive />备份和快照<small>磁盘可用 {size(space.free)}</small></h3>
      <code>{space.root}</code>
      <div className="care-summary">{['all', ...Object.keys(categories)].map(key =>
        <button key={key} aria-pressed={filter === key} onClick={() => { reset(); setPage(0); setFilter(key) }}>
          <small>{key === 'all' ? '合计' : categories[key as keyof typeof categories]}</small>
          <b>{size(rows.filter(row => key === 'all' || row.category === key).reduce((n, r) => n + r.bytes, 0))}</b>
        </button>)}</div>
      <p>按文件大小相加，不含自选位置的个人备份包、单档 ZIP 或系统回收站。共享文件可能重复计入，实际释放空间取决于系统。</p>
      {space.warnings.map((w, i) => <p className="risk" key={i}>{w}</p>)}
      {selected && <div className="pv-plan care-confirm">
        <h3>移入系统回收站</h3><b>{selected.title}</b>
        <code>{selected.directoryName}</code>
        <p>{new Date(selected.date).toLocaleString()} · {size(selected.bytes)} · {selected.files} 个文件</p>
        <label className="pv-ack"><input data-care="ack" type="checkbox" checked={accepted} onChange={e => accept(e.target.checked)} />
          我确认移出这一份备份，已核对其他保留副本。</label>
        <div className="pv-actions"><button data-care="recycle" className="pv-primary" disabled={!accepted || busy} onClick={recycle}>核验并移入回收站</button>
          <button className="pv-link" data-care="cancel" onClick={reset}>取消</button></div>
      </div>}
      {lastPage > 0 && <div className="pv-actions">
        <button className="pv-link" disabled={!currentPage || busy} onClick={() => { reset(); setPage(currentPage - 1) }}>上一页</button>
        <span>{currentPage + 1} / {lastPage + 1} · 共 {visible.length} 项</span>
        <button className="pv-link" disabled={currentPage === lastPage || busy} onClick={() => { reset(); setPage(currentPage + 1) }}>下一页</button>
      </div>}
      <div className="pv-list">{visible.slice(currentPage * 50, (currentPage + 1) * 50).map(row => <div key={row.id} title={row.directoryName} className="care-row">
        <div><b>{row.title}</b><small>{row.date ? new Date(row.date).toLocaleString() : categories[row.category]} · {size(row.bytes)} · {row.files} 个文件</small></div>
        {row.protected ? <small>{row.protected}</small> :
          <button className="pv-link warning" data-care="preview" disabled={busy} onClick={() => { reset(); select(row) }}><Trash2 />清理预览</button>}
      </div>)}</div>
      {!visible.length && <p>此分类下没有记录。</p>}
    </article>}
  </section>
}
