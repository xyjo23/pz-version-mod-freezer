import type { GameSession } from '../shared/game-session'
import type { JobFeed } from '../shared/task-center'

const numeric = (value: unknown, fallback = '未知') =>
  typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) < 2 ** 32 ? String(value) : fallback
const release = (value: unknown) =>
  typeof value === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}(?:-preview\.\d{1,4})?$/.test(value) ? value : '未知'
const flags = (value: unknown) => value === true ? '是' : '未确认'
const statuses = ['starting', 'running', 'normal', 'crash', 'early-exit', 'launch-failed', 'unknown', 'interrupted']

// Never attempt to redact arbitrary log lines. Only copy known enums, counts
// and constrained version numbers. Free text, IDs and filenames stay local.
export function diagnosticSummary(version: string, s: GameSession, feed: JobFeed) {
  const counts = ['fatal','memory','graphics','native','java','lua','error','warning'].map(kind =>
    kind + ' ' + numeric(s.evidence.filter(e => e.kind === kind).reduce((a, b) => a + b.count, 0)))
  const loads = s.loads ?? []
  const jobs = feed.jobs.filter(j => !j.id.startsWith('download:')).slice(0, 80)
  const recent = ['migration','storage','preservation','mod','analysis','update','share'].map(kind =>
    kind + ' ' + jobs.filter(j => j.kind === kind && ['failed', 'interrupted'].includes(j.state)).length)
  return [
    'PZ Vault ' + release(version) + ' · 会话诊断摘要',
    '来源 ' + (s.source === 'Frozen' ? '冻结版' : 'Steam') + ' · 游戏版本 ' + release(s.version),
    '状态 ' + (statuses.includes(s.status) ? s.status : 'unknown') + ' · 退出码 ' + numeric(s.exitCode),
    '到达菜单 ' + flags(s.menuSeen) + ' · 进场 ' + flags(s.worldSeen) + ' · 启动时 MOD 数 ' + s.modIds.length,
    '记录载入 ' + loads.length + ' · 有保存证据 ' + loads.filter(l => l.saveSeen).length +
      ' · 确认退出备份世界数 ' + numeric(s.backedUpSaveIds?.length, '未确认'),
    '运行时来源抽样 · 本地 ' + numeric(s.worldSourceCounts?.local) + ' · 外部 ' + numeric(s.worldSourceCounts?.external),
    '整卡显存峰值 / 总量 (MiB) ' + numeric(s.vram?.peakMiB) + ' / ' + numeric(s.vram?.totalMiB),
    '异常线索计数（不能直接归因）', counts.join(' · '),
    '本机最近 ' + jobs.length + ' 条任务中失败或中断的数量（跨会话，不含下载）', recent.join(' · '),
    ...(feed.warning ? ['任务记录可能不完整。'] : [])
  ].join('\r\n')
}
