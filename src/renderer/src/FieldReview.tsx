import { useState } from 'react'
import { ChevronDown, ClipboardCheck, RefreshCw } from 'lucide-react'
import type { GameSession } from '../../shared/game-session'
import { canReview, compareShots, fieldSteps, type FieldCommand, type FieldNote, type FieldReport, type FieldStep } from '../../shared/field-review'
import './field-review.css'

const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })
const labels = { ok: '观察正常', issue: '发现异常', unavailable: '未能验证' }
type Submit = (command: FieldCommand) => Promise<void>

function Step({ task, recorded, busy, revision, submit }: {
  task: FieldStep; recorded?: FieldNote; busy: boolean; revision: string; submit: Submit
}) {
  const [note, setNote] = useState(recorded?.note ?? '')
  const [result, setResult] = useState<FieldNote['result'] | ''>(recorded?.result ?? '')
  return <details className="fr-step" data-review-step={task.key}>
    <summary><span>{task.title}</span> <span data-result={recorded?.result}>{recorded ? labels[recorded.result] : '待核查'}</span></summary>
    <p><strong>{task.place}</strong> · {task.check}</p>
    {recorded && <small>{time(recorded.at)} · {recorded.note}</small>}
    <div className="fr-inline">
      <select aria-label={task.title + '结果'} value={result} onChange={e => setResult(e.target.value as typeof result)} disabled={busy}>
        <option value="">请选择实际结果</option>
        {Object.entries(labels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
      <input type="text" aria-label={task.title + '观察记录'} placeholder="记录实际地点、动作或无法核查的原因" maxLength={180}
        value={note} onChange={e => setNote(e.target.value)} disabled={busy} />
      <button type="button" className="secondary-button" data-field-note disabled={busy || !result || !note.trim()}
        onClick={() => result && void submit({ action: 'note', key: task.key, result, note, revision })}>记录</button>
      {recorded && <button type="button" className="la-link" disabled={busy}
        onClick={() => void submit({ action: 'note', key: task.key, result: 'clear', note: '', revision })}>重置此项</button>}
    </div>
  </details>
}

function Settings({ report, busy, session, submit }: {
  report: FieldReport; busy: boolean; session: GameSession; submit: Submit
}) {
  const { shots, settings, revision, latest } = report
  const affected = new Set([...(session.storageWarnings?.mods ?? []).filter(m => m.selected).map(m => m.modId),
    ...settings.map(row => row.id)])
  const ids = session.modIds.filter(id => affected.has(id))
  const [selected, setSelected] = useState('')
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const id = ids.includes(selected) ? selected : ids[0]
  const current = settings.find(row => row.id === id)
  const option = current?.option ?? name
  const captured = shots.some(row => row.session === session.id)
  const canWrite = !busy && latest && captured && current?.initialSession !== session.id && !current?.reloadSession
  const initial = shots.find(row => row.session === current?.initialSession) ?? shots.at(-2)
  const last = shots.find(row => row.session === current?.reloadSession) ?? shots.at(-1)
  const changes = initial && last ? compareShots(initial, last) : null
  const done = settings.filter(row => row.reloadSession)
  const different = done.filter(row => row.after !== row.before)
  const status = (mod: string) => {
    const row = settings.find(item => item.id === mod)
    return !row ? '待记录' : !row.reloadSession ? '待重载' : row.after === row.before ? '两次读数一致' : '两次读数不同'
  }
  if (!id) return <p>此会话没有可匹配清单的存储警告。</p>
  return <section className="fr-storage" data-field-storage>
    <p>人工复核 {done.length} / {ids.length} 项，其中 {different.length} 项读数不同。只测试有可恢复设置的 MOD。</p>
    <ol>
      <li>在试运行或恢复的副本里改一项设置。保存并退出游戏后，在最近会话采集文件摘要，填写改后的实际值。</li>
      <li>重新启动同一世界，在改动前查看设置。再次保存、退出，在新会话采集摘要并录入重载值。</li>
    </ol>
    <div className="la-row">
      <button type="button" className="secondary-button" data-field-capture disabled={!latest || busy || captured}
        onClick={() => void submit({ action: 'capture', revision })}>
        {captured ? '本次已采集' : latest ? '采集离线证据' : '请切换到最近会话'}
      </button>
      <small>{shots.length} 次采集 · 采集前请退出游戏并切换到对应副本</small>
    </div>
    <small>只读核对玩家库、车辆库、时间、地图、全局数据及已知的 ModOptions 文件。保存摘要，无存档副本。文件变化无法单独证明设置是否保留。</small>
    <label>存储警告对应的 MOD
      <select data-field-id value={id} disabled={busy} onChange={e => { setSelected(e.target.value); setName(''); setValue('') }}>
        {ids.map(mod => <option key={mod} value={mod}>{mod} · {status(mod)}</option>)}
      </select>
    </label>
    {current && <p data-field-values><strong>{current.option}</strong> · 首次 {current.before}
      {current.after !== undefined && <> → 重载 {current.after}</>} · {status(id)}</p>}
    {current && !current.reloadSession && current.initialSession === session.id && <p>请在下一次重新启动后打开新会话核对。</p>}
    {canWrite && <div className="fr-inline">
      <input type="text" aria-label="设置项" disabled={!!current} value={option} maxLength={64}
        onChange={e => setName(e.target.value)} placeholder="设置项名称" />
      <input type="text" aria-label="实际设置值" value={value} maxLength={64}
        onChange={e => setValue(e.target.value)} placeholder={current ? '重载后看到的值' : '首次改动后的值'} />
      <button type="button" className="secondary-button" disabled={!option.trim() || !value.trim()}
        onClick={() => void submit({ action: 'setting', stage: current ? 'reload' : 'initial', id, option, value, revision })}>
        {current ? '核对重载值' : '记录首次值'}
      </button>
    </div>}
    {last && <details>
      <summary>{changes ? '两次离线证据对照' : '最近一次离线证据'}</summary>
      <small>{changes && initial && time(initial.at) + ' → '}{time(last.at)}</small>
      <ul>{changes ? changes.map(row => <li key={row.name}>{row.name} · {row.change}</li>) :
        last.files.map(row => <li key={row.name}>{row.name} · {row.bytes.toLocaleString()} 字节</li>)}</ul>
    </details>}
  </section>
}

export function FieldReview({ session }: { session: GameSession }) {
  const [report, setReport] = useState<FieldReport>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<'map' | 'motion' | 'settings'>('map')
  const api = window.vault.fieldReview
  if (!api || !canReview(session)) return null
  const submit: Submit = async command => {
    if (busy) return
    setBusy(true)
    setError('')
    try { setReport(await api(session.id, command)) }
    catch (e) { setError(String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')) }
    finally { setBusy(false) }
  }
  const tasks = fieldSteps(session.modIds)
  const section = tasks.filter(task => task.group === tab)
  const count = (result: FieldNote['result']) => report?.notes.filter(note => note.result === result).length ?? 0
  return <article className="la-card fr-card" data-field-review>
    <div className="la-split">
      <div className="la-head"><ClipboardCheck /><h2>42.23 副本实测</h2></div>
      <button type="button" className="la-link" disabled={busy} data-field-open onClick={() => void submit({ action: 'read' })}>
        {report ? <RefreshCw /> : <ChevronDown />}{busy ? '处理中…' : report ? '刷新记录' : '查看核查清单'}
      </button>
    </div>
    {error && <p role="alert" className="fr-error">{error}</p>}
    {!report ? <small>在同一世界和清单下记录地图实走、动作表现与 MOD 设置重载结果。</small> : <>
      <div className="la-row fr-tabs">
        {(['map', 'motion', 'settings'] as const).map(key => <button type="button" key={key}
          className="secondary-button" data-field-tab={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
          {{ map: '地图实走', motion: '骨骼与动作', settings: '设置持久性' }[key]}
        </button>)}
      </div>
      <small>记录保存在本机启动器目录，同一世界路径、版本、构建和清单共用。请勿填写账号、密钥等私密信息。</small>
      {tab === 'settings' ? <Settings {...{ report, busy, session, submit }} /> : <>
        <p data-field-progress>地图与动作已观察 {count('ok') + count('issue')} / {tasks.length} 项 · 异常 {count('issue')} · 未能验证 {count('unavailable')}</p>
        <small>下列线索来自 42.23 的 246 项 MOD 样本，仅供在副本中定位。候选可能与当前环境不同。日志不会自动标为通过。</small>
        {section.map(task => {
          const recorded = report.notes.find(row => row.key === task.key)
          return <Step key={task.key + recorded?.at} {...{ task, recorded, busy, submit }} revision={report.revision} />
        })}
      </>}
    </>}
  </article>
}
