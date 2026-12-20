import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AgentIdentity } from '../shared/experimental-agents'
import { checkedDirectory, inspectPath, sha } from './incremental-files'
import { snapshotFile, zombiePremain } from './experimental-agent-inspect'
import { zombieCatalog } from './zombiebuddy-catalog'

// Versioned allow-list. JAR verified against the author's v2.3.4 release.
// DLL fingerprint from that release's Workshop distribution, item 3619862853.
// Never infer trust from a mod ID, a PE header or a filename alone.
export const zombie234 = zombieCatalog.find(v => v.version === '2.3.4')!
export function releaseByVersion(version: string) {
  const row = zombieCatalog.find(r => r.version === version)
  if (!row) throw new Error('未验证的 ZombieBuddy 版本。')
  return row
}
const files = ['ZombieBuddy.jar', 'zbNative.dll'] as const
type Name = typeof files[number]
export type NativeReceipt = Partial<Record<Name, string>>
const digest = (name: Name, version: string) => name === files[0] ? releaseByVersion(version).jar : releaseByVersion(version).dll

export function validateNative(info: AgentIdentity) {
  const release = zombieCatalog.find(v => v.version === info.native?.version)
  if (info.source !== 'zombiebuddy-native' || info.premain !== zombiePremain || info.name !== files[0] ||
    !release || info.sha256 !== release.jar || info.native?.sha256 !== release.dll ||
    info.bytes !== release.jarBytes || info.native.bytes !== release.dllBytes) {
    throw new Error('此 ZombieBuddy 原生文件组合未通过版本核对。请检查官方版本与两个文件的指纹。')
  }
}

export async function nativeSource(jar: string, info: AgentIdentity) {
  const dll = await snapshotFile(path.join(path.dirname(jar), files[1]), 8 * 1024 * 1024)
  info.native = { version: zombieCatalog.find(r => r.jar === info.sha256)?.version ?? '', sha256: dll.digest, bytes: dll.bytes.length }
  validateNative(info)
  return dll
}

async function clearOfUpdates(game: string) {
  await checkedDirectory(game)
  for (const name of files) if (await inspectPath(path.join(game, name + '.new'))) {
    throw new Error('发现待替换的 ' + name + '.new，请先核对更新来源。')
  }
}

export async function checkNativeOptions(game: string, launchArguments: string[] = []) {
  await clearOfUpdates(game)
  // Adding the binaries must not activate an old manual installation.
  const commands = [...launchArguments]
  for (const launcher of ['ProjectZomboid64.json', 'ProjectZomboid64.bat', 'ProjectZomboid64ShowConsole.bat', 'ProjectZomboidOpenGLDebug64.bat']) {
    const file = path.join(game, launcher)
    if (await inspectPath(file)) commands.push((await snapshotFile(file, 1024 * 1024)).bytes.toString('utf8'))
  }
  if (commands.some(command => /(?:zbNative\b|ZombieBuddy\.jar\b)/i.test(command))) {
    throw new Error('已有 ZombieBuddy 启动参数。请先核对原安装，避免在停用状态下加载。')
  }
}

export async function nativeDestination(game: string, launchArguments: string[] = []) {
  await checkNativeOptions(game, launchArguments)
  for (const name of files) if (await inspectPath(path.join(game, name))) {
    throw new Error('游戏目录已存在 ' + name + '，不会覆盖。请先核对已有安装。')
  }
}

export async function checkedNative(game: string, owned: NativeReceipt, version: string = zombie234.version) {
  await clearOfUpdates(game)
  for (const name of files) {
    const current = await snapshotFile(path.join(game, name))
    if (current.identity !== owned[name] || current.digest !== digest(name, version)) {
      throw new Error(name + ' 已变化或安装未完成，请停用并核对原生安装。')
    }
  }
  return path.join(game, files[1])
}

// The disabled receipt survives a crash. Never delete a pre-existing file,
// an unrelated replacement (even with identical bytes), or a linked copy.
export async function removeNative(game: string, owned: NativeReceipt, version: string = zombie234.version) {
  await checkedDirectory(game)
  const kept: string[] = []
  for (const name of [...files].reverse()) {
    const file = path.join(game, name)
    const stat = await inspectPath(file)
    if (!stat) continue
    const current = await snapshotFile(file).catch(() => null)
    if (current?.digest !== digest(name, version) || current.identity !== owned[name]) {
      kept.push(name)
      continue
    }
    await fs.unlink(file)
  }
  return kept
}

export async function installNative(game: string, jar: Buffer, dll: Buffer, owned: NativeReceipt, persist: () => Promise<void>) {
  const jarHash = sha(jar)
  const release = zombieCatalog.find(r => r.jar === jarHash && r.dll === sha(dll))
  if (!release) throw new Error('原生安装文件指纹不符。')
  await nativeDestination(game)
  await persist()
  try {
    for (const name of files) {
      const file = path.join(game, name)
      await checkedDirectory(game)
      const handle = await fs.open(file, 'wx', 0o600)
      try {
        await handle.writeFile(name === files[0] ? jar : dll)
        await handle.sync()
        const stat = await handle.stat({ bigint: true })
        owned[name] = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join('-')
      } finally { await handle.close() }
      const written = await snapshotFile(file)
      if (written.digest !== digest(name, release.version)) throw new Error('原生文件写入后校验失败。')
      // Windows finalizes last-write time when the last writer closes.
      if (written.identity.split('-').slice(0, 2).join('-') !== owned[name]!.split('-').slice(0, 2).join('-')) {
        throw new Error('原生文件在写入时被替换。')
      }
      owned[name] = written.identity
      await persist()
    }
    await checkedNative(game, owned, release.version)
  } catch (error) {
    await removeNative(game, owned, release.version).catch(() => undefined)
    throw new Error('原生安装未完成。请复核后移除停用的记录。' + (error instanceof Error ? error.message : ''))
  }
}
