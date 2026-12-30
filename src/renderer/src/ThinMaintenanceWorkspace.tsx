import { Archive, Copy, Link2, RefreshCw, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import type { ThinAction, ThinCatalog, ThinPlan } from '../../shared/thin-maintenance'
import { readOnOpen, useInitialRead, useOperation } from './Preservation'

const titles = { archive: '移入归档', materialize: '生成独立完整版', rebind: '重新绑定全部关联薄版' }
const modes = { FullCopy: '完整版', ThinReference: '薄版', Deduplicated: '去重版' }
const size = (bytes: number) => bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(2) + ' GiB' : Math.ceil(bytes / 2 ** 20) + ' MiB'

export function ThinMaintenanceWorkspace({ changed }: { changed(): Promise<void> }) {
  const { busy, run, status } = useOperation()
  const [catalog, setCatalog] = useState<ThinCatalog>()
  const [selection, select] = useState('')
  const [replacement, choose] = useState('')
  const [plan, setPlan] = useState<ThinPlan>()
  const [confirmed, confirm] = useState(false)
  const versions = catalog?.versions ?? []
  const current = versions.find(v => v.root === selection) ?? versions.find(v => v.mode === 'ThinReference') ?? versions[0]
  const bases = versions.filter(v => v.mode !== 'ThinReference' && v.root !== current?.base)
  const base = bases.find(v => v.root === replacement)
  const deps = plan?.dependents ?? current?.dependents ?? []
  const api = window.vault.thin
  function reset() {
    confirm(false)
    setPlan(undefined)
  }
  const scan = (current?: () => boolean) => run('正在核对版本登记和关联目录…', async () => {
    reset()
    choose('')
    setCatalog(undefined)
    setCatalog(current ? await readOnOpen(current, () => api.scan()) : await api.scan())
  })
  const cancelInitialRead = useInitialRead(scan)

  const preview = (action: ThinAction) => run('正在核对依赖和文件，较大版本可能需要几分钟…', async () => {
    reset()
    setPlan(await api.preview(action, current.root, action === 'rebind' ? base?.root : undefined))
  })
  const apply = () => run('正在复核并执行，请保持游戏关闭…', async () => {
    if (!plan || plan.target !== current?.root || !confirmed) return
    reset()
    const message = await api.apply(plan.token, confirmed)
    choose('')
    const refreshed = await Promise.allSettled([changed(), api.scan()])
    if (refreshed[1].status === 'fulfilled') setCatalog(refreshed[1].value)
    else setCatalog(undefined)
    return message + (refreshed.some(result => result.status === 'rejected') ? '　操作已完成，请刷新版本列表。' : '')
  })

  return <section className="preserve lib-tools enter" data-library="thin" aria-busy={busy}>
    <header><div><span className="eyebrow">STORAGE / REFERENCES</span><h2>薄版与基础版</h2>
      <p>生成独立副本，或在基础版搬迁后修复引用。移出版本前先检查全部已登记的依赖。</p></div>
      <button data-thin="scan" disabled={busy} className="secondary-button" onClick={() => {
        cancelInitialRead()
        void scan()
      }}><RefreshCw />重新检查</button>
    </header>
    {status}
    <fieldset disabled={busy}>
      {catalog && !versions.length && <p className="pv-info">当前版本库没有可用的受管版本。</p>}
      {current && <div className="pv-columns">
        <article>
          <h3><Copy />选择版本</h3>
          <select data-thin="target" aria-label="待维护版本" value={current.root}
            onChange={e => { reset(); choose(''); select(e.target.value) }}>
            {versions.map(v => <option key={v.root} value={v.root}>{v.name} · {modes[v.mode]}</option>)}
          </select>
          <code>{current.root}</code>
          {current.base && <><p>原基础版</p><code>{current.base}</code></>}
          <div className="pv-actions">
            {current.base && <button data-thin="materialize" className="pv-primary" onClick={() => preview('materialize')}>预览独立副本</button>}
            <button data-thin="archive" className="secondary-button" onClick={() => preview('archive')}><Archive />检查移出条件</button>
          </div>
        </article>
        <article>
          {current.base ? <>
            <h3><Link2 />基础版已搬迁</h3>
            <p>原目录移空后选择同一库内的新位置。将同时核对所有关联薄版。</p>
            <select data-thin="replacement" aria-label="迁移后的基础版" value={base?.root ?? ''}
              onChange={e => { reset(); choose(e.target.value) }}>
              <option value="">{bases.length ? '请选择新位置' : '没有其他基础版'}</option>
              {bases.map(v => <option key={v.root} value={v.root}>{v.name} · {v.root}</option>)}
            </select>
            {base && <code>{base.root}</code>}
            <div className="pv-actions"><button data-thin="rebind" className="secondary-button" disabled={!base} onClick={() => preview('rebind')}>预览重新绑定</button></div>
          </> : <>
            <h3><ShieldCheck />基础版保护</h3>
            <p>检测到依赖、未核对的目录或活动版本时，将阻止移出。需要释放依赖时，先生成独立副本，再核对和归档原薄版。</p>
            <p>归档保留文件。请勿手动删除仍被引用的目录。</p>
          </>}
        </article>
      </div>}
      {!!catalog?.issues.length && <details className="pv-info"><summary>有 {catalog.issues.length} 处登记需要核对</summary>
        {catalog.issues.map((msg, i) => <p className="warning" key={i}>{msg}</p>)}</details>}
      {(!!deps.length || plan?.action === 'archive') && <article className="pv-plan" data-thin="dependents">
        <h3>关联版本 · {deps.length}</h3>
        <div className="lib-scroll">{deps.map(dep => <div className="lib-record" key={dep.root}>
          <b>{dep.name} · {dep.mods} 个 MOD 目录{!dep.managed && ' · 外部或跨库'}</b><code>{dep.root}</code>
        </div>)}</div>
      </article>}
      {plan && <article className="pv-plan" data-thin-plan={plan.action}>
        <h3>{titles[plan.action]}</h3>
        {plan.destination && <code>{plan.destination}</code>}
        {!!plan.files && <div className="pv-stats"><span>核对 <b>{plan.files}</b> 个文件</span>
          {!!plan.requiredBytes && <><span>预计需要 {size(plan.requiredBytes)}</span><span>可用 {size(plan.availableBytes)}</span></>}
        </div>}
        {plan.notes.map((msg, i) => <p key={i}>{msg}</p>)}
        {plan.blockers.map((msg, i) => <p className="pv-info failure" key={i}>{msg}</p>)}
        {plan.token && !plan.blockers.length && <>
          <label className="pv-ack"><input type="checkbox" checked={confirmed} data-thin="confirm" onChange={e => confirm(e.target.checked)} />
            已核对路径、关联版本及存档影响</label>
          <div className="pv-actions"><button className="pv-primary" data-thin="apply" disabled={!confirmed} onClick={apply}>{titles[plan.action]}</button></div>
        </>}
      </article>}
    </fieldset>
  </section>
}
