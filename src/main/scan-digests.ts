import type { BigIntStats } from 'node:fs'
import path from 'node:path'

export type FileVersion = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs' | 'birthtimeNs' | 'nlink' | 'mode'>

export const sameVersion = (a: FileVersion, b: FileVersion): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs && a.nlink === b.nlink && a.mode === b.mode

// One integrity -> catalog pass only. A launch ticket never owns this object.
// Exact absolute paths only, including case. Never key by Mod ID, inode or timestamp alone.
export class ScanDigests {
  private readonly rows = new Map<string, FileVersion & { sha256: string }>()
  private game?: { root: string; paths: ReadonlySet<string> }
  private reused = 0
  private bytes = 0
  private invalid = false

  // Electron 33 has a substantially higher per-file async cost than standalone
  // Node. Avoid worker startup on small scans and on the standalone CLI.
  constructor(readonly workerThreshold = process.versions.electron ? 4096 : Infinity) {}
  readonly threaded = { verified: 0, catalog: 0, fallbacks: 0 }
  // Diagnostic timings belong to one inspection. Never include them in a
  // fingerprint or compare them when consuming a launch ticket.
  readonly timings: string[] = []
  get pending() { return this.rows.size }

  remember(file: string, stats: FileVersion, sha256: string): void {
    const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode } = stats
    // Do not attempt to reuse digests on filesystems with no file ID or change timestamp.
    if (!ino || !ctimeNs || !nlink) return
    this.rows.set(file, { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs, nlink, mode, sha256 })
  }

  has(file: string): boolean { return this.rows.has(file) }

  // The final on-disk inventory includes untracked files. This index is only
  // used to report path overlap, never to certify file integrity or identity.
  rememberGame(root: string, paths: Iterable<string>): void {
    const names = new Set<string>()
    for (const name of paths) names.add(process.platform === 'win32' ? name.toLowerCase() : name)
    this.game = { root, paths: names }
  }

  gameContains(root: string, relative: string): boolean | undefined {
    if (!this.game || this.game.root !== root) return
    const name = path.normalize(relative)
    return this.game.paths.has(process.platform === 'win32' ? name.toLowerCase() : name)
  }

  invalidate(): void { this.invalid = true }

  // Called after opening the file for reading. A mismatch invalidates this
  // inspection even if another read would now succeed with different bytes.
  take(file: string, stats: FileVersion): string | undefined {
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
