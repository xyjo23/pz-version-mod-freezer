import { FlaskConical, FolderSearch, Import, RefreshCw, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AgentAction, AgentIdentity, AgentPreview, AgentSource, InstalledAgent } from '../../shared/experimental-agents'
import './agent-workspace.css'

const details = (error: unknown) => String(error instanceof Error ? error.message : error)
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function Identity({ row }: { row: AgentIdentity }) {
  return <div className="agent-info">
    <p>{row.premain} · Java {row.classMajor - 44} 起 · {row.bytes.toLocaleString()} 字节</p>
    <code>SHA-256　{row.sha256}</code>
    {row.native && <><p>zbNative.dll · Windows x64 · {row.native.bytes.toLocaleString()} 字节</p>
      <code>SHA-256　{row.native.sha256}</code></>}
  </div>
}

type Center = {
  entries?: InstalledAgent[]
  lock(busy: boolean): void
  changed(entries: InstalledAgent[]): void
  openLoader(): void
}

export function AgentWorkspace({ target, label, center }: { target: string; label: string; center?: Center }) {
  const [entries, setEntries] = useState<InstalledAgent[] | undefined>(center?.entries)
  const [preview, setPreview] = useState<AgentPreview>()
  const [decision, setDecision] = useState<{ id: string; action: 'enable' | 'remove' }>()
  const [trusted, setTrusted] = useState(false)
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState<{ text: string; error: boolean }>()
  const api = window.vault.agents
  const available = !!target && target !== 'Steam'

  function reset() {
    setPreview(undefined)
    setDecision(undefined)
    setTrusted(false)
    setResult(undefined)
  }
  async function run(title: string, task: () => Promise<string | void>) {
    if (busy) return
    reset()
    setBusy(title)
    try {
      const text = await task()
      if (text) setResult({ text, error: false })
    } catch (error) { setResult({ text: details(error), error: true }) }
    finally { setBusy('') }
  }

  const load = async () => {
    const list = await api.list(target)
    setEntries(list.entries)
    center?.changed(list.entries)
  }
  const refresh = () => run('正在复核已登记的副本…', load)
  useEffect(() => { center?.lock(!!busy || !!decision || !!preview) }, [busy, decision, preview])
  useEffect(() => {
    if (center) return
    setEntries(undefined)
    if (!available) return
    const timer = window.setTimeout(refresh, 0)
    return () => window.clearTimeout(timer)
  }, [target])

  const inspect = (kind: AgentSource) => run('正在读取 JAR 元数据并计算指纹…', async () => {
    const row = await api.preview(target, kind)
    if (row) setPreview(row)
  })
  const install = (row: AgentPreview) => run('正在复核来源并安装独立副本…', async () => {
    try { return await api.install(target, row.token, trusted) }
    finally { await load() }
  })
  const apply = (row: InstalledAgent, action: AgentAction) => run('正在核对插件状态…', async () => {
    const message = await api.change(target, row.id, action, action === 'enable' ? trusted : action === 'remove')
    await load()
    return message
  })

  const visible = center ? entries?.filter(row => !row.native) : entries
  return <section className="settings-panel agent-workspace enter" data-workspace="agents">
    <div className="settings-heading">
      <div className="settings-icon amber"><FlaskConical /></div>
      <div><h2>实验插件 · Java Agent</h2><p>{label} · 各版本独立管理，安装后默认停用。</p></div>
    </div>
    {!available ? <p>请先切换到本库受管的完整或去重冻结版。</p> : <>
      <p className="agent-warning"><ShieldAlert />Java 插件拥有与游戏相同的文件及网络权限。静态检查不能证明插件安全或运行兼容。</p>
      {!center && <p>可以从当前冻结版的 MOD 缓存安装 ZombieBuddy。如需自动获取、更新或修复加载器，请打开组件管理。</p>}
      <div className="agent-actions">
        {!center && <>
          <button className="secondary-button" data-agent="native" disabled={!!busy || !entries} onClick={() => void inspect('zombiebuddy-native')}><FolderSearch />从缓存安装 ZombieBuddy</button>
          <button className="secondary-button" data-agent="discover" disabled={!!busy || !entries} onClick={() => void inspect('zombiebuddy')}>仅导入 JAR（旧方式）</button>
        </>}
        {center && <button className="secondary-button" disabled={!!busy || !!preview || !!decision} onClick={center.openLoader}><FolderSearch />管理原生 ZombieBuddy</button>}
        <button className="secondary-button" data-agent="pick" disabled={!!busy || !entries} onClick={() => void inspect('jar')}><Import />选择本地 JAR</button>
        <button className="secondary-button" data-agent="refresh" disabled={!!busy} onClick={refresh}><RefreshCw />复核</button>
      </div>
      {busy && <p role="status">{busy}</p>}
      {result && <p role={result.error ? 'alert' : 'status'}>{result.text}</p>}
      {preview && <article data-agent="preview">
        <h3>{preview.name} · 预览</h3>
        <p>{preview.path} · 当前 Java {preview.runtime}</p>
        <Identity row={preview} />
        {preview.native && <p>已匹配 {preview.native.version} 版文件指纹。将在以下目录新增 ZombieBuddy.jar 和 zbNative.dll，不覆盖已有文件。启用后会执行原生代码，每次启动仍需确认。<code>{preview.gameDirectory}</code></p>}
        <label><input type="checkbox" data-agent="trust" checked={trusted} onChange={e => setTrusted(e.target.checked)} />已核对来源和文件指纹，信任此插件并导入独立副本</label>
        <div className="agent-actions">
          <button data-agent="install" className="secondary-button" disabled={!trusted} onClick={() => void install(preview)}>{preview.native ? '确认安装两个文件' : '确认导入'}</button>
          <button className="secondary-button" onClick={reset}>取消</button>
        </div>
      </article>}
      {!!visible && !visible.length && !preview && !busy && <p>此版本尚未导入{center ? '独立 Java 插件' : '启动插件'}。</p>}
      {visible?.map(row => <article key={row.id} data-agent="entry">
          <h3>{row.native ? 'ZombieBuddy ' + row.native.version + ' · 原生' : row.name}<span>{row.issue ? '复核失败' : row.enabled ? '已启用' : '已停用'}</span></h3>
        <Identity row={row} />
        {row.issue && <p role="alert">{row.issue}</p>}
        {decision?.id === row.id ? <>
          {decision.action === 'enable'
            ? <label><input type="checkbox" data-agent="ack-enable" checked={trusted} onChange={e => setTrusted(e.target.checked)} />允许此插件随当前冻结版执行，直至停用。我已核对来源并了解风险。</label>
            : <p>{row.native ? '将移除本版游戏目录内登记且未变化的 ZombieBuddy.jar 与 zbNative.dll。' : '仅移除启动器登记和匹配的独立副本。'}原始 MOD 和订阅保持不变。</p>}
          <div className="agent-actions">
            <button className="secondary-button" data-agent={'confirm-' + decision.action} disabled={decision.action === 'enable' && !trusted} onClick={() => void apply(row, decision.action)}>
              {decision.action === 'enable' ? '确认启用' : '确认移除'}
            </button>
            <button className="secondary-button" onClick={reset}>取消</button>
          </div>
        </> : <div className="agent-actions">
          {row.enabled
            ? <button className="secondary-button" data-agent="disable" disabled={!!busy} onClick={() => void apply(row, 'disable')}>停用</button>
            : <>
              <button className="secondary-button" data-agent="enable" disabled={!!busy || !!row.issue} onClick={() => { reset(); setDecision({ id: row.id, action: 'enable' }) }}>启用</button>
              <button className="secondary-button" data-agent="remove" disabled={!!busy} onClick={() => { reset(); setDecision({ id: row.id, action: 'remove' }) }}>移除</button>
            </>}
        </div>}
      </article>)}
    </>}
  </section>
}
