import { Monitor, RefreshCw, RotateCcw } from 'lucide-react'
import { useState } from 'react'
import { graphicsChanges, graphicsDesired, graphicsKeys, graphicsLevels, graphicsPreset, type GraphicsAction, type GraphicsKey, type GraphicsStatus } from '../../shared/graphics-settings'
import './GraphicsSettings.css'

const fields = {
  textureCompression: ['纹理压缩', '降低显存需求，贴图细节可能减少。'],
  simpleWeaponTextures: ['简化武器纹理', '省去武器贴图上的血迹。'],
  modelTextureMipmaps: ['模型多级纹理', '关闭可节省内存，拉远时画面可能出现锯齿。'],
  maxTextureSize: ['最大纹理尺寸', '降低非车辆模型贴图的尺寸上限。'],
  maxVehicleTextureSize: ['车辆纹理上限', '车辆贴图会变得模糊。'],
  simpleClothingTextures: ['简化服装纹理', '衣物上的血迹、破洞和补丁等细节会减少。'],
  highResPlacedItems: ['高分辨率放置物品', '放置的物品使用较低分辨率。'],
  bPerfReflections: ['环境反射', '减少场景反射效果。'],
  perfSkybox: ['动态天气', '关闭天空的动态渲染效果。'],
  perfPuddles: ['动态水坑', '关闭地面动态积水效果。'],
  water: ['水面质量', '简化河流和湖泊的渲染。']
}
function display(key: GraphicsKey, value?: boolean | number) {
  if (value === undefined) return '未设置'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  const labels: Record<number, string> = graphicsLevels[key as keyof typeof graphicsLevels]
  return labels[value]
}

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
        setResult((action === 'restore' ? '已恢复上次调整的画面项' : '已备份并调整画面设置') + '，下次启动此版本时生效。')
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
  const desired = status && graphicsDesired(status, review ?? 'optimize')
  const advanced = status && graphicsChanges(status, 'conservative')
  const extra = advanced?.filter(key => !Object.hasOwn(graphicsPreset, key)).length ?? 0
  const visible = review ? changes : graphicsKeys.filter(key => Object.hasOwn(graphicsPreset, key))
  return <section className="runtime-memory graphics-settings enter" data-workspace="graphics-settings" aria-busy={busy}>
    <header>
      <div className="settings-heading">
        <div className="settings-icon"><Monitor /></div>
        <div><h2>低显存画面设置</h2><p>仅调整本版已有的画面选项。保留分辨率、缩放、MOD 和存档。</p></div>
      </div>
      {!review && <button className="secondary-button" data-graphics="inspect" disabled={busy} onClick={() => void run()}>
        <RefreshCw className={busy ? 'spin' : ''} />{status ? '重新检查' : '检查画面设置'}
      </button>}
    </header>
    {error && <p role="alert" className="runtime-failure">{error}</p>}
    {result && !review && <p role="status" className="runtime-success" data-graphics="result">{result}</p>}
    {status && <>
      <div className="graphics-items">
        {visible.map(key => <div key={key} data-graphics-field={key}>
          <b>{fields[key][0]}</b>
          <span>{display(key, status.current[key])}{changes.includes(key) && <strong> → {display(key, desired?.[key])}</strong>}</span>
          <p>{fields[key][1]}</p>
        </div>)}
      </div>
      {review ? <div className="runtime-review" role="group" aria-label="确认画面设置">
        <h3>{restore ? '恢复备份' : review === 'conservative' ? '应用 4 GiB 方案' : '应用基础方案'} · {changes.length} 项</h3>
        <p>将修改 <code>{target}\cache\options.ini</code>，下次启动生效。</p>
        <p>{restore ? '只恢复上次调整过的选项，保留其他设置。' : '写入前在启动器内备份本次变更项的原值，仅保留最近一份。'}</p>
        <div className="runtime-actions">
          <button className="primary-button" data-graphics="confirm" onClick={() => void run(review)}>{restore ? '确认恢复画面设置' : '确认备份并应用'}</button>
          <button className="secondary-button" data-graphics="cancel" onClick={() => setReview(undefined)}>取消</button>
        </div>
      </div> : <>
        <p>{!changes.length ? '基础方案无需调整。' : '箭头表示基础方案的建议值。确认后才会写入。'}
          {backup && ' 上次备份于 ' + new Date(backup.savedAt).toLocaleString() + '。'}</p>
        {status.conservativeSupported && <p>{extra
          ? '显存不超过 4 GiB 时，可选更低画质。包含基础方案，另调整 ' + extra + ' 项纹理或环境效果。'
          : '本版没有可进一步降低的纹理或环境效果。'}</p>}
        {missing && <p className="runtime-caution">本版缺少备份中的画面项，无法完整恢复。</p>}
        <div className="runtime-actions">
          <button className="primary-button" disabled={busy || !changes.length} data-graphics="optimize" onClick={() => setReview('optimize')}>预览基础方案</button>
          {status.conservativeSupported && <button className="secondary-button" disabled={busy || !extra}
            data-graphics="conservative" onClick={() => setReview('conservative')}>预览 4 GiB 方案</button>}
          <button className="secondary-button" disabled={busy || !!missing || !graphicsChanges(status, 'restore').length}
            data-graphics="restore" onClick={() => setReview('restore')}><RotateCcw />恢复画面设置</button>
        </div>
      </>}
    </>}
  </section>
}
