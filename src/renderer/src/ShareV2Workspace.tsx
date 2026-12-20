import { useEffect, useState } from 'react'
import { FileInput, FileOutput, FileSignature, RefreshCw, RotateCcw, Server, ShieldCheck } from 'lucide-react'
import type { ModProfile } from '../../shared/types'
import type { ShareReview, ShareSelection } from '../../shared/share-v2'
import { useOperation } from './Preservation'

type Props = { target: string; initialServer?: string; label: string; changed: () => Promise<void>; onServer: () => void }
const signer = { self: '本机密钥', trusted: '已信任的公钥', unknown: '未知公钥，待核对' }

function Contents({ review }: { review: ShareReview }) {
  const { manifest: m, localGame, direction } = review
  const game = (g: typeof localGame) => g.version + ' · Build ' + g.buildId + (g.revision ? ' · ' + g.revision : '')
  return <>
    <div className="lib-fields">
      <p>包内游戏 · {game(m.game)}<code>{m.game.jarSha256}</code></p>
      <p>本地游戏 · {game(localGame)}<code>{localGame.jarSha256}</code></p>
    </div>
    {review.blockers.map((s, i) => <p key={i} className="pv-info failure">{s}</p>)}
    {review.warnings.map((s, i) => <p key={i} className="warning">{s}</p>)}
    <p>包内地图顺序 · {m.maps.join(' → ') || '未指定'}</p>
    <details>
      <summary>MOD 指纹与载入顺序 · {m.mods.length} 个 MOD，{m.profile.workshopIds.length} 个工坊项</summary>
      <div className="lib-scroll">
        {m.profile.modIds.map((id, i) => {
          const mod = m.mods.find(item => item.modId === id)
          return <div key={id} className="lib-record">{i + 1}. {id} · {mod?.selectedVersion ?? '通用'} · {mod?.workshopId ?? '本地'}
            <code>{mod?.sha256 ?? '缺少指纹'}</code></div>
        })}
        <p>工坊顺序 · {m.profile.workshopIds.join(' → ') || '无'}</p>
      </div>
    </details>
    {m.settings && <details>
      <summary>包内服务器配置</summary>
      <div className="lib-scroll">{Object.entries(m.settings).map(([group, values]) =>
        <div key={group}><p>{group === 'ini' ? '服务器' : '沙盒'}</p>
          {Object.entries(values as Record<string, string>).map(([key, value]) => <code key={key}>{key} = {value}</code>)}</div>)}</div>
    </details>}
    {direction === 'import' && m.settings && <>
      {review.serverBlockers.map((s, i) => <p key={i} className="warning">服务器同步 · {s}</p>)}
      {!!review.changes.length && <div className="lib-scroll" data-share="changes">
        <p>{review.newServer ? '将新建' : '将更新'} {review.selection.server} · {review.changes.length} 处变更</p>
        {review.changes.map(e => <code key={e.file + e.key}>{e.file} / {e.key}　{e.before ?? '（未设置）'} → {e.after || '（清空）'}</code>)}
      </div>}
    </>}
  </>
}

