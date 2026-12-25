import { Archive, Check, ChevronRight, FileArchive, FolderOpen, History, LoaderCircle, RefreshCw, RotateCcw, Search, ShieldCheck } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FreezeVersionSummary } from '../../shared/types'
import type { SaveCenter, SaveRestorePreview, RestoreMode } from '../../shared/save-center'
import type { IncrementalPreview, IncrementalReceipt } from '../../shared/incremental'
import { chooseSave } from './world-home'
import './preservation.css'

type Common = { target: string; label: string; changed: () => Promise<void> }
const size = (bytes: number) => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB'
const date = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })
const backupKind = { migration: '迁移快照', manual: '手动备份', safety: '恢复前备份', legacy: '旧版压缩包' }
const errorText = (err: unknown) => String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export function useOperation() {
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState<{ error: boolean; message: string } | null>(null)
  const running = useRef(false)
  const run = async (title: string, work: () => Promise<string | void>) => {
    if (running.current) return
    running.current = true
    setBusy(title)
    setResult(null)
    try {
      const message = await work()
      if (message) setResult({ error: false, message })
    } catch (error) {
      setResult({ error: true, message: errorText(error) })
    } finally {
      running.current = false
      setBusy('')
    }
  }
  return {
    busy: !!busy, run,
    status: busy ? <div className="pv-info" role="status"><LoaderCircle className="spin" />{busy}</div> :
      result && <div className={'pv-info ' + (result.error ? 'failure' : 'done')} role={result.error ? 'alert' : 'status'}>{result.message}</div>
  }
}

function Filter({ label, value, update }: { label: string; value: string; update: (v: string) => void }) {
  return <label className="pv-search"><Search /><input type="search" aria-label={label} value={value} placeholder={label} onChange={e => update(e.target.value)} /></label>
}

