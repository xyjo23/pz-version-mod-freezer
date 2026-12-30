import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { RecoveryHint, RecoveryIndex, WorldProtection } from '../shared/care'
import type { FreezeVersionSummary } from '../shared/types'
import type { JobFeed } from '../shared/task-center'
import { checkedDirectory, inspectPath, readRegularFile, sha } from './incremental-files'
import { listSaveCenter, supportsExitBackup } from './save-center'
import { lastLocalSession } from './game-session'

export async function volumeCapacity(manager: string) {
  await checkedDirectory(manager)
  const { bavail, bsize } = await fs.statfs(manager)
  return { manager, free: bavail * bsize }
}

const same = (a: string, b: string) => !path.relative(a, b)
async function subdirs(folder: string) {
  if (!await checkedDirectory(folder, true)) return []
  return (await fs.readdir(folder, { withFileTypes: true })).filter(e => e.isDirectory() && !e.isSymbolicLink())
}

const markers = [
  ['reports/mod-packages/pending.json', 'care', '受管 MOD 安装'],
  ['reports/zombiebuddy/pending.json', 'care', 'ZombieBuddy'],
  ['metadata/thin-maintenance-pending.json', 'care', '薄版维护'],
  ['metadata/dedup-pending.json', 'dedup', '去重转换'],
  ['reports/game-repair/pending.json', 'repair', '游戏补缺'],
  ['reports/mod-repair/pending.json', 'mod-repair', 'MOD 修复']
] as const

async function present(file: string) {
  return await checkedDirectory(path.dirname(file), true) && !!await inspectPath(file)
}

async function bounded(file: string, max: number) {
  if (!await checkedDirectory(path.dirname(file)) || Number((await inspectPath(file))?.size ?? Infinity) > max) throw Error()
  return (await readRegularFile(file)).toString('utf8')
}

async function incremental(root: string) {
  const dir = path.join(root, 'reports', 'incremental')
  const file = path.join(dir, 'latest')
  if (!await present(file)) return false
  const id = await bounded(file, 64)
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error()
  const { transaction, digest } = JSON.parse(await bounded(path.join(dir, id, 'receipt.json'), 32 * 1024 ** 2))
  if (transaction?.id !== id || sha(JSON.stringify(transaction)) !== digest ||
    !['Prepared', 'Applied', 'RollingBack', 'RolledBack'].includes(transaction.status)) throw Error()
  return transaction.status === 'Prepared' || transaction.status === 'RollingBack'
}

