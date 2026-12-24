/** Whole-board dedicated memory, including other processes. Never GPU identity. */
export type VramReading = { totalMiB: number; usedMiB: number }
export type SessionVram = VramReading & {
  peakMiB: number; samples: number; sampledAt: string
  tightSamples?: number
  // Aggregate only. A long session must not accumulate a trace in memory.
  pressure?: { currentMs: number; longestMs: number; totalMs: number; recoveries: number; peakAt?: string }
  postEntry?: { samples: number; tightSamples: number; peakMiB: number }
}

const fastMs = 5000
const maxGapMs = 2 * fastMs
export const sustainedVramMs = 30000

export function validReading(reading: VramReading): boolean {
  return !!reading && Number.isSafeInteger(reading.totalMiB) && reading.totalMiB > 0 &&
    Number.isSafeInteger(reading.usedMiB) && reading.usedMiB >= 0 && reading.usedMiB <= reading.totalMiB
}

function validHistory(row: SessionVram) {
  const { pressure, postEntry, samples } = row
  const tight = row.tightSamples ?? samples
  const count = (n: number, max: number) => Number.isSafeInteger(n) && n >= 0 && n <= max
  if (pressure !== undefined && (!pressure ||
      !count(pressure.totalMs, Math.max(0, tight - 1) * maxGapMs) ||
      !count(pressure.longestMs, pressure.totalMs) || !count(pressure.currentMs, pressure.longestMs) ||
      (pressure.currentMs > 0 && vramPressure(row) !== 'tight') ||
      !count(pressure.recoveries, Math.min(tight, samples - (row.tightSamples ?? 0))) ||
      (pressure.peakAt !== undefined && (typeof pressure.peakAt !== 'string' || !Number.isFinite(Date.parse(pressure.peakAt)))))) return false
  return postEntry === undefined || (!!postEntry && postEntry.samples > 0 && count(postEntry.samples, samples) &&
    count(postEntry.tightSamples, Math.min(tight, postEntry.samples)) &&
    count(postEntry.peakMiB, row.peakMiB) && postEntry.peakMiB >= row.usedMiB)
}

export function validSessionVram(row: SessionVram | null | undefined): boolean {
  return row == null || (validReading(row) && Number.isSafeInteger(row.peakMiB) &&
    row.peakMiB >= row.usedMiB && row.peakMiB <= row.totalMiB &&
    Number.isSafeInteger(row.samples) && row.samples > 0 && typeof row.sampledAt === 'string' &&
    Number.isFinite(Date.parse(row.sampledAt)) &&
    (row.tightSamples === undefined || (Number.isSafeInteger(row.tightSamples) && row.tightSamples >= 0 && row.tightSamples <= row.samples)) &&
    validHistory(row))
}

export function recordVram(previous: SessionVram | null | undefined, reading: VramReading, at: string, worldSeen = false): SessionVram {
  const { totalMiB, usedMiB } = reading
  const prior = previous?.totalMiB === totalMiB ? previous : null
  const tight = vramPressure(reading) === 'tight'
  const history = prior?.pressure
  // Estimate only spans bounded by adjacent high samples. Never count probe
  // backoff, suspended time, clock jumps or an unobserved tail at exit.
  const gap = prior && history ? Date.parse(at) - Date.parse(prior.sampledAt) : 0
  const adjacent = prior && gap > 0 && gap <= maxGapMs && vramPressure(prior) === 'tight'
  const span = adjacent && tight ? gap : 0
  const currentMs = span ? history!.currentMs + span : 0
  const post = prior?.postEntry
  return {
    totalMiB, usedMiB, peakMiB: Math.max(usedMiB, prior?.peakMiB ?? 0), samples: (prior?.samples ?? 0) + 1, sampledAt: at,
    tightSamples: (prior?.tightSamples ?? 0) + Number(tight),
    pressure: {
      currentMs, longestMs: Math.max(currentMs, history?.longestMs ?? 0),
      totalMs: (history?.totalMs ?? 0) + span,
      recoveries: (history?.recoveries ?? 0) + Number(!!adjacent && !tight),
      peakAt: !prior || usedMiB > prior.peakMiB ? at : history?.peakAt
    },
    postEntry: worldSeen || post ? {
      samples: (post?.samples ?? 0) + 1, tightSamples: (post?.tightSamples ?? 0) + Number(tight),
      peakMiB: Math.max(post?.peakMiB ?? 0, usedMiB)
    } : undefined
  }
}

export function vramSampleInterval(last?: VramReading | null): number {
  return last && (last.totalMiB <= 4096 || vramPressure(last) === 'tight') ? fastMs : 15000
}

export function vramHistoryText(row: SessionVram): string {
  const p = row.pressure
  if (!p || !row.tightSamples) return ''
  const duration = (ms: number) => ms < 1000 ? '不足 1 秒' :
    (ms >= 60000 ? Math.floor(ms / 60000) + ' 分 ' : '') + Math.floor(ms / 1000) % 60 + ' 秒'
  const segments = p.longestMs
    ? '连续紧张最长 ' + duration(p.longestMs) + ' · 累计约 ' + duration(p.totalMs)
    : '没有连续的紧张采样'
  return segments + ' · 观察到 ' + p.recoveries + ' 次缓解。仅统计间隔不超过 10 秒的相邻采样。'
}

export function liveVramWarning(last: SessionVram | null | undefined, now = Date.now()): boolean {
  if (!last || !validSessionVram(last) || vramPressure(last) !== 'tight') return false
  const age = now - Date.parse(last.sampledAt)
  return age >= 0 && age < 20000
}

/** Advisory thresholds only. A transient load must not invalidate a launch token. */
export function vramPressure({ usedMiB, totalMiB }: VramReading): 'tight' | 'small' | 'normal' {
  if (usedMiB / totalMiB >= 0.90 || totalMiB - usedMiB <= 512) return 'tight'
  return totalMiB <= 4096 ? 'small' : 'normal'
}
