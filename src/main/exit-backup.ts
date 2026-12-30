import path from 'node:path'
import type { GameSession, GameSessionContext } from '../shared/game-session'
import type { AutoPolicy } from '../shared/care'
import type { SaveContext } from '../shared/save-center'
import { atomicWriteJsonIfChanged } from './safe-write'
import { inspectPath, readRegularFile } from './incremental-files'
import { createAutoBackup, listSaves, supportsExitBackup } from './save-center'
import { observedSave } from './world-load-log'

const checked = (p: AutoPolicy) => {
  if (typeof p?.enabled !== 'boolean' || !Number.isInteger(p.keep) || p.keep < 1 || p.keep > 30) {
    throw new Error('请设置每个世界保留 1 至 30 份退出备份。')
  }
  return { enabled: p.enabled, keep: p.keep }
}

type Launch = { cachePath: string; source: GameSession['source']; session: GameSessionContext }
type Options = {
  base: string
  resolve(target: string): Promise<SaveContext>
  run(work: () => Promise<string>): Promise<string>
  check(): Promise<void>
}

export function exitBackups({ base, resolve, check, run }: Options) {
  const file = path.join(base, 'exit-backup.json')
  async function policy(): Promise<AutoPolicy> {
    if (!await inspectPath(file)) return { enabled: false, keep: 5 }
    return checked(JSON.parse((await readRegularFile(file)).toString()))
  }
  async function configure(value: AutoPolicy) {
    const settings = checked(value)
    if (await inspectPath(file)) await readRegularFile(file)
    await atomicWriteJsonIfChanged(file, settings)
    return settings
  }

  // Bind only directories enumerated by the main process. A log line must
  // never select an arbitrary file or become an instruction to replace a save.
  async function prepare({ cachePath, session, source }: Launch) {
    if (source !== 'Frozen' || session.context === 'server' || !(await policy()).enabled) return
    const root = path.dirname(cachePath)
    const ctx = await resolve(root)
    if (!ctx.managed || ctx.source !== 'Frozen' || ctx.cachePath !== cachePath) return
    const entries = () => listSaves(path.join(cachePath, 'Saves'), [])
    const before = new Map((await entries()).map(s => [s.folder.toLowerCase(), s.id]))
    session.onExit = async row => {
      if (row.status !== 'normal' || row.exitCode !== 0) return '本次未确认正常退出，跳过自动备份。'
      const seen = new Set<string>()
      const reasons = new Set<string>()
      if (!row.loads?.length) reasons.add('未检测到世界载入')
      for (const load of row.loads ?? []) {
        const folder = observedSave(load)
        if (!load.entered) reasons.add('未确认进入世界')
        else if (!load.saveSeen) reasons.add('未检测到保存记录')
        else if (!folder) reasons.add('未取得唯一的世界路径，首次创建世界时可能发生')
        else seen.add(folder)
      }
      const skipped = () => [...reasons].join('；') + '。请在存档中心核对并手动备份。'
      if (!seen.size) return '本次未自动备份。' + skipped()
      return run(async () => {
        const current = await policy()
        if (!current.enabled) return '退出时已关闭自动备份。'
        await check()
        const fresh = await resolve(root)
        if (!fresh.managed || fresh.cachePath !== cachePath || fresh.managerRoot !== ctx.managerRoot ||
          fresh.version !== ctx.version || fresh.buildId !== ctx.buildId) throw new Error('游戏版本或版本库已切换。')
        let count = 0, retained = 0, paused = false
        for (const item of await entries()) {
          const folder = item.folder.toLowerCase()
          if (!seen.delete(folder)) continue
          if (!supportsExitBackup(item.mode)) {
            reasons.add('模式不支持，仅覆盖 Sandbox、Apocalypse、Survivor 和 Builder')
            continue
          }
          if (before.has(folder) && before.get(folder) !== item.id) {
            reasons.add('同名世界的目录身份已变化')
            continue
          }
          const receipt = await createAutoBackup(fresh, item.id, current.keep, check)
          if (!receipt.verifiedId) throw Error('新自动备份未通过复核。')
          row.verifiedBackupIds ??= []
          row.verifiedBackupIds.push(receipt.verifiedId)
          row.backedUpSaveIds ??= []
          row.backedUpSaveIds.push(item.id)
          retained += receipt.retentionSkipped ?? 0
          paused ||= !!receipt.retentionPaused
          count++
        }
        if (seen.size) reasons.add('记录的路径未匹配到当前版本中的世界')
        if (!count) return '本次未自动备份。' + skipped()
        return '退出自动备份已完成，共 ' + count + ' 个世界。' +
          (reasons.size ? '部分载入未覆盖。' + skipped() : '') +
          (retained ? '另有 ' + retained + ' 份旧备份身份不明，已保留并跳过轮换。' : '') +
          (paused ? '备份验证或清理失败，已暂停轮换，请到存档中心核对。' : '')
      })
    }
  }
  return { policy, configure, prepare }
}
