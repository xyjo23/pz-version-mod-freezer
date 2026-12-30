import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { IncrementalSource, IncrementalTarget } from '../shared/incremental'
import type { ZombieAction, ZombieApi, ZombieStatus } from '../shared/zombiebuddy'
import { createExperimentalAgents, nativeRecord, readRuntime } from './experimental-agents'
import { baselineRoots, checkedDirectory, fingerprintTree, inspectPath, readRegularFile, sha, stageTree, type Tree } from './incremental-files'
import { resolveTarget } from './incremental-service'
import { zombieCatalog } from './zombiebuddy-catalog'
import { checkedNative, checkNativeOptions } from './zombiebuddy-native'
import { cachedRoot, folderName, gameFiles, libraryPackage, packageAt, sourceChoice, workshopPackage, type LocalPackage, type Source } from './zombiebuddy-sources'
import { applyZombieFiles, checkedArchiveDirectory } from './zombiebuddy-transaction'

type Options = {
  base: string
  target(expected: string): Promise<IncrementalTarget>
  check(): Promise<void>
  workshop(): Promise<IncrementalSource>
  official?(version: string, parent: string): Promise<string>
  checkThin?(target: IncrementalTarget, names: string[]): Promise<void>
  after?(target: IncrementalTarget): Promise<string | undefined>
}
type Ticket = { token: string; expires: number; expected: string; action: ZombieAction; choice?: string; digest: string }
const explain = (error: unknown) => error instanceof Error ? error.message : String(error)
const supported: string[] = zombieCatalog.map(item => item.version)

