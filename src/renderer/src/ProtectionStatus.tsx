import { useEffect, useState } from 'react'
import type { WorldProtection, RecoveryIndex, RecoveryRoute } from '../../shared/care'
import { settingsStore } from './preferences'

export function ProtectionStatus({ target, saveId }: { target: string; saveId: string }) {
  const [value, setValue] = useState<WorldProtection | null>()
  useEffect(() => {
    let revision = 0, timer: number
    const read = async (id: number) => {
      try {
        const state = await window.vault.care.protection(target, saveId)
        if (id === revision) setValue(state)
      } catch { if (id === revision) setValue(null) }
    }
    const refresh = () => {
      const id = ++revision
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void read(id), 200)
    }
    const session = () => { setValue(undefined); refresh() }
    const visible = () => { if (!document.hidden) refresh() }
    const stop = window.vault.care?.onSessionChange?.(session)
    window.addEventListener('focus', visible)
    document.addEventListener('visibilitychange', visible)
    refresh()
    return () => {
      ++revision
      window.clearTimeout(timer)
      stop?.()
      window.removeEventListener('focus', visible)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [target, saveId])
  if (value === undefined) return <div className="va-protection" data-state="info">正在核对备份记录…</div>
  if (!value) return <div className="va-protection">无法确认保护状态，请刷新或到存档中心核对。</div>
  return <div className="va-protection" data-state={value.covered ? 'info' : 'review'} role="status">
    <b>退出备份{value.enabled ? '已开启' : '已关闭'} · {value.covered ? '上次退出时已核验此世界的自动备份' : '上次覆盖未确认'}</b>
    <span>{value.latest ? '最近' + (value.latest.kind === 'manual' ? '手动' : '自动') + '记录 ' +
      new Date(value.latest.createdAt).toLocaleString() + '，恢复前还需复核文件。' : '尚未找到匹配的手动或自动备份。'}</span>
    {!value.covered && <span>{value.note}请点「备份与恢复」核对或手动备份。</span>}
    {value.covered && value.note.includes('轮换') && <span>{value.note}</span>}
  </div>
}

const limitKey = 'vault-low-space-gib'
const thresholds = [2, 5, 10, 20, 50, 100]
const gib = 1024 ** 3
export function VolumeReminder({ manager, open, refresh }: { manager: string; open?: () => void; refresh?: number }) {
  const [limit, setLimit] = useState(() => {
    const n = Number(settingsStore.getItem(limitKey))
    return thresholds.includes(n) ? n : 10
  })
  const [free, setFree] = useState<number | null>()
  useEffect(() => {
    let active = true
    async function read() {
      try {
        const result = await window.vault.care.capacity()
        if (active && result.manager === manager) setFree(result.free)
      } catch { if (active) setFree(null) }
    }
    void read()
    const interval = setInterval(() => { if (!document.hidden) void read() }, 60_000)
    return () => { active = false; clearInterval(interval) }
  }, [manager, refresh])
  const low = typeof free === 'number' && free < limit * gib
  if (open && !low) return null
  return <div className="va-protection" data-state={low ? 'review' : 'info'} role="status">
    <b>{low ? '版本库空间不足提醒 · ' : ''}{free === null ? '无法读取所在卷容量' : free === undefined ? '正在读取容量…' :
      '当前库所在卷可用 ' + (free / gib).toFixed(1) + ' GiB'}</b>
    {open ? <button className="va-all" onClick={open}>检查备份空间</button> :
      <label>可用空间低于 <select aria-label="低空间提醒阈值" value={limit} onChange={e => {
        settingsStore.setItem(limitKey, e.target.value)
        setLimit(Number(e.target.value))
      }}>{thresholds.map(n => <option key={n} value={n}>{n} GiB</option>)}</select> 时提醒</label>}
    {low && <span>请为下次备份留出空间。此提醒不会删除任何文件。</span>}
  </div>
}

const destinations = {
  care: '核对三类维护', saves: '存档中心', tasks: '任务中心', repair: '游戏补缺', personal: '个人备份包',
  'mod-repair': 'MOD 修复', increment: '增量迁移', dedup: '去重仓库'
}
export type OpenRecovery = (route: RecoveryRoute | 'versions', version?: string) => void

export function PendingReview({ index, target, open, inspect, busy }: {
  index: RecoveryIndex; target: string; open: OpenRecovery; inspect(): void; busy: boolean
}) {
  return <article data-care="overview-result">
    <h3>检查结果 · {index.checked} 个版本目录，{index.hints.length} 条线索</h3>
    <code>{index.manager}</code>
    <p>同一操作可能留有多个标记，历史记录可能已经处理。进入对应工具重新检查后才能执行。自选位置的 .partial 包请在个人备份包中单独验证。</p>
    {index.warnings.map((text, i) => <p className="risk" key={i}>{text}</p>)}
    {index.hints.map((item, i) => {
      const switchFirst = !!item.version && item.version !== target && !['care','dedup'].includes(item.route)
      return <div className="va-pending" key={i}>
        <div><b>{item.label}</b>{item.version && <code>{item.version}</code>}<p>{item.detail}</p></div>
        <button disabled={busy} className="pv-link" onClick={() => switchFirst ? open('versions', item.version) :
          item.route === 'care' ? inspect() : open(item.route)}>
          {switchFirst ? '先选择对应版本' : destinations[item.route]}</button>
      </div>
    })}
    {!index.hints.length && !index.warnings.length && <p>本次扫描范围内没有发现中断标记。</p>}
  </article>
}