// This index is advisory. It never issues, consumes or invalidates a repair
// ticket and never opens an arbitrary user-selected archive outside the library.
export async function recoveryIndex(managerRoot: () => Promise<string>,
  snapshots: () => Promise<{ path: string; reason: string }[]>, jobs: () => Promise<JobFeed>): Promise<RecoveryIndex> {
  const manager = await managerRoot()
  await checkedDirectory(manager)
  const warnings: string[] = []
  const hints: RecoveryHint[] = []
  const add = (route: RecoveryHint['route'], label: string, detail: string, version?: string) =>
    hints.push({ route, label, detail, version })
  const roots = await subdirs(path.join(manager, 'frozen'))
  for (const entry of roots) {
    const root = path.join(manager, 'frozen', entry.name)
    for (const [file, route, label] of markers) {
      try {
        if (await present(path.join(root, file))) add(route, label, '有未完成标记，请在对应工具核对可执行的恢复方案。', root)
      } catch { warnings.push(entry.name + ' · 无法确认' + label + '标记，请检查权限和目录链接。') }
    }
    try {
      if (await incremental(root)) add('increment', '增量迁移', '上一次迁入或撤回尚未结束，请检查最近收据。', root)
    } catch { add('increment', '增量迁移', '收据无法验证，请保留原目录并手动核对。', root) }
  }
  const thin = path.join(manager, '.thin-maintenance')
  try {
    for (const item of await subdirs(thin)) {
      if (await present(path.join(thin, item.name, 'pending.json'))) add('care', '薄版工作目录', '可能与版本标记属于同一事务，请运行三类维护核对。')
    }
  } catch { warnings.push('未能查完薄版工作目录。') }
  try {
    for (const row of await snapshots()) {
      if (!path.relative(manager, row.path).startsWith('..') && !path.isAbsolute(path.relative(manager, row.path))) {
        const save = path.basename(row.path).startsWith('.pz-save-')
        add(save ? 'saves' : 'personal', save ? '存档暂存' : '快照或个人备份', row.reason + ' · ' + path.basename(row.path))
      }
    }
  } catch { warnings.push('快照和存档暂存记录未能完整核对。') }
  for (const name of ['.staging', 'incomplete']) {
    try {
      const entries = await subdirs(path.join(manager, name))
      if (entries.length) add('tasks', name === 'incomplete' ? '迁移归档' : '迁移暂存',
        name + ' 中有 ' + entries.length + ' 个目录。保留的历史归档不一定需要处理，请对照任务记录。')
    } catch { warnings.push('无法读取迁移目录 ' + name) }
  }
  try {
    const feed = await jobs()
    const interrupted = feed.jobs.filter(job => job.state === 'interrupted' && job.migration && same(job.migration.managerRoot, manager))
    if (interrupted.length) add('tasks', '迁移中断历史', interrupted.length + ' 条中断历史。重新预检前请确认是否已重试成功。')
    if (feed.warning) warnings.push('部分任务历史不可用。')
  } catch { warnings.push('未能核对中断任务历史。') }
  if (!same(await managerRoot(), manager)) throw new Error('检查期间管理目录已切换，请重新检查。')
  return { manager, hints, checked: roots.length, warnings }
}

export async function worldProtection(versions: FreezeVersionSummary[], base: string, target: string, id: string,
  enabled: boolean): Promise<WorldProtection> {
  const v = versions.find(v => v.origin === 'Managed' && v.freezeRoot === target && v.isHealthy)
  if (!v?.managerRoot || !v.cachePath || !same(path.dirname(v.freezeRoot), path.join(v.managerRoot, 'frozen')) ||
      !same(v.cachePath, path.join(v.freezeRoot, 'cache')) || v.shareInstallStatus === 'Quarantined') throw Error('世界所属版本不可用。')
  const center = await listSaveCenter({ managerRoot: v.managerRoot, cachePath: v.cachePath,
    source: 'Frozen', managed: true, version: v.version, buildId: v.buildId ?? 'unknown' })
  const save = center.saves.find(save => save.id === id)
  if (!save) throw Error('存档身份已变化。')
  const records = center.backups.filter(b => b.sourceSaveId === id && b.canReplace && b.mode === save.mode &&
    b.name === save.name && (b.kind === 'manual' || b.kind === 'auto'))
  const latest = records[0]
  const row = await lastLocalSession(path.join(base, 'game-sessions'), v.cachePath)
  const covered = !!row && row.status === 'normal' && row.exitCode === 0 && row.backedUpSaveIds?.includes(id) === true &&
    records.some(b => b.kind === 'auto' && row.verifiedBackupIds?.includes(b.id))
  const note = !supportsExitBackup(save.mode) ? '此模式不支持退出备份。'
    : !row ? '没有可关联的本版退出记录。'
    : row.status === 'starting' || row.status === 'running' ? '游戏仍在运行，等待退出。'
    : row.status !== 'normal' ? '上次未确认正常退出，请先核对已有副本。'
    : covered ? row.backupNote ?? '上次退出已备份。'
    : '无法确认上次退出已覆盖此世界。' + (row.backupNote ? '本版记录 · ' + row.backupNote : '')
  return { enabled, covered, note, latest: latest ? { createdAt: latest.createdAt,
    kind: latest.kind === 'auto' ? 'auto' : 'manual' } : undefined }
}
