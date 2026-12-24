import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { shell } from 'electron'

import type { SteamInstallation } from '../shared/types'
import { readGameIdentity } from './game-identity'

const execFileAsync = promisify(execFile)
const APP_ID = '108600'

const queryRegistryValue = async (key: string, value: string): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', key, '/v', value], { windowsHide: true })
    const match = stdout.match(new RegExp(`${value}\\s+REG_\\w+\\s+(.+)$`, 'im'))
    return match?.[1]?.trim() ?? null
  } catch {
    return null
  }
}

const getSteamCandidates = async (): Promise<string[]> => {
  const candidates = [
    await queryRegistryValue('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
    await queryRegistryValue('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
    await queryRegistryValue('HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'),
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam'
  ]
  return [...new Set(candidates.filter((candidate): candidate is string => Boolean(candidate && existsSync(candidate))).map((candidate) => path.resolve(candidate)))]
}

// Frozen launches only need the client. Bind the ticket to the resolved
// directory so redirecting an installation cannot switch clients silently.
export const detectSteamClientPath = async (): Promise<string | null> => {
  for (const root of await getSteamCandidates()) {
    const file = path.join(root, 'steam.exe')
    try {
      if (!(await fs.lstat(file)).isFile()) continue
      const executable = await fs.realpath(file)
      if (path.basename(executable).toLowerCase() === 'steam.exe') return path.dirname(executable)
    } catch { /* Try the next registered client. */ }
  }
  return null
}

// workshopRecords already enumerates the registered libraries. Refreshing an
// item needs neither a hash of the game nor a scan of the user's saves.
export const workshopLocations = async () => {
  const roots = await getSteamCandidates()
  return { steamPath: roots.find(root => existsSync(path.join(root, 'steamapps'))) ?? null, workshopPath: null }
}

const getLibraries = async (steamPath: string): Promise<string[]> => {
  const libraries = new Set<string>([path.resolve(steamPath)])
  try {
    const raw = await fs.readFile(path.join(steamPath, 'steamapps', 'libraryfolders.vdf'), 'utf8')
    for (const match of raw.matchAll(/^\s*"path"\s+"([^"]+)"/gim)) {
      const candidate = match[1].replace(/\\\\/g, '\\')
      if (existsSync(candidate)) libraries.add(path.resolve(candidate))
    }
  } catch {
    // The primary Steam library is still a valid candidate.
  }
  return [...libraries]
}

const countDirectories = async (directory: string): Promise<number> => {
  try {
    return (await fs.readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).length
  } catch {
    return 0
  }
}

export const detectSteamInstallation = async (): Promise<SteamInstallation> => {
  const steamCandidates = await getSteamCandidates()
  for (const steamPath of steamCandidates) {
    for (const libraryPath of await getLibraries(steamPath)) {
      const steamApps = path.join(libraryPath, 'steamapps')
      const manifestPath = path.join(steamApps, `appmanifest_${APP_ID}.acf`)
      if (!existsSync(manifestPath)) continue
      try {
        const manifest = await fs.readFile(manifestPath, 'utf8')
        const installName = manifest.match(/"installdir"\s+"([^"]+)"/i)?.[1]
        const buildId = manifest.match(/"buildid"\s+"([^"]+)"/i)?.[1] ?? 'unknown'
        const lastUpdated = Number(manifest.match(/"LastUpdated"\s+"(\d+)"/i)?.[1] ?? 0)
        if (!installName) continue
        const gamePath = path.join(steamApps, 'common', installName)
        const executablePath = path.join(gamePath, 'ProjectZomboid64.exe')
        if (!existsSync(executablePath)) continue
        const workshopPath = path.join(steamApps, 'workshop', 'content', APP_ID)
        const cachePath = path.join(os.homedir(), 'Zomboid')
        const identity = await readGameIdentity(gamePath, buildId, cachePath)
        const fullVersion = [identity.version, identity.revision].filter(Boolean).join(' ')
        return {
          detected: true,
          issue: null,
          steamPath,
          libraryPath,
          manifestPath,
          gamePath,
          executablePath,
          workshopPath,
          cachePath,
          version: identity.version,
          fullVersion,
          revision: identity.revision,
          gameJarSha256: identity.jarSha256,
          identityStatus: identity.status,
          cachedVersion: identity.cachedVersion,
          cachedRevision: identity.cachedRevision,
          buildId,
          installedAt: lastUpdated > 0 ? new Date(lastUpdated * 1000).toISOString() : (await fs.stat(manifestPath)).mtime.toISOString(),
          workshopProjectCount: await countDirectories(workshopPath)
        }
      } catch {
        continue
      }
    }
  }
  return {
    detected: false,
    issue: steamCandidates.length ? '已检测到 Steam，但没有找到 AppID 108600 的完整安装。' : '未检测到 Steam 安装目录。',
    steamPath: steamCandidates[0] ?? null,
    libraryPath: null,
    manifestPath: null,
    gamePath: null,
    executablePath: null,
    workshopPath: null,
    cachePath: path.join(os.homedir(), 'Zomboid'),
    version: 'unknown',
    fullVersion: '',
    revision: null,
    gameJarSha256: null,
    identityStatus: 'unknown',
    cachedVersion: null,
    cachedRevision: null,
    buildId: 'unknown',
    installedAt: null,
    workshopProjectCount: 0
  }
}

export const launchSteamGame = async (): Promise<boolean> => {
  await shell.openExternal(`steam://run/${APP_ID}`)
  return true
}

export const validateSteamGame = async (): Promise<boolean> => {
  await shell.openExternal(`steam://validate/${APP_ID}`)
  return true
}

export const openLocalPath = async (targetPath: string): Promise<boolean> => {
  if (!targetPath || !existsSync(targetPath)) return false
  return (await shell.openPath(targetPath)) === ''
}
