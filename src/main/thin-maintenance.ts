import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FreezeConfig } from '../shared/types'
import type { ThinAction, ThinMaintenanceApi, ThinPlan } from '../shared/thin-maintenance'
import { directory, identity, optional, parse, replace, same, stamp } from './dedup-files'
import { inspectPath, readRegularFile, sha } from './incremental-files'
import { maintenanceProof } from './interrupted-maintenance-proof'
import { checkGame, copyIndependent, copyPlan, ready, rooted, verifyRefs } from './thin-maintenance-files'
import { dependents, encode, inventory, metadata, problem, related, removeRegistration, type Edit, type Inventory,
  type Item, type Options } from './thin-maintenance-index'

const join = path.join
const marker = (root: string) => join(root, 'metadata', 'thin-maintenance-pending.json')
type Request = { action: ThinAction; target: string; replacement?: string; id: string }
type Prepared = {
  plan: ThinPlan; state: Inventory; item: Item; operation: string; edits: Edit[]; affected: Item[]
  proof: string[]; copy?: Awaited<ReturnType<typeof copyPlan>>
}

function selected(state: Inventory, target: string) {
  const found = state.items.find(row => row.managed && row.root === target)
  if (!found) throw new Error('请选择当前版本库内可读取的版本。')
  return found
}

function rewrite(data: Prepared, item: Item, config: FreezeConfig) {
  const { state, edits } = data
  const after = encode(config)
  edits.push({ file: metadata(item.root), before: item.raw, after })
  if (state.current && state.currentRaw && (same(state.current.FreezeRoot, item.root)
      || same(state.current.FreezeRoot, item.config.FreezeRoot))) {
    if (state.current.Version !== item.config.Version ||
        state.current.GameJarSHA256 && state.current.GameJarSHA256 !== item.config.GameJarSHA256) {
      throw new Error('活动版本指针与原始配置不一致，请切换其他健康版本再试。')
    }
    edits.push({ file: state.currentFile, before: state.currentRaw, after })
  }
  data.affected.push(item)
}

async function rebind(data: Prepared, replacement: string) {
  const { state, plan, item, edits } = data
  const old = item.config.BaseFreezeRoot!
  const base = selected(state, replacement)
  if (!same(path.dirname(old), state.frozen) || same(old, base.root)) throw new Error('请选择同库搬迁后的新基础版目录。')
  if (await inspectPath(old)) throw new Error('旧基础版仍在原位置。重新绑定只适用于原位置已移空的搬迁。')
  const other = state.unknown.filter(root => !same(root, old))
  if (other.length || state.issues.length) throw new Error('无法核对全部依赖，请先处理未识别的其他版本。')
  const refs = dependents(state.items, old).filter(dep => !same(dep.root, base.root))
  plan.dependents = refs
  plan.destination = base.root
  if (!refs.length || refs.some(row => !row.managed)) throw new Error('存在其他版本库或外部依赖，不能批量改写。')
  await ready(base, state.managerRoot, old)
  const source = base.config
  const moved = !same(source.FreezeRoot, base.root)
  if (moved && source.StorageMode === 'Deduplicated') throw new Error('搬迁前请先解除基础版去重关系。')
  if (moved && (source.StorageMode === 'ThinReference' || !same(source.FreezeRoot, old))) throw new Error('新基础版的登记与原路径不符。')
  const game = await checkGame(base)
  data.proof.push(stamp(game))
  const updated = (row: Item) => {
    const config = rooted(row.config, row.root)
    if (config.LaunchArguments?.some(arg => !/^-cachedir=/i.test(arg) && arg.toLowerCase().includes(old.toLowerCase()))) {
      throw new Error('自定义启动参数仍指向原始目录，请先核对。' + row.name)
    }
    if (same(config.SourceFreezeRoot ?? '', old)) delete config.SourceFreezeRoot
    return config
  }
  if (moved) rewrite(data, base, updated(base))
  else if (state.current && same(state.current.FreezeRoot, old)) {
    throw new Error('原活动指针仍指向已搬迁的位置，请先激活新基础版。')
  }
  for (const dep of refs) {
    const thin = selected(state, dep.root)
    await ready(thin, state.managerRoot)
    if (!same(thin.config.BaseFreezeRoot ?? '', old)) throw new Error('发现不一致的引用路径。' + dep.name)
    const { mods, digest } = await verifyRefs(thin, base, game)
    data.proof.push(digest)
    plan.files += mods.reduce((total, mod) => total + mod.files, 0)
    const next = { ...updated(thin), GamePath: join(base.root, 'game'), BaseFreezeRoot: base.root, BaseGamePath: join(base.root, 'game'),
      SourceFreezeRoot: base.root, ReferencedMods: mods }
    rewrite(data, thin, next)
    const file = join(thin.root, 'metadata', 'reuse-record.json')
    const before = await optional(file)
    if (before) {
      const record = parse<{ schemaVersion: number; source: string; target: string; analysis?: { contextPath: string | null } }>(before)
      if (record.schemaVersion !== 2 || !same(record.source, old) || !same(record.target, thin.root)) {
        throw new Error('薄版复用记录与原路径不符。' + dep.name)
      }
      if (record.analysis) record.analysis.contextPath = null
      edits.push({ file, before, after: encode({ ...record, source: base.root, referencedMods: mods }) })
    }
  }
  if (state.settingsRaw && state.settings?.activeVersionRoot && same(state.settings.activeVersionRoot, old)) {
    edits.push({ file: state.settingsFile, before: state.settingsRaw, after: encode({ ...state.settings, activeVersionRoot: base.root }) })
  }
  removeRegistration(state, old, edits)
  plan.notes.push('原基础版 ' + old, '仅更新版本配置、复用记录及相关活动指针。保留有效硬链接，逐文件校验回退副本。')
}

