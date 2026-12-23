import { Monitor, RefreshCw, RotateCcw } from 'lucide-react'
import { useState } from 'react'
import { graphicsChanges, graphicsKeys, graphicsPreset, type GraphicsAction, type GraphicsStatus } from '../../shared/graphics-settings'
import './GraphicsSettings.css'

const fields = {
  textureCompression: ['纹理压缩', '降低显存需求，贴图细节可能减少。'],
  simpleWeaponTextures: ['简化武器纹理', '省去武器贴图上的血迹。'],
  modelTextureMipmaps: ['模型多级纹理', '关闭可节省内存，拉远时画面可能出现锯齿。']
}
const display = (value?: boolean) => value === undefined ? '未设置' : value ? '开启' : '关闭'

export function GraphicsSettings({ target }: { target: string }) {
  const [status, setStatus] = useState<GraphicsStatus>()
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<GraphicsAction>()
  const [error, setError] = useState('')
  const [result, setResult] = useState('')

  async function run(action?: GraphicsAction) {
    if (busy) return
    setBusy(true)
    setError('')
    setResult('')
    setReview(undefined)
    try {
      const api = window.vault.graphics
      if (status && action) {
        setStatus(await api.apply(target, status.revision, action))
        setResult((action === 'optimize' ? '已备份并调整画面设置' : '已恢复上次调整的画面项') + '，下次启动此版本时生效。')
      } else setStatus(await api.inspect(target))
    } catch (e) {
      setStatus(undefined)
      setError(String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    } finally { setBusy(false) }
  }

  const restore = review === 'restore'
  const backup = status?.backup
  const missing = backup && graphicsKeys.some(k => backup.values[k] !== undefined && status.current[k] === undefined)
  const changes = status ? graphicsChanges(status, review ?? 'optimize') : []
  const desired = restore ? backup?.values : graphicsPreset
  return <section className="runtime-memory graphics-settings enter" data-workspace="graphics-settings" aria-busy={busy}>
    <header>
      <div className="settings-heading">
        <div className="settings-icon"><Monitor /></div>
        <div><h2>低显存画面设置</h2><p>仅调整本版已有的纹理选项。保留分辨率、MOD 和存档。</p></div>
      </div>
      {!review && <button className="secondary-button" data-graphics="inspect" disabled={busy} onClick={() => void run()}>
        <RefreshCw className={busy ? 'spin' : ''} />{status ? '重新检查' : '检查画面设置'}
      </button>}
    </header>
    {error && <p role="alert" className="runtime-failure">{error}</p>}
    {result && !review && <p role="status" className="runtime-success" data-graphics="result">{result}</p>}
    {status && <>
      <div className="graphics-items">
        {graphicsKeys.map(key => <div key={key} data-graphics-field={key}>
          <b>{fields[key][0]}</b>
          <span>{display(status.current[key])}{changes.includes(key) && <strong> → {display(desired?.[key])}</strong>}</span>
          <p>{fields[key][1]}</p>
        </div>)}
      </div>
      {review ? <div className="runtime-review" role="group" aria-label="确认画面设置">
        <h3>{restore ? '恢复备份' : '应用低显存方案'} · {changes.length} 项</h3>
        <p>将修改 <code>{target}\cache\options.ini</code>，下次启动生效。</p>
        <p>{restore ? '只恢复上次调整过的选项，保留其他设置。' : '写入前在启动器内备份本次变更项的原值，仅保留最近一份。'}</p>
        <div className="runtime-actions">
          <button className="primary-button" data-graphics="confirm" onClick={() => void run(review)}>{restore ? '确认恢复画面设置' : '确认备份并应用'}</button>
          <button className="secondary-button" data-graphics="cancel" onClick={() => setReview(undefined)}>取消</button>
        </div>
      </div> : <>
        <p>{!changes.length ? '可识别的纹理设置均符合低显存建议。' : '箭头表示建议值。确认后才会写入。'}
          {backup && ' 上次备份于 ' + new Date(backup.savedAt).toLocaleString() + '。'}</p>
        {missing && <p className="runtime-caution">本版缺少备份中的画面项，无法完整恢复。</p>}
        <div className="runtime-actions">
          <button className="primary-button" disabled={busy || !changes.length} data-graphics="optimize" onClick={() => setReview('optimize')}>预览调整</button>
          <button className="secondary-button" disabled={busy || !!missing || !graphicsChanges(status, 'restore').length}
            data-graphics="restore" onClick={() => setReview('restore')}><RotateCcw />恢复画面设置</button>
        </div>
      </>}
    </>}
  </section>
}
