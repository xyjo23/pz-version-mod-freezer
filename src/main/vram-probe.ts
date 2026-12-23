import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { validReading, type VramReading } from '../shared/vram'

type ProbeHost = {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  resolve: (file: string) => Promise<string>
  execute: (file: string, args: string[], options: ExecFileOptionsWithStringEncoding) => Promise<{ stdout: string; stderr: string }>
}

// The query reports whole-card memory, including other programs. With multiple
// NVIDIA rows there is no reliable association with the game's active adapter.
function parseSample(stdout: string): VramReading | null {
  const row = /^([0-9]+)[ \t]*,[ \t]*([0-9]+)$/.exec(stdout.trim())
  if (!row) return null
  const reading = { totalMiB: Number(row[1]), usedMiB: Number(row[2]) }
  return validReading(reading) ? reading : null
}

async function readSample(host: ProbeHost): Promise<VramReading | null> {
  const root = host.env.SystemRoot
  if (host.platform !== 'win32' || !root || !/^[A-Z]:\\Windows$/i.test(root)) return null
  if (host.env.SystemDrive && host.env.SystemDrive.toLowerCase() !== root.slice(0, 2).toLowerCase()) return null
  if (host.env.windir && host.env.windir.toLowerCase() !== root.toLowerCase()) return null
  const system32 = win32.join(root, 'System32')
  const folders = [system32]
  // Some NVML versions require ProgramFiles to initialize. Keep the search
  // path independent of the game directory and the launcher's inherited PATH.
  const env: NodeJS.ProcessEnv = { SystemRoot: root, windir: root }
  const programs = host.env.ProgramW6432 || host.env.ProgramFiles
  if (programs && /^[A-Z]:\\Program Files$/i.test(programs)) {
    env.ProgramFiles = programs
    folders.push(win32.join(programs, 'NVIDIA Corporation', 'NVSMI'))
  }
  for (const folder of folders) {
    const file = win32.join(folder, 'nvidia-smi.exe')
    try {
      if ((await host.resolve(file)).toLowerCase() !== file.toLowerCase()) return null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return null
    }
    const { stdout, stderr } = await host.execute(file, ['--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'], {
      encoding: 'utf8', windowsHide: true, shell: false, timeout: 1500, maxBuffer: 4096,
      cwd: folder, env: { ...env, PATH: folder === system32 ? system32 : folder + ';' + system32 }
    })
    return stderr.trim() ? null : parseSample(stdout)
  }
  return null
}

export function createVramProbe(host: ProbeHost) {
  let pending: Promise<VramReading | null> | undefined
  // Share concurrent reads. A later request always gets a fresh observation.
  return () => pending ??= readSample(host).catch(() => null).finally(() => { pending = undefined })
}

export const probeVram = createVramProbe({ platform: process.platform, env: process.env, resolve: realpath, execute: promisify(execFile) })