export function ShareV2Workspace({ target, initialServer, label, changed, onServer }: Props) {
  const { busy, run, status } = useOperation()
  const api = window.vault.shareV2
  const [profiles, setProfiles] = useState<ModProfile[]>([])
  const [servers, setServers] = useState<string[]>([])
  const [server, setServer] = useState(initialServer ?? '')
  const [profileId, setProfile] = useState('')
  const [review, setReview] = useState<ShareReview>()
  const [previous, setPrevious] = useState<string>()
  const [verified, setVerified] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [undo, setUndo] = useState<string>()
  const [undoConfirm, setUndoConfirm] = useState(false)
  const valid = target && target !== 'Steam'
  const selection: ShareSelection = { server: server.trim() || null, profileId: profileId || null }
  const reset = () => {
    setReview(undefined)
    setVerified(false)
    setConfirmed(false)
    setUndoConfirm(false)
  }
  const load = async () => {
    const list = await window.vault.servers.list(target)
    setServers(list.names)
    setProfiles((await window.vault.listModProfiles()).profiles)
  }
  const refresh = () => run('正在读取本机配置…', async () => {
    reset()
    setPrevious(undefined)
    await load()
  })
  useEffect(() => {
    if (!valid) return
    const timer = window.setTimeout(refresh, 0)
    return () => window.clearTimeout(timer)
  }, [target])

  const prepare = () => run('正在核对游戏、MOD 和服务器配置…', async () => {
    reset()
    setPrevious(undefined)
    setReview(await api.prepare(target, selection))
  })
  const inspect = (token?: string) => run('正在验证签名和本地文件…', async () => {
    reset()
    setPrevious(undefined)
    const next = await api.inspect(target, selection, token)
    if (next) {
      setReview(next)
      setPrevious(next.token)
    }
  })
  const trust = (r: ShareReview) => run('正在记录信任的公钥并重新核对…', async () => {
    reset()
    setPrevious(undefined)
    const next = await api.trust(target, r.token, r.fingerprint)
    setReview(next)
    setPrevious(next.token)
  })
  const forget = (r: ShareReview) => run('正在撤销信任…', async () => {
    await api.forget(r.fingerprint)
    reset()
    setPrevious(undefined)
    return '已移除此公钥的信任记录。再次打开时需要重新核对。'
  })
  const save = (r: ShareReview) => run('正在签名并保存配置清单…', async () => {
    reset()
    const file = await api.create(target, r.token)
    return file ? '签名共享包已保存\n' + file : '已取消导出。'
  })
  const apply = (r: ShareReview, action: 'profile' | 'server') => run('正在复核清单并写入本机…', async () => {
    reset()
    setPrevious(undefined)
    const result = await api.apply(target, r.token, action)
    if (result.operationId) setUndo(result.operationId)
    await changed()
    await load()
    return [result.message, result.backupPath].filter(Boolean).join('\n')
  })
  const revert = () => run('正在核对并还原服务器配置…', async () => {
    if (!undo || !undoConfirm) return
    reset()
    setPrevious(undefined)
    const result = await api.undo(target, undo)
    setUndo(undefined)
    await changed()
    await load()
    return result.message
  })
  const allowed = review && !review.blockers.length && review.signer !== 'unknown'
  return <section className="preserve lib-tools enter" data-library="share">
    <header><div><span className="eyebrow">.PZSHARE / V2</span><h2>配置共享 v2</h2>
      <p>{label} · 签名共享 MOD 清单、指纹和可公开的服务器选项。包内不含文件实体、密码或存档。</p></div>
      {valid && <button className="pv-link" disabled={busy} onClick={refresh}><RefreshCw />刷新</button>}</header>
    {status}
    {!valid ? <p className="warning">请先切换到本库的完整或去重冻结版。</p> : <fieldset disabled={busy}>
      {undo && <article>
        <label className="pv-ack"><input data-share="confirm-undo" type="checkbox" checked={undoConfirm} onChange={e => setUndoConfirm(e.target.checked)} />还原最近同步前的服务器配置</label>
        <button className="pv-link" data-share="undo" disabled={!undoConfirm} onClick={revert}><RotateCcw />撤销这次同步</button>
      </article>}
      <article>
        <h3><FileSignature />选择本地配置</h3>
        <div className="lib-fields">
          <label>服务器 · 可选
            <input type="text" data-share="server" list="share-servers" placeholder="选择已有配置，或输入导入时的新名称" value={server} onChange={e => { reset(); setServer(e.target.value) }} />
            <datalist id="share-servers">{servers.map(name => <option key={name} value={name} />)}</datalist>
          </label>
          <label>MOD 档案 · 可选
            <select data-share="profile" value={profileId} onChange={e => { reset(); setProfile(e.target.value) }}>
              <option value="">不指定档案</option>
              {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.game.version}</option>)}
            </select>
          </label>
        </div>
        <p>导出至少选一项，同时选择时清单要一致。导入可直接打开文件，选定的档案仅用来比对。同步配置前请指定服务器。</p>
        <div className="pv-actions">
          <button className="pv-primary" data-share="open" onClick={() => inspect()}><FileInput />打开并验签</button>
          {previous && !review && <button className="secondary-button" data-share="refresh" onClick={() => inspect(previous)}>重新比对刚才的包</button>}
          <button className="secondary-button" data-share="prepare" disabled={!selection.server && !selection.profileId} onClick={prepare}><FileOutput />预览导出</button>
          <button className="pv-link" onClick={onServer}><Server />服务器管理</button>
        </div>
      </article>
      {review && <article className="pv-plan" data-share-review={review.direction}>
        <h3><ShieldCheck />{review.direction === 'export' ? '待签名清单' : '文件签名有效'}<small>{signer[review.signer]}</small></h3>
        <p>制作者公钥指纹 · SHA-256</p><code data-share="fingerprint">{review.fingerprint}</code>
        {review.signer === 'unknown' && <>
          <p className="warning">签名只能证明文件与公钥匹配。请通过可信渠道向制作者核对完整指纹，信任将保存在本机。</p>
          <label className="pv-ack"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} />我已独立核对完整指纹</label>
          <button className="pv-link" disabled={!verified} onClick={() => trust(review)}>信任此公钥并重新比对</button>
        </>}
        {review.signer === 'trusted' && <button className="pv-link" onClick={() => forget(review)}>撤销对此公钥的信任</button>}
        <Contents review={review} />
        {review.direction === 'export' ? <div className="pv-actions">
          <button className="pv-primary" disabled={!allowed} data-share="save" onClick={() => save(review)}>签名并另存新文件</button>
        </div> : <>
          {review.manifest.settings && !!review.changes.length && !review.serverBlockers.length && <label className="pv-ack">
            <input type="checkbox" data-share="confirm" checked={confirmed} disabled={!allowed} onChange={e => setConfirmed(e.target.checked)} />
            已核对以上差异，确认{review.newServer ? '新建' : '更新'}服务器配置「{review.selection.server}」</label>}
          <div className="pv-actions">
            <button className="pv-primary" data-share="copy" disabled={!allowed} onClick={() => apply(review, 'profile')}>新建 MOD 档案副本</button>
            {review.manifest.settings && <button className="secondary-button" data-share="sync" disabled={!allowed || !confirmed || !!review.serverBlockers.length} onClick={() => apply(review, 'server')}>同步服务器配置</button>}
          </div>
        </>}
      </article>}
    </fieldset>}
  </section>
}
