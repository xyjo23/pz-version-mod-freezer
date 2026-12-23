/** Whole-board dedicated memory, including other processes. Never GPU identity. */
export type VramReading = { totalMiB: number; usedMiB: number }
export type SessionVram = VramReading & { peakMiB: number; samples: number; sampledAt: string }

export function validReading(reading: VramReading): boolean {
  return !!reading && Number.isSafeInteger(reading.totalMiB) && reading.totalMiB > 0 &&
    Number.isSafeInteger(reading.usedMiB) && reading.usedMiB >= 0 && reading.usedMiB <= reading.totalMiB
}

export function validSessionVram(row: SessionVram | null | undefined): boolean {
  return row == null || (validReading(row) && Number.isSafeInteger(row.peakMiB) &&
    row.peakMiB >= row.usedMiB && row.peakMiB <= row.totalMiB &&
    Number.isSafeInteger(row.samples) && row.samples > 0 && typeof row.sampledAt === 'string' &&
    Number.isFinite(Date.parse(row.sampledAt)))
}

export function recordVram(previous: SessionVram | null | undefined, reading: VramReading, at: string): SessionVram {
  const { totalMiB, usedMiB } = reading
  const prior = previous?.totalMiB === totalMiB ? previous : null
  return { totalMiB, usedMiB, peakMiB: Math.max(usedMiB, prior?.peakMiB ?? 0), samples: (prior?.samples ?? 0) + 1, sampledAt: at }
}

/** Advisory thresholds only. A transient load must not invalidate a launch token. */
export function vramPressure({ usedMiB, totalMiB }: VramReading): 'tight' | 'small' | 'normal' {
  if (usedMiB / totalMiB >= 0.90 || totalMiB - usedMiB <= 512) return 'tight'
  return totalMiB <= 4096 ? 'small' : 'normal'
}