async function prepare(options: Options, request: Request): Promise<Prepared> {
  const { action, target, replacement, id } = request
  const state = await inventory(options)
  const item = selected(state, target)
  const operation = join(state.managerRoot, '.thin-maintenance', id)
  const space = await fs.statfs(state.frozen)
  const plan: ThinPlan = { action, target, token: '', destination: '', dependents: related(state.items, item),
    notes: [], blockers: [], files: 0, requiredBytes: 0, availableBytes: space.bavail * space.bsize }
  const data: Prepared = { state, plan, item, operation, edits: [], affected: [], proof: [] }
  try {
    if (typeof action !== 'string' || !['materialize', 'archive', 'rebind'].includes(action) ||
        (action === 'rebind') !== (typeof replacement === 'string' && !!replacement)) throw new Error('维护操作或目标无效。')
    await ready(item, state.managerRoot)
    await directory(path.dirname(operation), true)
    if (await inspectPath(operation)) throw new Error('操作目录已占用。')
    if (action === 'archive') {
      plan.destination = join(operation, 'archived', path.basename(target))
      plan.notes.push('将整个目录移出版本列表，保留其中的存档、MOD 和配置，不释放空间。恢复时需将它移回原路径。')
      if (plan.dependents.length) plan.blockers.push('仍有版本依赖此目录。请先处理下方全部依赖，无法移出。')
      if (state.catalog.issues.length) plan.blockers.push('存在未能核对的版本，不能确认无依赖。')
      if (item.active) plan.blockers.push('请先切换到另一个冻结版本。')
      if (item.config.StorageMode === 'Deduplicated') plan.blockers.push('请先在去重仓库解除共享资源。')
      if (item.config.StorageMode === 'ThinReference') plan.notes.push('此目录仍为薄版。归档后如需恢复，还需要原基础版。')
      removeRegistration(state, target, data.edits)
    } else {
      if (item.config.StorageMode !== 'ThinReference' || !item.config.BaseFreezeRoot) throw new Error('请选择需要维护的薄版。')
      if (action === 'rebind') await rebind(data, replacement!)
      else {
        const base = selected(state, item.config.BaseFreezeRoot)
        await ready(base, state.managerRoot)
        const game = await checkGame(base)
        const verified = await verifyRefs(item, base, game)
        plan.destination = join(state.frozen, 'independent_' + id)
        if (!/^[\x20-\x7e]+$/.test(plan.destination)) throw new Error('独立版本路径需为 ASCII，请检查管理目录。')
        if (await inspectPath(plan.destination)) throw new Error('目标目录已存在。')
        const copy = data.copy = await copyPlan(base, item)
        data.proof.push(stamp(game), verified.digest, copy.digest)
        plan.files = copy.game.entries.length + copy.cache.entries.length
        plan.requiredBytes = copy.game.bytes + copy.cache.bytes + (plan.files + 16) * 4096
        if (plan.requiredBytes > plan.availableBytes) plan.blockers.push('可用空间不足，无法完整创建独立副本。')
        plan.notes.push('从基础版复制基线内的游戏文件。薄版当前缓存、MOD 与存档将独立复制并重新生成清单。原版本与当前选择保持不变。')
        if (copy.omitted) plan.notes.push('基础版游戏目录有 ' + copy.omitted + ' 个额外文件，包含未列入游戏基线的插件时不会继承。')
      }
    }
  } catch (error) { plan.blockers.push(problem(error)) }
  return data
}

const digest = (data: Prepared) => stamp([data.state.digest, data.plan.destination, data.proof,
  data.edits.map(row => [row.file, sha(row.before), sha(row.after)])])

