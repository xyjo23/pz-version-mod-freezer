import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { assertSegment, checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'

export type WorldIntent = { home: string; game: string; cache: string; context: string; version: string }

// A prior process may have terminated before reaching the menu. Never allow
// another launch to execute its script, including via a shared game tree.
export async function assertResumeSlotClear(game: string) {
  const client = path.join(game, 'media', 'lua', 'client')
  if (!await checkedDirectory(client, true)) return
  const file = (await fs.readdir(client)).find(n => /^PZVaultResume_[0-9a-f]{32}\.lua$/i.test(n))
  if (file) throw new Error('发现上次继续世界的残留脚本。请等游戏完全退出，若仍提示请移出此文件并复检。' + path.join(client, file))
}

export async function continuationTarget(input: WorldIntent) {
  const { home, game, cache, context, version } = input
  if (!/^42\.(?:21|23)(?:\.|$)/.test(version) || path.relative(home, game) !== 'game' ||
      path.relative(home, cache) !== 'cache') throw new Error('仅支持独立游戏目录的 42.21 或 42.23 冻结版。')
  const [mode, name, file, ...extra] = path.relative(path.join(cache, 'Saves'), context).split(path.sep)
  if (extra.length || !mode || !name || !['Sandbox', 'Apocalypse', 'Survivor', 'Builder'].includes(mode) ||
      file?.toLowerCase() !== 'mods.txt') throw new Error('仅可继续有独立 MOD 清单的单人世界。')
  assertSegment(name)
  const client = path.join(game, 'media', 'lua', 'client')
  await checkedDirectory(path.dirname(context))
  await checkedDirectory(client)
  await assertResumeSlotClear(game)
  const id = await inspectPath(path.dirname(context))
  for (const item of [context, path.join(path.dirname(context), 'map_ver.bin'), path.join(path.dirname(context), 'players.db')]) {
    const stat = await inspectPath(item)
    if (!stat?.isFile() || stat.nlink !== 1n) throw new Error('缺少独立的玩家、世界版本或 MOD 清单文件。请在游戏内手动选档。')
  }
  return { mode, name, client, identity: String(id?.dev) + '/' + String(id?.ino) }
}


// This is a short-lived, standalone client script for a private game tree.
// Register only for the initial menu, and leave the normal in-game validation
// and confirmation dialogs intact. No mod list or latestSave.ini is edited.
export async function armWorldContinue(input: WorldIntent) {
  const { mode, name, client } = await continuationTarget(input)
  const id = randomUUID().replaceAll('-', '')
  const marker = 'PZVAULT_MENU_' + id
  const entry = path.join(client, 'PZVaultResume_' + id + '.lua')
  const consoleFile = path.join(input.cache, 'console.txt')
  const deadline = Math.floor(Date.now() / 1000) + 240
  const script = [
    'local first = true',
    'local frames = 0',
    'local function resumeOnce()',
    '    if not MainScreen or not MainScreen.instance or not MainScreen.continueLatestSave then return end',
    '    frames = frames + 1',
    '    if frames < 30 then return end',
    '    Events.OnFETick.Remove(resumeOnce)',
    '    if getTimestamp() > ' + deadline + ' or MainScreen.instance.checkSavefileModal then return end',
    '    for _, folder in ipairs(getFullSaveDirectoryTable()) do',
    '        local target = getSaveInfo(folder)',
    '        if target and target.gameMode == ' + JSON.stringify(mode) + ' and target.saveName == ' + JSON.stringify(name) + ' then',
    '            print("PZVAULT_CONTINUE_REQUESTED")',
    '            MainScreen.continueLatestSave(target.gameMode, target.saveName)',
    '            return',
    '        end',
    '    end',
    'end',
    'Events.OnMainMenuEnter.Add(function()',
    '    if first and getTimestamp() <= ' + deadline + ' then',
    '        first = false',
    '        print("' + marker + '")',
    '        Events.OnFETick.Add(resumeOnce)',
    '    end',
    'end)', ''
  ].join('\n')
  const f = await fs.open(entry, 'wx')
  const owned = await f.stat({ bigint: true })
  try { await f.writeFile(script, 'utf8') } finally { await f.close() }
  let timer: ReturnType<typeof setInterval> | undefined
  let closing: Promise<void> | undefined
  let cleanupRequested = false
  const cleanup = () => closing ??= (async () => {
    cleanupRequested = true
    await checkedDirectory(client)
    const stat = await inspectPath(entry)
    if (stat?.isFile() && stat.ino === owned.ino && stat.dev === owned.dev && stat.nlink === 1n &&
        stat.size === BigInt(Buffer.byteLength(script)) && sha(await readRegularFile(entry)) === sha(script)) await fs.unlink(entry)
    clearInterval(timer)
  })().catch(error => {
    // A transient Windows file lock must not disable subsequent cleanup.
    closing = undefined
    throw error
  })
  let reading = false
  timer = setInterval(async () => {
    if (reading) return
    reading = true
    try {
      if (cleanupRequested || Date.now() > deadline * 1000) { await cleanup(); return }
      await checkedDirectory(input.cache)
      const stat = await inspectPath(consoleFile)
      if (!stat?.isFile() || stat.nlink !== 1n) return
      const log = await fs.open(consoleFile, 'r')
      try {
        const tail = Buffer.alloc(65536)
        await log.read(tail, 0, tail.length, Math.max(0, Number(stat.size) - tail.length))
        if (tail.includes(marker)) await cleanup()
      } finally { await log.close() }
    } catch { /* Windows can briefly lock the log during rotation. */ } finally { reading = false }
  }, 350)
  timer.unref()
  return { entry, cleanup }
}
