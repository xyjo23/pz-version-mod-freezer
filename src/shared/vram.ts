/** Whole-board dedicated memory, including other processes. Never GPU identity. */
export type VramReading = { totalMiB: number; usedMiB: number }
export type SessionVram = VramReading & {
  peakMiB: number; samples: number; sampledAt: string
  tightSamples?: number
}

export function validReading(reading: VramReading): boolean {
  return !!reading && Number.isSafeInteger(reading.totalMiB) && reading.totalMiB > 0 &&
    Number.isSafeInteger(reading.usedMiB) && reading.usedMiB >= 0 && reading.usedMiB <= reading.totalMiB
}

export function validSessionVram(row: SessionVram | null | undefined): boolean {
  return row == null || (validReading(row) && Number.isSafeInteger(row.peakMiB) &&
    row.peakMiB >= row.usedMiB && row.peakMiB <= row.totalMiB &&
    Number.isSafeInteger(row.samples) && row.samples > 0 && typeof row.sampledAt === 'string' &&
    Number.isFinite(Date.parse(row.sampledAt)) &&
    (row.tightSamples === undefined || (Number.isSafeInteger(row.tightSamples) && row.tightSamples >= 0 && row.tightSamples <= row.samples)))
}

export function recordVram(previous: SessionVram | null | undefined, reading: VramReading, at: string): SessionVram {
  const { totalMiB, usedMiB } = reading
  const prior = previous?.totalMiB === totalMiB ? previous : null
  return {
    totalMiB, usedMiB, peakMiB: Math.max(usedMiB, prior?.peakMiB ?? 0), samples: (prior?.samples ?? 0) + 1, sampledAt: at,
    tightSamples: (prior?.tightSamples ?? 0) + Number(vramPressure(reading) === 'tight')
  }
}

export function vramSampleInterval(last?: SessionVram | null): number {
  return last && (last.totalMiB <= 4096 || vramPressure(last) === 'tight') ? 5000 : 15000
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