export function createZombieBuddy(options: Options): ZombieApi {
  const agents = createExperimentalAgents({ ...options, pickJar: async () => null })
  const library = path.join(options.base, 'zombiebuddy-library')
  let ticket: Ticket | undefined

  // Never replace an existing library item. A partial import cannot be selected.
  async function remember(local: LocalPackage, gameVersion: string, staging?: string) {
    const dest = path.join(library, local.pair.release.version)
    await checkedArchiveDirectory(library)
    if (await inspectPath(dest)) {
      const prior = await libraryPackage(dest, gameVersion)
      if (prior.choice.version !== local.pair.release.version) throw new Error('本地版本库目录与版本号不符。')
      return
    }
    const dir = staging ?? await fs.mkdtemp(path.join(library, 'copy-'))
    if (!staging) await stageTree(local.root, path.join(dir, folderName), local.tree)
    await fs.writeFile(path.join(dir, 'verified.txt'), local.tree.digest, { flag: 'wx' })
    await fs.rename(dir, dest)
  }

  async function scan(expected: string) {
    if (!expected || expected === 'Steam') throw new Error('请先选择本库完整或去重冻结版。')
    const target = await options.target(expected)
    const { config } = target
    if (config.FreezeRoot !== expected) throw new Error('已切换冻结版，请重新检查。')
    const t = await resolveTarget(target)
    if (!/^42\./.test(t.version)) throw new Error('当前支持 Windows x64 的 Build 42 冻结版。')
    const game = config.GamePath
    const record = await nativeRecord(options.base, config)
    const { entry, conflict } = record
    if (conflict) throw new Error(conflict)
    const previous = await gameFiles(game)
    const baseline = await readRegularFile(t.baseline)
    baselineRoots(baseline)
    const gameList = path.join(config.ManifestPath!, 'game.sha256.csv')
    if (await inspectPath(gameList) && /^"(ZombieBuddy\.jar|zbNative\.dll)",/im.test((await readRegularFile(gameList)).toString())) {
      throw new Error('原版游戏清单已含加载器文件。请使用干净的冻结版，避免改动原始基线。')
    }
    const notes: string[] = []
    const sources: Source[] = []
    const found = await cachedRoot(t.mods, t.version, entry?.mod?.folder)
    const root = found ?? path.join(t.mods, entry?.mod?.folder ?? folderName)
    let existing: Tree | undefined
    let cache: LocalPackage | undefined
    if (found) {
      try {
        const local = await packageAt(found)
        existing = local.tree
        if (entry?.mod && local.tree.digest !== entry.mod.digest) throw new Error('已登记的 MOD 缓存内容发生变化。')
        cache = local
        sources.push(sourceChoice('cache', '当前冻结版的 MOD 缓存', cache.pair.release, cache))
      } catch (error) {
        if (!entry) throw error
        existing ??= await fingerprintTree(found, true)
        notes.push(explain(error))
      }
    }
    let version: string | null = entry?.native?.version ?? null
    let state: ZombieStatus['state'] = 'absent'
    if (entry) {
      try {
        await checkedNative(game, entry.owned!, version!)
        if (cache?.pair.release.version !== version) throw new Error('MOD 缓存缺失、已变更或与加载器版本不符。')
        state = 'installed'
      } catch (error) {
        state = 'damaged'
        notes.push('已登记的安装需要修复。' + explain(error))
      }
    } else if (previous.some(Boolean)) {
      const match = zombieCatalog.find(row => row.jar === previous[0]?.digest && row.dll === previous[1]?.digest)
      if (!match) throw new Error('游戏目录中有不完整或未识别的手动安装，原文件已保留。')
      version = match.version
      state = 'manual'
      notes.push('检测到完整且指纹匹配的手动安装，接管前不会改动它。')
    }
    let restriction = ''
    let runtime: Awaited<ReturnType<typeof readRuntime>> | undefined
    try {
      await checkNativeOptions(game, config.LaunchArguments)
      runtime = await readRuntime(config)
    } catch (error) {
      if (!entry) throw error
      restriction = explain(error)
      notes.push(restriction)
      state = 'damaged'
    }
    if (cache?.pair.release.version !== supported[0]) {
      try { sources.push(await workshopPackage(await options.workshop(), t.version)) }
      catch (error) { notes.push('本机工坊不可用。' + explain(error)) }
    }
    for (const release of zombieCatalog) {
      const dir = path.join(library, release.version)
      try {
        if (await checkedDirectory(dir, true)) {
          const item = await libraryPackage(dir, t.version)
          if (item.choice.version !== release.version) throw new Error('版本与目录不符。')
          sources.push(item)
        }
      } catch (error) { notes.push('已忽略异常版本库 ' + release.version + '。' + explain(error)) }
      if (options.official) sources.push(sourceChoice('official', '作者 GitHub · zed-0xff/ZombieBuddy · v' + release.version, release))
    }
    // Prefer reusing local bytes. Offer the newest supported release for an upgrade.
    const choices = sources.map(source => source.choice)
    const preferred = state === 'manual' || state === 'damaged' ? choices.find(c => c.version === version)
      : state === 'installed' ? choices.find(c => c.version === supported[0]) : choices.find(c => c.source !== 'official')
    const status: ZombieStatus = { game, cache: root, state, enabled: !!entry?.enabled, version, notes, choices,
      recommended: (preferred ?? choices[0])?.id ?? null, supported: [...supported] }
    const digest = sha(JSON.stringify([t.key, record.before, previous, root, existing?.digest, existing?.identity, sha(baseline),
      config.LaunchArguments, runtime, state, restriction]))
    return { status, digest, target, record, previous, root, existing, baseline, sources, runtime, restriction, cache, gameVersion: t.version }
  }

  type Scan = Awaited<ReturnType<typeof scan>>
  function plan(data: Scan, action: ZombieAction, choice?: string) {
    const { status, restriction, record, sources } = data
    const { enabled, version, state } = status
    const invalid = () => { throw new Error('当前状态或来源不支持该操作，请重新检查。') }
    const direct = action === 'disable' || action === 'remove' || action === 'enable'
    const source = direct ? undefined : sources.find(s => s.choice.id === choice)
    if (!direct && !source || direct && choice !== undefined) return invalid()
    const next = source?.choice.version ?? version
    if (!next) return invalid()
    if (restriction && action !== 'disable' && action !== 'remove') throw new Error(restriction)
    if (enabled && action !== 'disable') throw new Error('请先停用 ZombieBuddy。')
    const steps: string[] = []
    const warnings: string[] = []
    switch (action) {
      case 'install': if (state !== 'absent') return invalid(); break
      case 'adopt':
        if (state !== 'manual' || version !== next) return invalid()
        warnings.push('将登记现有 JAR 和 DLL 的归属。以后确认卸载时也会移除这两个文件。')
        break
      case 'repair': if (!record.entry || version !== next) return invalid(); break
      case 'update':
      case 'switch':
        if (state !== 'installed' || version === next || !version ||
            (action === 'update') !== (supported.indexOf(next) < supported.indexOf(version))) return invalid()
        break
      case 'disable':
        if (!enabled) return invalid()
        steps.push('下次启动此冻结版时不再加载 ZombieBuddy。')
        break
      case 'enable':
        if (state !== 'installed') return invalid()
        steps.push('只为此冻结版启用原生加载器。启动时重新检查文件并临时传入加载参数。')
        warnings.push('原生代码和 Java 插件具有当前用户权限。请仅启用你信任的文件。')
        break
      case 'remove':
        if (!record.entry) return invalid()
        steps.push('取消登记，只移除归属与指纹均匹配的 ZombieBuddy.jar 和 zbNative.dll。', '保留 MOD 缓存、本地版本库和修改过的文件。')
        break
      default: return invalid()
    }
    if (source) {
      if (source.choice.source === 'official') steps.push('从作者 GitHub 下载指定版本，核对发行文件和源码包的 SHA-256。')
      else steps.push('复核本地来源、版本和文件指纹。')
      if (source.local?.root !== data.root) {
        if (data.existing) warnings.push('将原 MOD 文件夹移到此冻结版 reports/zombiebuddy 下备份，包含其中的本地修改。')
        steps.push('导入配套 MOD，单独更新它的缓存清单。')
      }
      if (record.entry) warnings.push('现有同名原生文件将先移入操作备份，包括被修改或替换的文件。')
      steps.push(action === 'adopt' ? '保留并接管已核验的原生文件。' : '自动安装 ZombieBuddy.jar 和 zbNative.dll 并登记为停用。')
      warnings.push('完成后需单独启用。不会修改 MOD 顺序、存档或工坊订阅。')
    }
    return { source, version: next, steps, warnings }
  }

  return {
    async inspect(expected) {
      try { return (await scan(expected)).status }
      catch (error) {
        return { state: 'blocked', version: null, enabled: false, game: '', cache: '', notes: [explain(error)],
          choices: [], recommended: null, supported: [...supported] }
      }
    },
    async preview(expected, action, choice) {
      ticket = undefined
      const data = await scan(expected)
      const { source, version, steps, warnings } = plan(data, action, choice)
      if (source && data.existing && source.local?.root !== data.root) {
        await options.checkThin?.(data.target, [path.basename(data.root)])
      }
      const token = randomUUID()
      ticket = { expected, token, action, choice, digest: data.digest, expires: Date.now() + 600_000 }
      return { token, action, version, steps, warnings, source: source?.choice ?? null, game: data.status.game }
    },
    async apply(expected, token, confirmed) {
      const request = ticket
      ticket = undefined
      if (confirmed !== true || !request || request.expected !== expected || request.token !== token || request.expires <= Date.now()) {
        throw new Error('需要有效预览并明确确认本次操作。')
      }
      const { action, choice, digest } = request
      async function rescan() {
        await options.check()
        const data = await scan(expected)
        if (data.digest !== digest) throw new Error('冻结版或现有文件已变化，请重新预览。')
        return { data, ...plan(data, action, choice) }
      }
      let { data, source, version } = await rescan()
      if (action === 'remove' || action === 'disable' || action === 'enable') {
        return agents.change(expected, data.record.entry!.id, action, true)
      }
      let local = source!.local
      let download: string | undefined
      if (!local) {
        if (!options.official || source!.choice.source !== 'official') throw new Error('无法获取指定来源。')
        await checkedArchiveDirectory(library)
        download = await fs.mkdtemp(path.join(library, 'fetch-'))
        const root = await options.official(version, download)
        if (root !== path.join(download, folderName) || await cachedRoot(download, data.gameVersion) !== root) {
          throw new Error('官方安装包的目录或版本层不符。')
        }
        local = await packageAt(root)
        data = (await rescan()).data
      }
      if (local.pair.release.version !== version || !data.runtime || local.pair.info.classMajor > data.runtime.classMajor) {
        throw new Error('安装来源或 Java 运行时版本不匹配。')
      }
      const swap = local.root !== data.root
      if (swap && data.existing) await options.checkThin?.(data.target, [path.basename(data.root)])
      const warnings: string[] = []
      const save = async (item: LocalPackage, staged?: string) => {
        try { await remember(item, data.gameVersion, staged) }
        catch (error) { warnings.push('本地版本库未更新。' + explain(error)) }
      }
      if (swap && data.cache) await save(data.cache)
      const operation = await applyZombieFiles({ ...data, local, base: options.base, check: options.check, adopt: action === 'adopt' })
      if (source!.choice.source !== 'library') await save(local, download)
      if (swap) {
        const note = await options.after?.(data.target).catch(explain)
        if (note) warnings.push(note)
      }
      return ['ZombieBuddy ' + version + ' 已就绪，当前停用。', ...warnings, '操作记录 ' + operation].join('\n')
    }
  }
}