export function SaveWorkspace({ target, label, changed, cache, legacy, scope, initialSaveId, select, route }: Common & {
  cache?: string; legacy?: string; scope?: string; initialSaveId?: string; select(path?: string, saveId?: string): void
  route(view: 'mods' | 'analysis' | 'guard', path: string): void
}) {
  const [center, setCenter] = useState<SaveCenter>()
  const [selection, setSelection] = useState<string>()
  const [filter, setFilter] = useState('')
  const [preview, setPreview] = useState<SaveRestorePreview>()
  const [confirmed, setConfirmed] = useState(false)
  const { busy, run, status } = useOperation()
  const load = async (restored?: string) => {
    setPreview(undefined)
    setCenter(undefined)
    const next = await window.vault.preservation.getSaves(target)
    setCenter(next)
    if (restored) {
      const copy = next.saves.find(s => s.contextPath?.replace(/[\\/]mods\.txt$/i, '') === restored ||
        (cache && [cache, 'Saves', s.mode, s.name].join('\\') === restored))
      setSelection(copy?.id ?? '')
      select(copy?.contextPath, copy?.id)
    } else setSelection(old => chooseSave(next.saves, old, initialSaveId, scope))
  }
  const refresh = () => run('正在读取存档和备份历史…', load)
  useEffect(() => {
    const timer = window.setTimeout(refresh, 0)
    return () => window.clearTimeout(timer)
  }, [target])

  const current = center?.saves.find(s => s.id === selection)
  const backups = center?.backups.filter(s => [s.name, s.mode, backupKind[s.kind], s.note].join(' ').toLowerCase().includes(filter.trim().toLowerCase())) ?? []
  const backup = () => run('正在复制单个存档并核对文件摘要，大型存档可能需要几分钟…', async () => {
    if (!current) throw new Error('请先选择要备份的存档。')
    const saved = await window.vault.preservation.backupSave(target, current.id)
    setFilter('')
    await load()
    return saved.message + '\n' + saved.path
  })
  const exportZip = () => run('请选择新文件名，导出和校验期间请保持游戏关闭。可在任务中心查看进度。', async () => {
    if (!current) throw new Error('请先选择要导出的存档。')
    const result = await window.vault.preservation.exportSaveZip(target, current.id)
    if (result) return result.message + '\n' + result.path
  })
  const inspect = (id: string, mode: RestoreMode) => run('正在核对备份内容和目标差异…', async () => {
    setConfirmed(false)
    setPreview(undefined)
    setPreview(await window.vault.preservation.previewRestore(target, id, mode))
  })
  const restore = () => preview && run('正在复核并恢复存档，请保持游戏关闭…', async () => {
    setPreview(undefined)
    const result = await window.vault.preservation.restoreSave(target, preview.backupId, preview.mode, preview.token)
    await load(result.path)
    await changed()
    return [result.message, result.path, result.safetyBackupPath && '恢复前备份  ' + result.safetyBackupPath].filter(Boolean).join('\n')
  })
  const open = (folder: string) => run('正在打开文件夹…', async () => {
    if (!await window.vault.openPath(folder)) throw new Error('目录尚未创建或无法打开。')
  })

  return <section className="preserve enter" data-panel="saves">
    <header><div><span className="eyebrow">SAVE ARCHIVE</span><h2>存档与恢复</h2><p>当前版本 · {label}</p></div>
      <button className="secondary-button" disabled={busy} onClick={refresh}><RefreshCw />刷新</button></header>
    {status}
    {center?.warnings.map((warning, i) => <div className="pv-info risk" key={i}>{warning}</div>)}
    {preview && <article className="pv-plan" data-preview={preview.mode}>
      <h3><ShieldCheck />{preview.mode === 'copy' ? '恢复为新副本' : '整档替换预览'}</h3>
      <code>{preview.targetPath}</code>
      <div className="pv-stats"><b>{preview.files} 个文件 · {size(preview.bytes)}</b><span>新增 {preview.added}</span><span>变化 {preview.changed}</span><span>移除 {preview.removed}</span><span>相同 {preview.unchanged}</span></div>
      {preview.warnings.map((note, i) => <p key={i}>{note}</p>)}
      {preview.mode === 'replace' && <label className="pv-ack"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我已核对目标，确认保留恢复前备份并替换整个存档</label>}
      <div className="pv-actions"><button className="pv-primary" disabled={busy || (preview.mode === 'replace' && !confirmed)} onClick={restore}><RotateCcw />{preview.mode === 'copy' ? '确认恢复副本' : '备份并替换'}</button><button className="pv-link" disabled={busy} onClick={() => setPreview(undefined)}>取消</button></div>
    </article>}
    <div className="pv-columns">
      <article>
        <h3><Archive />选择存档 <small>{center?.saves.length ?? 0}</small></h3>
        <div className="pv-list">
          {center?.saves.map(s => <button key={s.id} disabled={busy} aria-pressed={s.id === selection} className="pv-choice" onClick={() => { setSelection(s.id); setPreview(undefined); select(s.contextPath, s.id) }}>
            <span><b>{s.name}</b><small>{s.mode} · {date(s.modifiedAt)}</small></span>{s.id === selection && <Check />}</button>)}
          {center && selection === '' && <p role="alert" data-save-unavailable>所选存档已移除或替换，请确认后重新选择。</p>}
          {center && !center.saves.length && <p>这个版本中没有发现存档。</p>}
        </div>
        {current && (current.contextPath ? <div className="pv-actions" data-world-links>
          <button className="pv-link" disabled={busy} onClick={() => route('mods', current.contextPath!)}>MOD 排序</button>
          <button className="pv-link" disabled={busy} onClick={() => route('analysis', current.contextPath!)}>分析与档案</button>
          <button className="pv-link" disabled={busy} onClick={() => route('guard', current.contextPath!)}>启动检查</button>
        </div> : <p>此世界没有独立的 mods.txt，无法选择其 MOD 清单。</p>)}
        <div className="pv-actions">
          <button className="pv-primary" disabled={!current || busy} onClick={backup}><Archive />备份选中存档</button>
          <button className="pv-link" data-export-save-zip disabled={!current || busy} onClick={exportZip}><FileArchive />导出世界 ZIP</button>
        </div>
        <p>请先退出游戏。备份历史支持恢复到受管冻结版。ZIP 仅含所选世界，不含游戏和 MOD 文件，需手动解压。存档可能包含个人信息，请妥善保管。</p>
        <div className="pv-actions">{cache && <button className="pv-link" disabled={busy} onClick={() => open(cache + '\\Saves')}><FolderOpen />存档目录</button>}
          {center && <button className="pv-link" disabled={busy} onClick={() => open(center.backupRoot)}><FolderOpen />备份目录</button>}</div>
      </article>
      <article>
        <h3><History />备份历史 <small>{backups.length}</small></h3>
        <Filter label="搜索存档、模式或备份类型" value={filter} update={setFilter} />
        <div className="pv-list">
          {backups.map(s => <div className="pv-backup" key={s.id}>
            <b>{s.name}</b><small>{backupKind[s.kind]} · {s.mode} · {date(s.createdAt)}{s.bytes !== null && ' · ' + size(s.bytes)}</small>
            <p>{s.note}</p>
            <div className="pv-actions">
              {s.canCopy && <button className="pv-link" disabled={busy} onClick={() => inspect(s.id, 'copy')}>预览恢复副本<ChevronRight /></button>}
              {s.canReplace && <button className="pv-link warning" disabled={busy} onClick={() => inspect(s.id, 'replace')}>预览整档替换</button>}
              {s.kind === 'legacy' && legacy && <button className="pv-link" disabled={busy} onClick={() => open(legacy)}>打开旧版目录</button>}
            </div>
          </div>)}
          {center && !backups.length && <p>{filter ? '没有匹配的记录。' : '备份后，可在这里预览恢复。迁移前快照也会按存档列出。'}</p>}
        </div>
      </article>
    </div>
  </section>
}

