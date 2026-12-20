import { useState } from 'react'
import { ArrowRight, ChevronDown, ChevronUp, FolderInput, HardDrive, ScanSearch, ShieldCheck, Wrench } from 'lucide-react'
import type { GameRepairPlan } from '../../shared/game-repair'
import type { FreezeVersionSummary } from '../../shared/types'
import { useOperation } from './Preservation'

type Props = {
  target: string
  versions: FreezeVersionSummary[]
  openMigration(): void
  changed?(): Promise<void>
}

const names = { increment: '增量补缺', full: '建议完整迁移', blocked: '需要先核对', complete: '没有缺失文件', recover: '恢复中断的补缺' }
const key = (v?: string) => v?.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const size = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB'

function GameRepairPanel({ target, versions, openMigration, changed }: Props) {
  const { run, status, busy } = useOperation()
  const current = versions.find(v => v.isActive && v.freezeRoot === target)
  const donors = versions.filter(v => !v.isActive && v.isHealthy && v.origin === 'Managed' &&
    v.storageMode !== 'ThinReference' && key(current?.managerRoot) === key(v.managerRoot))
  const [choice, setChoice] = useState('')
  const [result, setResult] = useState<{ source: string; plan: GameRepairPlan }>()
  const [confirmed, setConfirmed] = useState(false)
  const source = choice || donors.find(v => v.buildId === current?.buildId && v.version === current?.version)?.id || 'Steam'
  const plan = result?.source === source && result.plan.target === target ? result.plan : null

  function reset() {
    setResult(undefined)
    setConfirmed(false)
  }
  const preview = () => run('正在核对冻结信息、游戏文件和来源指纹…', async () => {
    reset()
    setResult({ source, plan: await window.vault.gameRepair.preview(target, source) })
  })
  const apply = () => run('正在暂存并核对游戏文件，请勿启动游戏…', async () => {
    if (!confirmed || !plan?.token) return
    reset()
    const done = await window.vault.gameRepair.apply(target, plan.token, true)
    let refresh = ''
    try { await changed?.() } catch { refresh = '\n版本摘要未刷新，请重新检查。' }
    return done.message + ' ' + done.files + ' 个文件 · ' + size(done.bytes) + '\n记录 ' + done.report + refresh
  })

  return <>
    {status}
    <fieldset disabled={busy}>
      <div className="pv-columns">
        <article>
          <h3><HardDrive />当前目标</h3>
          <b>{current?.name ?? (target === 'Steam' ? 'Steam 原版' : '尚未选择受管版本')}</b>
          {current && <><small>{current.version} · Build {current.buildId ?? '未知'}</small><code>{current.freezeRoot}</code></>}
          <p>只补齐独立完整副本。共享游戏资源的版本需先转为独立副本。</p>
        </article>
        <article>
          <h3><FolderInput />只读来源</h3>
          <select aria-label="游戏文件补缺来源" data-game-repair="source" value={source}
            onChange={e => { reset(); setChoice(e.target.value) }}>
            <option value="Steam">本机 Steam 游戏目录</option>
            {donors.map(v => <option key={v.id} value={v.id}>{v.name} · {v.version} · Build {v.buildId ?? '未知'}</option>)}
          </select>
          <p>仅使用版本、构建和指纹均匹配的本机文件。不会向 Steam 提交验证或下载请求。</p>
          <div className="pv-actions">
            <button type="button" className="pv-primary" data-game-repair="preview" onClick={preview}><ScanSearch />自动判断迁移方式</button>
          </div>
        </article>
      </div>
      {plan && <article className="pv-plan" data-game-repair="plan" data-mode={plan.mode}>
        <h3>{plan.token ? <ShieldCheck /> : <ScanSearch />}{names[plan.mode]}</h3>
        <p className={plan.mode === 'blocked' ? 'warning' : undefined}>{plan.reason}</p>
        {plan.source && <code>{plan.source}</code>}
        <div className="pv-stats">
          {plan.version && <span>{plan.version} · Build {plan.buildId}</span>}
          {!!plan.files && <span>涉及 <b>{plan.files}</b> 个文件 · <b>{size(plan.bytes)}</b></span>}
          {!!plan.skipped && <span>排除 {plan.skipped} 个非修复范围的条目</span>}
        </div>
        {plan.warnings.map(text => <p className="warning" key={text}>{text}</p>)}
        {!!plan.sample.length && <details>
          <summary>查看文件{plan.sample.length < plan.files ? '（前 50 项）' : ''}</summary>
          <div className="lib-scroll">{plan.sample.map(file => <code key={file}>{file}</code>)}</div>
        </details>}
        {plan.token ? <>
          <label className="pv-ack"><input type="checkbox" checked={confirmed} data-game-repair="confirm"
            onChange={e => setConfirmed(e.target.checked)} />已退出游戏，确认对上述版本补缺并保留现有文件</label>
          <div className="pv-actions"><button type="button" className="pv-primary" disabled={!confirmed}
            data-game-repair="apply" onClick={apply}><Wrench />{plan.mode === 'recover' ? '继续恢复' : '确认补缺'}</button></div>
        </> : plan.mode === 'full' && <div className="pv-actions">
          <button type="button" className="pv-primary" data-game-repair="migration" onClick={openMigration}>
            前往完整迁移<ArrowRight />
          </button>
        </div>}
      </article>}
    </fieldset>
  </>
}

export function GameRepairWorkspace(props: Props) {
  const [open, setOpen] = useState(true)
  return <section className="preserve lib-tools" data-game-repair="panel">
    <header>
      <div><span className="eyebrow">GAME FILES / SHA-256</span><h2>游戏文件补缺</h2>
        <p>判断当前版本适合增量补缺还是完整迁移。保留已有文件、MOD、存档与订阅。</p>
      </div>
      <button type="button" className="secondary-button" aria-expanded={open} data-game-repair="toggle" onClick={() => setOpen(!open)}>
        {open ? <ChevronUp /> : <ChevronDown />}{open ? '收起' : '展开检查'}
      </button>
    </header>
    {open && <GameRepairPanel key={props.target} {...props} />}
  </section>
}
