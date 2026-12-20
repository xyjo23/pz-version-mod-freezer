import { useState } from 'react'
import { Database, HardDrive, ScanSearch, ShieldCheck, Trash2 } from 'lucide-react'
import type { DedupAudit, DedupPlan } from '../../shared/dedup'
import type { FreezeVersionSummary } from '../../shared/types'
import { useOperation } from './Preservation'

const size = (n: number) => {
  const i = n > 0 ? Math.min(4, Math.floor(Math.log2(n) / 10)) : 0
  return (n / 1024 ** i).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]
}
const actionName = { deduplicate: '接入去重仓库', detach: '恢复为独立副本', recover: '恢复中断的操作' }

export function DedupWorkspace({ versions, managerRoot, changed }: { managerRoot: string; versions: FreezeVersionSummary[]; changed: () => Promise<void> }) {
  const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const candidates = versions.filter(v => v.origin === 'Managed' && v.storageMode !== 'ThinReference'
    && managerRoot && key(v.managerRoot ?? v.freezeRoot.split(/[\\/]/).slice(0, -2).join('/')) === key(managerRoot))
  const [selection, select] = useState('')
  const current = candidates.find(v => v.freezeRoot === selection) ?? candidates.find(v => v.isActive) ?? candidates[0]
  const [plan, setPlan] = useState<DedupPlan>()
  const [audit, setAudit] = useState<DedupAudit>()
  const [confirm, setConfirm] = useState(false)
  const { busy, run, status } = useOperation()
  const api = window.vault.dedup
  const reset = () => {
    setPlan(undefined)
    setAudit(undefined)
    setConfirm(false)
  }
  const inspect = () => run('正在比对游戏基线和共享对象，文件较多时需要几分钟…', async () => {
    reset()
    setPlan(await api.inspect(current.freezeRoot))
  })
  const check = () => run('正在核对整个仓库的文件指纹和引用…', async () => {
    reset()
    setAudit(await api.audit())
  })
  const commit = () => run('正在更新文件与引用关系，请勿关闭…', async () => {
    if (!confirm) return
    reset()
    const result = plan && current?.freezeRoot === plan.target
      ? await (plan.action === 'recover' ? api.recover : api.apply)(plan.target, plan.token)
      : audit ? await api.collect(audit.token) : null
    if (!result) throw new Error('版本已变化，请重新检查。')
    await changed()
    return result.message + ' · ' + result.files + ' 个文件 · ' + size(result.bytes)
  })

  return <section className="preserve lib-tools enter" data-library="dedup">
    <header><div><span className="eyebrow">STORAGE / SHA-256</span><h2>去重仓库</h2>
      <p>同一库内，相同的只读游戏资源通过硬链接共用一份。MOD、存档和运行配置保持独立。</p></div></header>
    {status}
    <fieldset disabled={busy}>
      <div className="pv-columns">
        <article>
          <h3><HardDrive />转换现有版本</h3>
          <select aria-label="目标冻结版" data-dedup="version" disabled={!current} value={current?.freezeRoot ?? ''} onChange={e => { reset(); select(e.target.value) }}>
            {!current && <option value="">没有可选的受管版本</option>}
            {candidates.map(v => <option key={v.freezeRoot} value={v.freezeRoot}>{v.name} · {v.storageMode === 'Deduplicated' ? '已去重' : '完整副本'}{v.isActive ? ' · 当前' : ''}</option>)}
          </select>
          {current && <small>{current.freezeRoot}</small>}
          <div className="pv-actions"><button className="pv-primary" data-dedup="inspect" disabled={!current} onClick={inspect}><ScanSearch />检查此版本</button></div>
        </article>
        <article>
          <h3><Database />检查所有版本</h3>
          <p>统计节省空间、引用和可回收对象。发现损坏时列出受影响版本，方便核对和修复。</p>
          <p className="warning">共享文件被修改会影响其他版本。修改游戏或移出版本库前，请先恢复独立副本。</p>
          <div className="pv-actions"><button className="secondary-button" data-dedup="audit" onClick={check}><ShieldCheck />审计仓库</button></div>
        </article>
      </div>
      {plan && current?.freezeRoot === plan.target && <article className="pv-plan" data-dedup-plan={plan.action}>
        <h3>{actionName[plan.action]}</h3><code>{plan.target}</code>
        <div className="pv-stats"><span>涉及 <b>{plan.files}</b> 个文件 · {size(plan.bytes)}</span>
          {plan.action === 'deduplicate' && <span>可复用 <b>{size(plan.savedBytes)}</b></span>}
          <span>需要 <b>{size(plan.requiredBytes)}</b></span><span>当前可用 {size(plan.availableBytes)}</span></div>
        {plan.blockers.map((s, i) => <p key={i} className="pv-info failure">{s}</p>)}
        {plan.warnings.map((s, i) => <p key={i} className="warning">{s}</p>)}
        {!plan.blockers.length && <>
          <label className="pv-ack"><input data-dedup="confirm" checked={confirm} onChange={e => setConfirm(e.target.checked)} type="checkbox" />已核对版本、空间和共享文件的影响</label>
          <div className="pv-actions"><button data-dedup="apply" disabled={!confirm} className="pv-primary" onClick={commit}>{actionName[plan.action]}</button></div>
        </>}
      </article>}
      {audit && <article className="pv-plan" data-dedup="report">
        <h3>仓库审计 <small>{audit.issues.length ? audit.issues.length + ' 项异常' : '未发现异常'}</small></h3>
        <code>{audit.root}</code>
        <div className="pv-stats"><span>{audit.objects} 个对象 · {size(audit.objectBytes)}</span><span>引用 <b>{audit.references}</b> 次</span>
          <span>已节省 <b>{size(audit.savedBytes)}</b></span><span>可回收 <b>{size(audit.reclaimableBytes)}</b></span></div>
        <div className="lib-scroll">{audit.issues.map((issue, i) => <div key={i} className="lib-record"><b className="warning">{issue.message}</b>
          {issue.hash && <code>{issue.hash}</code>}<p>关联版本 · {issue.affected.join('、') || '无法确认'}</p></div>)}
          {audit.versions.map(v => <p key={v.name}>{v.name} · {v.files} 项引用 · {size(v.bytes)}</p>)}</div>
        {!!audit.reclaimable && !audit.issues.length && <>
          <label className="pv-ack"><input data-dedup="confirm" type="checkbox" checked={confirm} onChange={e => setConfirm(e.target.checked)} />
            确认永久删除仓库中 {audit.reclaimable} 个无引用对象</label>
          <div className="pv-actions"><button data-dedup="collect" className="pv-primary" onClick={commit} disabled={!confirm}><Trash2 />复核并回收</button></div>
        </>}
      </article>}
    </fieldset>
  </section>
}