export function IncrementWorkspace({ target, label, changed, versions, workshop, workshopId }: Common & {
  versions: FreezeVersionSummary[]; workshop: boolean; workshopId?: string
}) {
  const sources = versions.filter(v => v.isHealthy && !v.isActive && v.storageMode !== 'ThinReference')
  const valid = versions.some(v => v.isActive && v.origin === 'Managed' && v.isHealthy && v.storageMode !== 'ThinReference')
  const project = workshopId ? 'Workshop:' + workshopId : null
  const [source, setSource] = useState(project ?? (workshop ? 'Workshop' : sources[0]?.id ?? ''))
  const [plan, setPlan] = useState<IncrementalPreview>()
  const [chosen, setChosen] = useState<string[]>([])
  const [search, setSearch] = useState(workshopId ?? '')
  const [showBlocked, setShowBlocked] = useState(!!project)
  const [undo, setUndo] = useState(false)
  const [readingHistory, setReadingHistory] = useState(true)
  const { busy: taskBusy, run, status } = useOperation()
  const busy = readingHistory || taskBusy
  const reset = (id?: string | null) => {
    const scoped = !!project && project === id
    setChosen([]); setUndo(false); setSearch(scoped ? workshopId ?? '' : ''); setShowBlocked(scoped)
  }
  const scan = (id: string | null) => run(id ? '正在检查版本层、MOD 来源和文件指纹…' : '正在读取迁移记录…', async () => {
    reset(id)
    setPlan(undefined)
    setPlan(await window.vault.preservation.previewIncrement(target, id))
  })
  useEffect(() => {
    if (!valid) return
    // A deep link previews only its selected project. Both preview and history
    // leave every MOD unchecked until the user explicitly selects one.
    setReadingHistory(true)
    if (project) setSource(project)
    const timer = window.setTimeout(() => void scan(project).finally(() => setReadingHistory(false)), 0)
    return () => window.clearTimeout(timer)
  }, [valid, target, project])
  const last = plan?.last
  const incomplete = last?.status === 'Prepared' || last?.status === 'RollingBack'
  const available = plan?.items.filter(i => !i.blocker).length ?? 0
  const displayed = plan?.items.filter(i => (showBlocked || !i.blocker) && [i.name, i.modId, i.workshopId].join(' ').toLowerCase().includes(search.trim().toLowerCase())) ?? []
  const selected = plan?.items.filter(i => chosen.includes(i.id)) ?? []
  const needed = [...new Set(selected.flatMap(i => i.requires))].filter(id => plan?.items.some(i => i.modId === id && !i.blocker && !chosen.includes(i.id)))
  const completed = async (receipt: IncrementalReceipt) => {
    reset()
    setPlan({ last: receipt, token: '', items: [] })
    await changed()
    return [(receipt.status === 'Applied' ? '迁入完成，尚未启用。请到 MOD 中心核对清单。' : '已撤销并还原完整性基线。'), receipt.warning, receipt.path].filter(Boolean).join('\n')
  }
  const apply = () => plan && run('正在复核来源、复制并验证新增 MOD…', async () => {
    try { return await completed(await window.vault.preservation.applyIncrement(target, source, chosen, plan.token)) }
    catch (error) { reset(); setPlan(await window.vault.preservation.previewIncrement(target, null)); throw error }
  })
  const rollback = () => last && run('正在检查新增文件并还原基线…', async () => {
    try { return await completed(await window.vault.preservation.rollbackIncrement(target, last.id)) }
    finally { setUndo(false) }
  })

  return <section className="preserve enter" data-panel="increment">
    <header><div><span className="eyebrow">MOD IMPORT</span><h2>增量迁移 MOD</h2><p>迁入目标 · {label}</p></div>
      {valid && <button className="secondary-button" disabled={busy} onClick={() => scan(null)}><RefreshCw />刷新记录</button>}</header>
    {status}
    {!valid ? <p>请先在版本管理中切换到本库受管的完整冻结版。Steam 原版、外部导入和快速薄版均不能作为迁入目标。</p> : <>
      {last && <article className="pv-history"><h3><History />最近一次迁移 <small>{incomplete ? '未完成' : last.status === 'Applied' ? '已迁入' : '已撤销'}</small></h3>
        <p>{date(last.createdAt)} · {last.names.length} 个目录 · {last.files} 个文件 · {size(last.bytes)}</p>
        {last.status !== 'RolledBack' && (undo ? <>
          <code>{last.names.join('、')}</code><p>将移出以上新增目录并恢复原校验清单。请先确认未在存档、服务器或其他版本中使用。文件已变化时会停止。</p>
          <div className="pv-actions"><button className="pv-link warning" disabled={busy} onClick={rollback}>确认撤销本次迁移</button><button className="pv-link" disabled={busy} onClick={() => setUndo(false)}>取消</button></div>
        </> : <button className="pv-link warning" disabled={busy} onClick={() => setUndo(true)}><RotateCcw />{incomplete ? '检查中断的迁移' : '预览撤销'}</button>)}
      </article>}
      {!incomplete && <>
        <div className="pv-source"><select aria-label="增量 MOD 来源" disabled={busy} value={source} onChange={e => { setSource(e.target.value); reset(e.target.value); setPlan({ last: last ?? null, token: '', items: [] }) }}>
          <option value="">选择本机来源</option>
          {project && <option value={project}>Steam 工坊 · 项目 {workshopId}</option>}
          {workshop && <option value="Workshop">Steam 工坊 · 已安装项目</option>}{sources.map(s => <option key={s.id} value={s.id}>{s.name} · {s.version}</option>)}
        </select><button className="pv-primary" disabled={busy || !source} onClick={() => scan(source)}>扫描可迁入项</button></div>
        <p>只复制本机已有 MOD，保留目标原文件。不会下载、订阅、启用 MOD 或写入存档。</p>
        {project === source && <p>仅检查工坊项目 {workshopId}。若缺少其他项目的依赖，请先迁入依赖，再重新扫描。</p>}
        {plan?.token && <div className="pv-columns mod-transfer">
          <article><h3>来源清单 <small>{available} 可迁入</small></h3>
            <Filter label="搜索名称、Mod ID 或工坊号" value={search} update={setSearch} />
            <label className="pv-ack"><input type="checkbox" checked={showBlocked} onChange={e => setShowBlocked(e.target.checked)} />显示无法迁入的项目（{plan.items.length - available}）</label>
            <div className="pv-list">
              {displayed.map(i => <label className="pv-choice" key={i.id}><input type="checkbox" checked={chosen.includes(i.id)} disabled={busy || !!i.blocker} onChange={e => setChosen(e.target.checked ? [...chosen, i.id] : chosen.filter(id => id !== i.id))} />
                <span><b>{i.name}</b><small>{[i.modId, i.workshopId, i.blocker ?? size(i.bytes)].filter(Boolean).join(' · ')}</small>
                {!!i.requires.length && <small>依赖 {i.requires.join('、')}</small>}</span></label>)}
              {!displayed.length && <p>没有符合条件的项目。</p>}
            </div>
          </article>
          <article><h3>迁入预览 <small>已选 {selected.length}</small></h3>
            <p>{selected.length ? selected.reduce((sum, i) => sum + i.files, 0) + ' 个文件 · ' + size(selected.reduce((sum, i) => sum + i.bytes, 0)) : '从来源清单勾选需要补入的 MOD。'}</p>
            <div className="pv-list">{selected.map(i => <code key={i.id}>+ {i.destination}</code>)}</div>
            {!!needed.length && <p className="pv-need">还需勾选依赖 {needed.join('、')}</p>}
            <button className="pv-primary" disabled={busy || !selected.length || !!needed.length || undo} onClick={apply}>确认迁入 {selected.length} 项</button>
            <p>请先退出游戏。提交前会重新检查来源、目标和依赖。仅最近一次迁移可撤销。</p>
          </article>
        </div>}
      </>}
    </>}
  </section>
}
