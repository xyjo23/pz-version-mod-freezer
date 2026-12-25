import { useEffect, useRef, useState } from 'react'
import type { DownloadEntry } from '../../shared/mod-download'
import type { WorldRow } from '../../shared/world-library'
import type { SnapshotList, SnapshotPlan, SnapshotRequest } from '../../shared/world-snapshots'
import { affectedWorlds, compareLoadout, updateLabel, type UpdateSafety } from '../../shared/update-safety'

const errorText = (err: unknown) => err instanceof Error ? err.message : String(err)
const size = (bytes: number) => {
  const unit = Math.max(0, Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10)))
  return (bytes / 1024 ** unit).toFixed(unit ? 2 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
}

function WorldProtection({ world, report, disabled, busy }: {
  world: WorldRow; report: UpdateSafety; disabled: boolean; busy: (state: boolean) => void
}) {
  const [history, setHistory] = useState<SnapshotList>()
  const [selected, select] = useState('')
  const [plan, setPlan] = useState<SnapshotPlan>()
  const [confirmed, confirm] = useState(false)
  const [message, setMessage] = useState('')
  const [revision, refresh] = useState(0)
  const [job, setJob] = useState('')
  const pending = useRef(false)
  const label = updateLabel(report.workshopId, report.manifest)
  const snapshot = history?.records.find(record => record.id === selected)
  const locked = !!job || disabled
  const delta = snapshot && plan?.action === 'capture' ? compareLoadout(snapshot.modIds, plan.modIds) : null

  useEffect(() => {
    let live = true
    window.vault.worldSnapshots.list({ key: world.key, revision: world.revision }).then(list => {
      if (!live) return
      setHistory(list)
      select(list.records[0]?.id ?? '')
    }).catch(err => { if (live) setMessage(errorText(err)) })
    return () => { live = false }
  }, [world, revision])

  async function run(request?: SnapshotRequest) {
    if (pending.current || locked || (!request && (!plan || !confirmed))) return
    pending.current = true
    busy(true)
    setJob(request ? '正在核对文件和空间…' : '正在复制和验证文件，进度见任务中心…')
    setMessage(''); setPlan(undefined); confirm(false)
    try {
      if (request) setPlan(await window.vault.worldSnapshots.preview(request))
      else if (plan) {
        const result = await window.vault.worldSnapshots.apply(plan.token)
        setMessage(result.message + ' · ' + result.path)
        if (result.snapshotId) { setHistory(undefined); refresh(v => v + 1) }
      }
    } catch (err) { setMessage(errorText(err)) }
    finally { pending.current = false; setJob(''); busy(false) }
  }

  return <>
    {history?.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
    {!!history?.records.length && <label>同一世界的环境快照
      <select disabled={locked || !!plan} value={selected} onChange={e => select(e.target.value)} data-protect-history>
        {history.records.map(r => <option key={r.id} value={r.id}>{new Date(r.createdAt).toLocaleString()} · {r.label} · {r.modIds.length} 项</option>)}
      </select>
    </label>}
    {!plan && <div className="dl-actions">
      <button className="la-filter" data-protect-preview="capture" disabled={locked || !history} onClick={() =>
        void run({ action: 'capture', ref: { key: world.key, revision: world.revision }, label })}>比较并预览更新前快照</button>
      {snapshot && <button className="la-filter" data-protect-preview="restore" disabled={locked} onClick={() =>
        void run({ action: 'restore', id: snapshot.id, label: '工坊 #' + report.workshopId + ' · 回退副本' })}>预览从快照回退</button>}
    </div>}
    {plan && <div data-protect-plan={plan.action}>
      <p><b>{plan.label}</b> · {plan.version} · {plan.modIds.length} 项 MOD · {plan.files} 个文件 · {size(plan.bytes)} · 可用 {size(plan.available)}</p>
      {delta && <p>与所选快照比较，新增 {delta.added.join('、') || '无'}，移除 {delta.removed.join('、') || '无'}，已有项目{delta.reordered ? '顺序变化' : '顺序不变'}。</p>}
      {plan.action === 'capture' && !!plan.changes.length && <p>相对最近快照 · {plan.changes.join(' · ')}</p>}
      <p>来源 · {plan.sourcePath}<br/>写入 · {plan.targetPath}</p>
      {plan.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      <label><input data-protect-confirm type="checkbox" checked={confirmed} disabled={locked}
        onChange={e => confirm(e.target.checked)}/> 已核对来源和写入位置，保留原世界和订阅。</label>
      <div className="dl-actions">
        <button className="la-filter" disabled={locked || !confirmed} data-protect-apply onClick={() => void run()}>
          {plan.action === 'capture' ? '创建更新前快照' : '回退为独立副本'}</button>
        <button className="la-link" disabled={locked} onClick={() => { setPlan(undefined); confirm(false) }}>取消</button>
      </div>
    </div>}
    {(job || message) && <p role="status">{job || message}</p>}
  </>
}

export function WorkshopProtection({ row, disabled, busy, close }: {
  row: DownloadEntry; disabled: boolean; busy: (value: boolean) => void; close(): void
}) {
  const [result, setResult] = useState<{ report: UpdateSafety; worlds: WorldRow[]; warnings: string[] }>()
  const [key, choose] = useState('')
  const [error, setError] = useState('')
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    let live = true
    panel.current?.scrollIntoView({ block: 'nearest' })
    async function load() {
      const report = await window.vault.updateSafety(row.id)
      if (!live) return
      if (report.workshopId !== row.workshopId) throw new Error('项目记录已变化，请重新扫描。')
      const index = await window.vault.worlds.list()
      if (!live) return
      const worlds = affectedWorlds(report, index.worlds)
      setResult({ report, worlds, warnings: index.warnings })
      choose(worlds[0]?.key ?? '')
    }
    load().catch(err => { if (live) setError(errorText(err)) })
    return () => { live = false }
  }, [row])
  const report = result?.report
  const world = result?.worlds.find(w => w.key === key)
  return <section className="ws-protect" ref={panel} data-protect={row.workshopId}>
    <div className="dl-item"><div><b>更新保护 · {row.title}</b></div>
      <button className="la-link" data-protect-close disabled={disabled} onClick={close}>关闭</button></div>
    {!report || !result ? <p role="status">{error || '正在核对受影响版本和世界…'}</p> : <>
      <p>工坊 #{report.workshopId} · 本机安装清单 {report.manifest || '未知'} · Steam 缓存清单 {report.latest || '未知'}</p>
      {row.workshopManifest !== report.manifest && <p>本机清单与上次扫描不同，建议重新扫描后核对更新状态。</p>}
      <p>已知 MOD · {report.modIds.join('、') || '未识别'}</p>
      {report.versions.map(v => <p key={v.target}><b>{v.name} · {v.version}</b> · {v.reasons.join('、')}</p>)}
      {!report.versions.length && <p>未发现明确引用该项目的已登记版本。</p>}
      {!!(report.incomplete.length || result.warnings.length) && <details open><summary>部分范围未能核实，仍可能有其他引用</summary>
        {[...report.incomplete, ...result.warnings].map((warning, i) => <p key={i}>{warning}</p>)}</details>}
      <p>列出命中版本下的单人世界。快照保留当前冻结的环境，文件可能与 Steam 清单不同。回退会生成独立版本，不会改变 Steam 清单或订阅。</p>
      {!!result.worlds.length && <label>选择要保护的世界
        <select disabled={disabled} value={key} onChange={e => choose(e.target.value)} data-protect-world>
          {result.worlds.map(w => <option key={w.key} value={w.key}>{w.versionName} · {w.mode} / {w.name} · {w.modCount} 项</option>)}
        </select></label>}
      {world ? <WorldProtection key={world.key} world={world} report={report} disabled={disabled} busy={busy}/>
        : <p>没有可选的单人世界。历史快照可在首页的环境快照中查看。</p>}
    </>}
  </section>
}
