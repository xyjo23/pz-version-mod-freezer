import type { DownloadStatus, DownloadTask } from '../../shared/mod-download'

export const queueStates: Record<DownloadStatus, string> = {
  queued: '排队中', downloading: '下载中', verifying: '校验中', paused: '已暂停', failed: '失败', completed: '已就绪', cancelled: '已取消'
}
export type QueueFilter = { text: string; source: DownloadTask['source'] | ''; status: DownloadStatus | '' }
export const clearQueueFilter: QueueFilter = { text: '', source: '', status: '' }

export function filterQueue(tasks: DownloadTask[], filter: QueueFilter) {
  const words = filter.text.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const counts = new Map<DownloadStatus, number>()
  const rows = tasks.filter(task => {
    if (filter.source && task.source !== filter.source) return false
    const haystack = [task.name, task.version, task.repository, task.repositoryId, task.assetId, task.sha256]
      .join(' ').toLowerCase()
    if (!words.every(word => haystack.includes(word))) return false
    counts.set(task.status, (counts.get(task.status) ?? 0) + 1)
    return !filter.status || filter.status === task.status
  })
  return { rows, counts }
}

// A bulk retry only accepts public attachments. An account grant, file picker
// or paused task always requires a separate, explicit action.
export function retryCandidates(visible: DownloadTask[], all: DownloadTask[]) {
  const identity = (task: DownloadTask) => task.source === 'GitHub' && task.repositoryId && task.assetId
    ? task.repositoryId + '/' + task.assetId : undefined
  const busy = new Set(all.filter(task => !['failed', 'cancelled'].includes(task.status)).map(identity))
  return visible.filter(task => {
    const key = identity(task)
    if (task.status !== 'failed' || !key || busy.has(key)) return false
    busy.add(key)
    return true
  })
}

export type TransferSample = { id: string; at: number; received: number; rate: number | null }

// The download service runs exactly one transfer at a time. Sample the
// unfiltered queue so changing a filter cannot reset or mix two transfers.
export function sampleTransfer(tasks: DownloadTask[], now: number, previous?: TransferSample): TransferSample | undefined {
  const current = tasks.find(task => task.status === 'downloading')
  if (!current) return
  const { id, received } = current
  if (!previous || previous.id !== id || received < previous.received || now < previous.at || now - previous.at > 8000) {
    return { id, at: now, received, rate: null }
  }
  const elapsed = now - previous.at
  if (elapsed < 500) return previous
  const rate = Math.round(1000 * (received - previous.received) / elapsed)
  return { id, at: now, received, rate: rate || null }
}

export function estimatedTime(remaining: number, rate: number) {
  if (rate <= 0 || remaining <= 0) return ''
  const seconds = Math.ceil(remaining / rate)
  if (seconds < 60) return '约剩 ' + seconds + ' 秒'
  if (seconds < 3600) return '约剩 ' + Math.ceil(seconds / 60) + ' 分钟'
  return '约剩 ' + Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟'
}
