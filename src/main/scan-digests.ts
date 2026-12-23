import type { BigIntStats } from 'node:fs'

type FileVersion = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs' | 'birthtimeNs' | 'nlink' | 'mode'>

export const sameVersion = (a: FileVersion, b: FileVersion): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs && a.nlink === b.nlink && a.mode === b.mode

// One integrity -> catalog pass only. A launch ticket never owns this object.
// Exact absolute paths only, including case. Never key by Mod ID, inode or timestamp alone.
export class ScanDigests {
  private readonly rows = new Map<string, FileVersion & { sha256: string }>()
  private reused = 0
  private bytes = 0
  private invalid = false

  remember(file: string, stats: BigIntStats, sha256: string): void {
    const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode } = stats
    // Do not attempt to reuse digests on filesystems with no file ID or change timestamp.
    if (!ino || !ctimeNs || !nlink) return
    this.rows.set(file, { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode, sha256 })
  }

  has(file: string): boolean { return this.rows.has(file) }

  invalidate(): void { this.invalid = true }

  // Called after opening the file for reading. A mismatch invalidates this
  // inspection even if another read would now succeed with different bytes.
  take(file: string, stats: BigIntStats): string | undefined {
    const proof = this.rows.get(file)
    if (!proof) return
    this.rows.delete(file)
    if (!sameVersion(stats, proof)) {
      this.invalid = true
      return
    }
    this.reused++
    this.bytes += Number(stats.size)
    return proof.sha256
  }

  assertStable(): void {
    if (this.invalid) throw new Error('完整性校验后 MOD 文件发生变化，请重新检查。')
  }

  summary() { return { reused: this.reused, bytes: this.bytes } }
}
