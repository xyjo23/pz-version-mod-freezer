import type { GameSession } from '../../shared/game-session'
import { sessionEvidence } from '../../shared/session-evidence'

const elapsed = (ms?: number) => ms == null ? '无计时' : Math.floor(ms / 60000) + ' 分 ' + Math.floor(ms / 1000 % 60) + ' 秒'

export function SessionEvidencePanel({ session }: { session: GameSession }) {
  if (session.context !== 'save') return null
  const data = sessionEvidence(session)
  return <details data-session-verification>
    <summary>单人验收 · 同世界同清单入场 {data.entered} 次 · {data.reloaded ? '保存后已再次入场' : '重载待确认'}</summary>
    <div className="la-context">
      <div><small>进程启动至首次匹配入场</small><b>{elapsed(data.firstMs)}</b></div>
      <div><small>单轮入场至保存最长间隔</small><b>{elapsed(data.longestMs)}</b></div>
      <div><small>匹配载入中有保存记录</small><b>{data.saves} 次</b></div>
    </div>
    <p>{data.local ? '入场采样全为本版 MOD' : '本版来源未完全确认'} · {data.normal ? '退出码为 0 且正常结束' : '暂无正常退出码证据'}</p>
    <small>计时取自启动器轮询日志的时刻，包含暂停和等待，并非连续游玩时间。保存记录无法证明所有设置已写入。旧会话不补算时间。</small>
  </details>
}