async function commit(options: Options, data: Prepared) {
  const { plan, edits, operation, state, item } = data
  await directory(path.dirname(operation), true)
  await fs.mkdir(path.dirname(operation), { recursive: true, mode: 0o700 })
  await directory(path.dirname(operation))
  await fs.mkdir(operation, { mode: 0o700 })
  await directory(operation)
  const beforePublish = async () => {
    await options.check()
    if ((await inventory(options)).digest !== state.digest) throw new Error('版本或依赖关系在执行期间发生变化，请重新检查。')
    await directory(operation)
    await directory(state.frozen)
  }
  if (plan.action === 'materialize') {
    const stage = join(operation, 'standalone')
    await copyIndependent(item, data.copy!, stage, plan.destination)
    await beforePublish()
    await directory(stage)
    if (await inspectPath(plan.destination)) throw new Error('新目录已被占用。')
    await fs.rename(stage, plan.destination)
    return '已生成独立完整版。原薄版仍然保留，可在版本管理中切换。' + plan.destination
  }

  const marks: string[] = []
  const written: Edit[] = []
  const record = encode({ action: plan.action, target: item.root, destination: plan.destination, operation,
    affected: data.affected.map(row => ({ root: row.root, dir: row.dir })), targetDir: item.dir,
    files: edits.map((row, i) => ({ file: row.file, backup: i + '.bak', before: sha(row.before), after: sha(row.after) })) })
  await fs.writeFile(join(operation, 'plan.json'), record, { flag: 'wx', flush: true })
  for (const [i, edit] of edits.entries()) await fs.writeFile(join(operation, i + '.bak'), edit.before, { flag: 'wx', flush: true })
  if (plan.action === 'archive') await fs.mkdir(path.dirname(plan.destination))
  await beforePublish()
  const retire = await maintenanceProof(options.base, 'thin', state.managerRoot, path.basename(operation), record, true)
  let archived = false
  const clear = async () => {
    for (const file of marks) {
      if (!(await readRegularFile(file)).equals(record)) throw new Error('操作记录已变化。')
      await fs.unlink(file)
    }
    await retire()
  }
  try {
    for (const row of data.affected) {
      const file = marker(row.root)
      await directory(path.dirname(file))
      await fs.writeFile(file, record, { flag: 'wx', flush: true })
      marks.push(file)
    }
    if (plan.action === 'archive') {
      const pending = join(operation, 'pending.json')
      await fs.writeFile(pending, record, { flag: 'wx', flush: true })
      marks.push(pending)
      if (identity((await inspectPath(item.root))!) !== item.dir || await inspectPath(plan.destination)) throw new Error('版本目录已变化。')
      await directory(path.dirname(plan.destination))
      await fs.rename(item.root, plan.destination)
      archived = true
    }
    for (const row of edits) {
      await replace(row.file, row.after, sha(row.before))
      written.push(row)
    }
    await options.check()
    for (const row of written) {
      if (!(await readRegularFile(row.file)).equals(row.after)) throw new Error('写入后的登记与预览不符。')
    }
  } catch (error) {
    try {
      for (const row of written.reverse()) await replace(row.file, row.before, sha(row.after))
      if (archived) {
        if (await inspectPath(item.root) || identity((await inspectPath(plan.destination))!) !== item.dir) throw new Error('归档已变化。')
        await fs.rename(plan.destination, item.root)
      }
      await clear()
    } catch {
      throw new Error('未完整恢复，请保留现场并核对操作备份。' + operation, { cause: error })
    }
    throw error
  }
  try { await clear() }
  catch { throw new Error('登记已提交，操作标记未清除，请检查 ' + operation) }
  return archived ? '已移至归档，保留全部原始文件。' + plan.destination
    : '已重新绑定 ' + plan.dependents.length + ' 个薄版。原始登记备份位于 ' + operation
}

export function createThinMaintenance(options: Options): ThinMaintenanceApi {
  let ticket: { request: Request; proof: string; token: string; expires: number } | undefined
  return {
    async scan() {
      ticket = undefined
      return (await inventory(options)).catalog
    },
    async preview(action, target, replacement) {
      ticket = undefined
      const request = { action, target, replacement, id: randomUUID() }
      const data = await prepare(options, request)
      if (!data.plan.blockers.length) {
        data.plan.token = randomUUID()
        ticket = { request, proof: digest(data), token: data.plan.token, expires: Date.now() + 900_000 }
      }
      return data.plan
    },
    async apply(token, confirmed) {
      const prior = ticket
      ticket = undefined
      if (!prior || prior.token !== token || prior.expires < Date.now() || confirmed !== true) throw new Error('请先检查并明确确认本次操作。')
      await options.check()
      const data = await prepare(options, prior.request)
      if (data.plan.blockers.length) throw new Error(data.plan.blockers.join(' '))
      if (digest(data) !== prior.proof) throw new Error('版本、来源或引用在预览后已变化，请重新检查。')
      await options.check()
      return commit(options, data)
    }
  }
}
