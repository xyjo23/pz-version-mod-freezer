import { useEffect, useState } from 'react'

export function LauncherRendering() {
  const [status, setStatus] = useState<{ active: boolean; next: boolean }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let mounted = true
    void window.vault.rendering?.inspect().then(result => {
      if (mounted) setStatus(result)
    }).catch(() => { if (mounted) setError('无法读取启动器渲染设置。') })
    return () => { mounted = false }
  }, [])
  const toggle = async () => {
    if (busy || !status) return
    setBusy(true)
    setError('')
    try { setStatus(await window.vault.rendering.set(!status.next)) }
    catch { setError('无法保存启动器渲染设置，请检查配置文件。') }
    finally { setBusy(false) }
  }
  return <section className="runtime-memory" data-rendering={status?.active ? 'software' : 'default'}>
    <header>
      <div><h3>启动器省显存模式</h3>
        <p>关闭启动器和浮窗的硬件加速，减少与游戏争用显存。游戏启动并开始监控后自动最小化启动器，随时可从任务栏打开。可能增加 CPU 负担。游戏画面设置保持不变。</p>
      </div>
      {status && <button type="button" className="secondary-button" disabled={busy} onClick={() => void toggle()}>
        {status.next !== status.active ? '撤销切换' : status.next ? '恢复默认渲染' : '启用省显存模式'}
      </button>}
    </header>
    {status && <p role="status">当前使用{status.active ? '省显存模式' : '默认渲染'}。
      {status.active !== status.next && <strong>完全退出并重启启动器后，将切换为{status.next ? '省显存模式' : '默认渲染'}。</strong>}
    </p>}
    {error && <p role="alert" className="runtime-failure">{error}</p>}
  </section>
}
