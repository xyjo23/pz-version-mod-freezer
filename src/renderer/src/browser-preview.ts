import { createRuntimePreview } from '../../shared/runtime-settings'
import { createGraphicsPreview } from '../../shared/graphics-settings'
import type { FreezeVersionSummary, LauncherSnapshot, ModCenterSnapshot, ModProfile, VaultApi } from '../../shared/types'

const previewSnapshot: LauncherSnapshot = {
  activeSource: 'Frozen',
  isConfigured: true,
  isHealthy: true,
  managerRoot: 'D:\\PZ_Freeze_Manager',
  enginePath: 'D:\\PZ_Freeze_Manager\\tools\\PZ-Freeze-Manager.ps1',
  config: {
    ManagerRoot: 'D:\\PZ_Freeze_Manager',
    FreezeRoot: 'D:\\PZ_Freeze_Manager\\frozen\\B42.12.3',
    GamePath: 'D:\\PZ_Freeze_Manager\\frozen\\B42.12.3\\game',
    CachePath: 'D:\\PZ_Freeze_Manager\\frozen\\B42.12.3\\cache',
    ReportPath: 'D:\\PZ_Freeze_Manager\\frozen\\B42.12.3\\reports',
    BackupPath: 'D:\\PZ_Freeze_Manager\\frozen\\B42.12.3\\backups',
    Version: '42.12.3',
    DisplayName: 'B42.21.0_build25485521_20261104_195505_长期生存主档',
    BuildID: '20489167',
    WorkshopProjectCount: 154,
    EffectiveModCount: 287
  },
  lastBackup: {
    name: 'cache-snapshot_20261110_102300.zip',
    createdAt: new Date(Date.now() - 1000 * 60 * 47).toISOString(),
    size: 48758784
  },
  issue: null
}

const previewProfile: ModProfile = {
  format: 'pz-vault-mod-profile', schemaVersion: 1, id: '11111111-1111-4111-8111-111111111111', name: '长期生存 MOD 清单',
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  game: { source: 'Frozen', sourceLabel: '长期生存主档', version: '42.22.2', buildId: '26486631', revision: '3d39148846', jarSha256: 'A'.repeat(64) },
  binding: { kind: 'save', name: 'save', sourcePath: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt' },
  loadout: { modIds: ['CommonSense'], workshopIds: ['2392709985'] }, catalog: { digest: 'B'.repeat(64), completeness: 'complete' },
  digestAlgorithm: 'SHA-256', profileDigest: 'C'.repeat(64)
}

const previewKinds = { lua: 0, 'pz-script': 0, 'java-archive': 0, 'jvm-bytecode': 0, 'native-binary': 0, xml: 0, json: 0, translation: 0, map: 0, asset: 0, media: 0, metadata: 0, other: 0 }
const previewModCenter: ModCenterSnapshot = {
  schemaVersion: 1, generatedAt: new Date().toISOString(), source: 'Frozen', sourceLabel: '长期生存主档', catalogPath: 'D:\\PZ_Freeze_Manager\\reports\\mod-catalog\\latest-frozen.json', catalogDigest: 'F'.repeat(64), completeness: 'complete',
  game: { version: '42.22.2', revision: '3d39148846', buildId: '26486631', jarSha256: 'A'.repeat(64), status: 'verified', source: 'binary', cachedVersion: '42.22.2', cachedRevision: '3d39148846', evidence: [] }, javaRuntime: { releasePath: 'E:\\ProjectZomboid\\jre64\\release', version: '25.0.5', major: 25, classMajor: 69, implementor: 'Azul Systems, Inc.' },
  summary: { discoveredMods: 3, resolvedMods: 3, unresolvedMods: 0, activeMods: 2, uniqueModIds: 3, workshopProjects: 2, duplicateModIds: 0, files: 228, bytes: 1800000, jars: 1, classes: 12, nativeBinaries: 0, javaArchivesAnalyzed: 1, javaClasses: 42, javaArchiveErrors: 0, projectZomboidClassReferences: 18, mixinArchives: 1, duplicateJavaClasses: 0, unreadable: 0, skippedLinks: 0, missingDependencies: 1, activeIncompatibilities: 0, modsWithBinaryCode: 1 },
  methodology: ['按 B42 版本目录选择有效层'], limitations: ['不执行 MOD 代码'],
  activeContext: { kind: 'save', name: 'save', path: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt', modIds: ['CommonSense', 'modoptions'], workshopIds: [], missingModIds: [], missingWorkshopIds: [] }, serverContexts: [],
  mods: [
    { catalogId: 'common-sense', name: 'Common Sense', modId: 'CommonSense', workshopId: '2392709985', source: 'Workshop', rootPath: 'E:\\Workshop\\2392709985\\mods\\CommonSense', active: true, version: { target: '42.22.2', selected: '42.22', variants: ['42.21', '42.22'], layers: ['common', '42.22'], minimum: null, maximum: null, resolutionIssue: null }, dependencies: { require: ['modoptions'], incompatible: [], loadAfter: ['modoptions'], loadBefore: [], missingRequired: [], activeIncompatible: [], requiredBy: [] }, content: { totalFiles: 128, totalBytes: 920000, contentDigest: 'B'.repeat(64), kindCounts: { ...previewKinds, lua: 72, asset: 44, metadata: 12 }, layerOverrides: 7, unreadable: 0, skippedLinks: 0, jars: 0, classes: 0, nativeBinaries: 0, javaArchives: [], duplicateJavaClasses: 0 }, flags: { duplicateModId: false, unresolved: false, hasBinaryCode: false, incompleteEvidence: false }, evidence: [] },
    { catalogId: 'mod-options', name: 'Mod Options', modId: 'modoptions', workshopId: '2169435993', source: 'Workshop', rootPath: 'E:\\Workshop\\2169435993\\mods\\modoptions', active: true, version: { target: '42.22.2', selected: '42.22', variants: ['42.22'], layers: ['42.22'], minimum: null, maximum: null, resolutionIssue: null }, dependencies: { require: [], incompatible: [], loadAfter: [], loadBefore: [], missingRequired: [], activeIncompatible: [], requiredBy: [{ catalogId: 'common-sense', name: 'Common Sense', modId: 'CommonSense' }] }, content: { totalFiles: 84, totalBytes: 740000, contentDigest: 'C'.repeat(64), kindCounts: { ...previewKinds, lua: 54, 'java-archive': 1, 'jvm-bytecode': 12, metadata: 17 }, layerOverrides: 0, unreadable: 0, skippedLinks: 0, jars: 1, classes: 12, nativeBinaries: 0, javaArchives: [{ relativePath: 'media/java/client/modoptions.jar', completeness: 'complete', classes: 42, minimumClassMajor: 61, maximumClassMajor: 61, nativeMethods: 0, projectZomboidReferences: 18, mixinFrameworks: ['SpongePowered Mixin'], mixinTargets: ['zombie/characters/IsoPlayer'], multiRelease: false, errors: [] }], duplicateJavaClasses: 0 }, flags: { duplicateModId: false, unresolved: false, hasBinaryCode: true, incompleteEvidence: false }, evidence: [] },
    { catalogId: 'local-tools', name: '幸存者工具扩展', modId: 'SurvivorTools', workshopId: null, source: 'Local', rootPath: 'C:\\Users\\Player\\Zomboid\\mods\\SurvivorTools', active: false, version: { target: '42.22.2', selected: null, variants: [], layers: ['common'], minimum: null, maximum: null, resolutionIssue: null }, dependencies: { require: ['Missing.Library'], incompatible: [], loadAfter: [], loadBefore: [], missingRequired: ['Missing.Library'], activeIncompatible: [], requiredBy: [] }, content: { totalFiles: 16, totalBytes: 140000, contentDigest: 'D'.repeat(64), kindCounts: { ...previewKinds, lua: 12, metadata: 4 }, layerOverrides: 0, unreadable: 0, skippedLinks: 0, jars: 0, classes: 0, nativeBinaries: 0, javaArchives: [], duplicateJavaClasses: 0 }, flags: { duplicateModId: false, unresolved: false, hasBinaryCode: false, incompleteEvidence: false }, evidence: [] }
  ]
}

export const installBrowserPreviewApi = (): void => {
  if (!import.meta.env.DEV || window.vault) return

  const now = new Date().toISOString()
  const task: import('../../shared/mod-download').DownloadTask = {
    id: 'sample', source: 'Local', name: 'RiversideTools.zip', status: 'completed', received: 351893, total: 351893,
    sha256: 'CB23'.repeat(16), error: null, createdAt: now
  }
  const previewOnly = async (): Promise<never> => { throw new Error('界面预览不会写入文件。') }
  let software = false
  const api: VaultApi = {
    rendering: {
      inspect: async () => ({ active: false, next: software }),
      set: async value => ({ active: false, next: (software = value) })
    },
    zombieBuddy: {
      inspect: async () => ({
        state: 'absent', enabled: false, version: null, game: previewSnapshot.config!.GamePath, cache: previewSnapshot.config!.CachePath,
        choices: [{ id: 'sample', version: '2.3.4', source: 'cache', label: '当前版本缓存（示例）', jar: 'A'.repeat(64), dll: 'B'.repeat(64) }],
        recommended: 'sample', supported: ['2.3.4'], notes: ['界面预览仅展示示例数据。']
      }),
      preview: previewOnly, apply: previewOnly
    },
    personalBackup: { preview: previewOnly, apply: previewOnly, verify: previewOnly },
    updateSafety: previewOnly,
    worldSnapshots: {
      verify: previewOnly, interruptions: async () => [], repairIndex: previewOnly,
      list: async () => ({ records: [], warnings: [] }),
      preview: previewOnly, apply: previewOnly
    },
    modRepair: {
      scan: async () => ({ revision: '', contexts: [], issues: [], warnings: [], last: null }),
      preview: previewOnly, apply: previewOnly, undo: previewOnly, recover: previewOnly
    },
    worlds: {
      check: previewOnly,
      list: async () => ({ worlds: [], warnings: [] }),
      bind: async () => { throw new Error('请使用桌面版管理世界。') },
      prepare: async () => { throw new Error('请使用桌面版选择世界。') }
    },
    runtime: createRuntimePreview(),
    graphics: createGraphicsPreview(),
    agents: { list: async () => ({ entries: [] }), preview: previewOnly, install: previewOnly, change: previewOnly },
    overlay: { configure: async () => {}, preview: previewOnly },
    updates: { check: previewOnly, download: previewOnly, install: previewOnly },
    tasks: {
      list: async () => ({ warning: '', jobs: [
        { id: 'demo', kind: 'migration', title: '创建版本 · 长期生存主档', state: 'running', phase: '复制独立游戏文件',
          started: Date.now() - 18000, finished: null, completedBytes: 7230000000, totalBytes: 15700000000,
          bytesPerSecond: 315000000, etaSeconds: 27, commands: ['pause', 'cancel'], canControl: true, message: '' },
        { id: 'sample', kind: 'analysis', title: '完整性校验', state: 'completed', phase: '完整性校验',
          started: Date.now() - 65000, finished: Date.now() - 24000, completedBytes: 0, totalBytes: null,
          bytesPerSecond: null, etaSeconds: null, commands: [], canControl: false, message: '' }
      ] }),
      command: previewOnly
    },
    servers: {
      list: async () => ({ names: [], last: null }),
      read: previewOnly, preview: previewOnly, preflight: previewOnly, apply: previewOnly, undo: previewOnly
    },
    shareV2: {
      prepare: previewOnly, create: previewOnly, inspect: previewOnly, trust: previewOnly,
      forget: previewOnly, apply: previewOnly, undo: previewOnly
    },
    thin: { scan: previewOnly, preview: previewOnly, apply: previewOnly },
    gameRepair: { preview: previewOnly, apply: previewOnly },
    dedup: { inspect: previewOnly, apply: previewOnly, recover: previewOnly, audit: previewOnly, collect: previewOnly },
    care: {
      onSessionChange: () => () => {},
      diagnostic: previewOnly, saveDiagnostic: previewOnly,
      overview: async () => ({ manager: '', hints: [], warnings: [], checked: 0 }),
      capacity: async () => ({ manager: '', free: 0 }),
      protection: async () => ({ enabled: false, covered: false, note: '仅预览' }),
      previewZip: previewOnly, importZip: previewOnly, policy: async () => ({ enabled: false, keep: 5 }),
      configure: previewOnly, space: previewOnly, recycle: previewOnly
    },
    interrupted: { scan: async () => [], apply: previewOnly },
    preservation: {
      getSaves: async () => ({
        saves: ['河畔镇', '物流中心', '森林营地'].map((name, i) => ({ id: String(i), name, mode: i === 1 ? 'Survivor' : 'Sandbox', modifiedAt: now })),
        backups: [
          { id: 'main', name: '河畔镇', mode: 'Sandbox', createdAt: now, kind: 'manual', files: 2800, bytes: 83456000, canCopy: true, canReplace: true, note: '冻结版本 · 42.12.3' },
          { id: 'old', name: '森林营地', mode: 'Sandbox', createdAt: now, kind: 'migration', files: null, bytes: null, canCopy: true, canReplace: false, note: '仅可恢复为新副本，请核对版本和 MOD。' }
        ],
        backupRoot: 'D:/Vault/save-backups', warnings: []
      }),
      previewRestore: async (_, backupId, mode) => ({
        backupId, mode, targetPath: 'D:/Vault/frozen/sample/cache/Saves/Sandbox/河畔镇' + (mode === 'copy' ? '_restored' : ''), token: 'demo',
        files: 2800, bytes: 83456000, added: 12, changed: 40, removed: 2, unchanged: 2748, warnings: ['原存档会先保留为独立的恢复前备份。']
      }),
      previewIncrement: async (_, source) => ({
        token: source ? 'demo' : '', last: null,
        items: source ? ['野外工具', '营地补给', '地图笔记'].map((name, i) => ({
          name, id: String(i), modId: 'SampleMod' + i, workshopId: source.startsWith('Workshop:') ? source.slice('Workshop:'.length) : null, destination: 'SampleMod' + i, files: 24, bytes: 1400000,
          blocker: i === 2 ? '目标已有同名 MOD' : null, requires: i === 1 ? ['SampleMod0'] : [], incompatible: []
        })) : []
      }),
      backupSave: previewOnly, exportSaveZip: previewOnly, restoreSave: previewOnly, applyIncrement: previewOnly, rollbackIncrement: previewOnly
    },
    getSnapshot: async () => previewSnapshot,
    detectSteam: async () => ({ detected: true, issue: null, steamPath: 'E:\\apps\\games', libraryPath: 'E:\\apps\\games', manifestPath: 'E:\\apps\\games\\steamapps\\appmanifest_108600.acf', gamePath: 'E:\\apps\\games\\steamapps\\common\\ProjectZomboid', executablePath: 'E:\\apps\\games\\steamapps\\common\\ProjectZomboid\\ProjectZomboid64.exe', workshopPath: 'E:\\apps\\games\\steamapps\\workshop\\content\\108600', cachePath: 'C:\\Users\\Player\\Zomboid', version: '42.22.2', fullVersion: '42.22.2 3d39148846', revision: '3d39148846', gameJarSha256: 'PREVIEW', identityStatus: 'verified', cachedVersion: '42.22.2', cachedRevision: '3d39148846', buildId: '26486631', installedAt: new Date(Date.now() - 86400000 * 4).toISOString(), workshopProjectCount: 154 }),
    downloads: {
      workshopRefresh: previewOnly,
      workshopUpdates: previewOnly,
      workshopBrowse: previewOnly,
      cancelWorkshopBrowse: previewOnly,
      workshopCover: previewOnly,
      workshopRequired: previewOnly,
      workshop: async () => [{ id: 'demoWorkshop', title: '河畔镇工具包', source: 'Steam', detail: '本机清单和 MOD 目录匹配', page: '', canDownload: false, workshopId: '1234567', workshopState: 'installed', modIds: ['RiversideTools'] }],
      nexusSsoStatus: async () => 'unavailable', connectNexusSso: previewOnly, cancelNexusSso: previewOnly,
      nexusStatus: async () => 'unconfigured', connectNexus: previewOnly, disconnectNexus: previewOnly, nexusLink: previewOnly,
      openNexusKeys: previewOnly, recheckNexus: previewOnly, cancelNexusCheck: previewOnly,
      nexusPackage: previewOnly,
      search: async () => [], open: previewOnly, start: previewOnly, importZip: previewOnly, control: previewOnly, list: async () => [task]
    },
    packages: {
      selection: async () => null,
      dependencies: previewOnly,
      installed: async () => [], install: previewOnly, change: previewOnly,
      inspect: async target => ({
        target, token: 'sample', task, luaFiles: 2, warnings: [],
        items: [{ id: 'sample', name: '河畔镇工具包', modId: 'RiversideTools', files: 36, bytes: 385271, requires: [], missing: [], bundled: [], blocker: null, update: null }]
      })
    },
    guard: {
      inspect: async () => ({
        token: 'fixture', checkedAt: now, source: 'Frozen', sourceLabel: '冻结版 · 生存测试', version: '42.21.0', buildId: '25485521',
        canLaunch: true, requiresAcknowledgement: true, checkedFiles: 25410, installedMods: 3, scopeLabel: '存档清单',
        context: previewModCenter.activeContext, contexts: [previewModCenter.activeContext!],
        repair: null, integrityPath: null, compatibilityPath: null,
        findings: [{ severity: 'warning', category: 'version', title: '地图资源存在覆盖', summary: '两个 MOD 定义了相同地图资源。', action: '请先使用存档副本验证。', modIds: ['MapA', 'MapB'] }]
      }),
      launch: previewOnly, repair: previewOnly
    },
    sessions: async () => [{
      id: 'mock', source: 'Frozen', version: '42.21.0', buildId: '25485521', context: 'save', modIds: ['MapA', 'MapB'],
      startedAt: now, updatedAt: now, endedAt: now, pid: 4200, exitCode: 1, status: 'crash', summary: '游戏在主菜单后异常退出',
      suggestion: '核对最近变更的 MOD，在副本中复测。', menuSeen: true, worldSeen: false,
      evidence: [{ kind: 'lua', message: 'Example.lua · 42 · sample error', count: 2, modId: 'MapB' }],
      limitations: ['日志关联无法单独确定退出原因。'], comparison: { sessionId: 'past', startedAt: now, version: '42.21.0', buildId: '25485521', versionChanged: false, added: ['MapB'], removed: [], orderChanged: false }
    }],
    validateSteam: async () => true,
    openPath: async () => true,
    listCurrentMods: async () => [
      { key: 'WS2392709985__CommonSense', name: 'Common Sense', modId: 'CommonSense', workshopId: '2392709985', source: 'Workshop' },
      { key: 'WS2169435993__ModOptions', name: 'Mod Options', modId: 'modoptions', workshopId: '2169435993', source: 'Workshop' },
      { key: 'LocalSurvivorTools', name: '幸存者工具扩展', modId: 'SurvivorTools', workshopId: null, source: 'Local' }
    ],
    analyzeIntegrity: async () => ({ schemaVersion: 1, generatedAt: new Date().toISOString(), source: 'Frozen', sourceLabel: '长期生存主档', plainSummary: '检查完成：18432 个文件均与登记状态一致。', reportPath: 'D:\\PZ_Freeze_Manager\\reports\\integrity\\latest-frozen.json', verdict: 'pass', storageMode: 'FullCopy', methodology: ['逐文件计算 SHA-256'], limitations: ['不判断 MOD 兼容性'], summary: { checkedFiles: 18432, missingFiles: 0, changedFiles: 0, addedFiles: 0, unreadableFiles: 0, brokenReferences: 0, findings: 1 }, findings: [{ id: 'integrity-pass', severity: 'pass', confidence: 'confirmed', category: 'baseline', title: '内容与登记基线一致', summary: '游戏和 MOD 文件均通过 SHA-256 比对。', impact: '版本仍保持冻结时内容。', action: '无需处理。', rule: 'FULL-BASELINE-COMPLETE', evidence: ['游戏：检查 17420，缺失 0，变化 0', 'MOD：检查 1012，缺失 0，变化 0'] }], rawOutput: '游戏：检查 17420，缺失 0，变化 0\nMOD：检查 1012，缺失 0，变化 0' }),
    analyzeCompatibility: async () => ({ schemaVersion: 1, generatedAt: new Date().toISOString(), source: 'Frozen', sourceLabel: '长期生存主档', scopeLabel: '最近修改的存档：save', plainSummary: '没有发现明确阻断，但有 2 项需要核对。', reportPath: 'D:\\PZ_Freeze_Manager\\reports\\compatibility\\latest-frozen.json', modCatalog: { path: 'D:\\PZ_Freeze_Manager\\reports\\mod-catalog\\latest-frozen.json', digest: 'PREVIEW', completeness: 'complete', files: 12345, jars: 4, classes: 18, nativeBinaries: 1, javaArchivesAnalyzed: 4, javaClasses: 240, javaArchiveErrors: 0, duplicateJavaClasses: 0, javaRuntime: { releasePath: 'E:\\ProjectZomboid\\jre64\\release', version: '25.0.5', major: 25, classMajor: 69, implementor: 'Azul Systems, Inc.' } }, identity: { version: '42.22.2', revision: '3d39148846', buildId: '26486631', jarSha256: 'PREVIEW', status: 'verified', source: 'binary', cachedVersion: '42.22.2', cachedRevision: '3d39148846', evidence: ['Core.class：42.22.2'] }, verdict: 'warning', methodology: ['解析 B42 MOD 目录和 mod.info'], limitations: ['静态分析不能执行 MOD 代码'], summary: { installedMods: 198, activeMods: 189, workshopProjects: 156, blockers: 0, warnings: 2, unknowns: 1, passes: 3, overlapPaths: 538, identicalOverlapPaths: 42, baseGameOverrides: 694 }, analysisContext: { kind: 'save', name: 'save', path: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt', modIds: ['CommonSense'], workshopIds: [], missingModIds: [], missingWorkshopIds: [] }, activeContext: { kind: 'save', name: 'save', path: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt', modIds: ['CommonSense'], workshopIds: [], missingModIds: [], missingWorkshopIds: [] }, serverContexts: [], issues: [{ id: 'identity-verified', severity: 'pass', confidence: 'confirmed', appliesToScope: true, category: 'identity', title: '游戏身份已从二进制确认', summary: '42.22.2 · Build 26486631', impact: '分析使用了实际游戏版本。', action: '无需处理。', rule: 'GAME-IDENTITY', evidence: ['Core.class'], modIds: [] }, { id: 'overlaps-lua', severity: 'unknown', confidence: 'inferred', appliesToScope: true, category: 'files', title: 'Lua 路径存在不同内容', summary: '需要运行时语义分析。', impact: '无法仅凭路径判断。', action: '结合日志核对。', rule: 'FILE-OVERLAP-LUA', evidence: ['media/lua/client/example.lua'], modIds: ['CommonSense'] }], overlaps: [], mods: [] }),
    loadModCenter: async () => previewModCenter,
    previewModLoadout: async (contextPath, requestedModIds) => ({ previewedAt: new Date().toISOString(), status: 'different', canApply: true, target: { ...previewModCenter.activeContext!, path: contextPath }, requestedModIds, orderedModIds: requestedModIds.includes('modoptions') ? requestedModIds : ['modoptions', ...requestedModIds], workshopIds: ['2169435993', '2392709985'], autoAddedDependencies: requestedModIds.includes('modoptions') ? [] : ['modoptions'], addedModIds: requestedModIds.filter((id) => !previewModCenter.activeContext!.modIds.includes(id)), removedModIds: previewModCenter.activeContext!.modIds.filter((id) => !requestedModIds.includes(id)), orderChanged: true, workshopOrderChanged: false, blockers: [], warnings: requestedModIds.includes('modoptions') ? [] : ['已自动补入 1 个必需依赖。'], sourceFileSha256: '9'.repeat(64), previewToken: '8'.repeat(64) }),
    applyModLoadout: async () => ({ ok: true, message: '已更新 MOD 清单，原文件已备份。', operationId: '22222222-2222-4222-8222-222222222222', backupPath: 'D:\\backup\\mods.txt' }),
    listModProfiles: async () => ({ profiles: [previewProfile], invalid: [] }),
    createModProfile: async (name) => ({ ...previewProfile, name }),
    compareModProfile: async () => ({ profileId: previewProfile.id, comparedAt: new Date().toISOString(), status: 'exact', canApply: true, target: { kind: 'save', name: 'save', path: previewProfile.binding.sourcePath!, modIds: ['CommonSense'], workshopIds: [], missingModIds: [], missingWorkshopIds: [] }, previewToken: 'D'.repeat(64), summary: '当前上下文已经与配置档案一致。', gameIdentityMatches: true, sourceFileSha256: 'E'.repeat(64), differences: { missingInstalledModIds: [], missingWorkshopIds: [], enableModIds: [], disableModIds: [], orderChanged: false, workshopOrderChanged: false }, blockers: [], warnings: [] }),
    applyModProfile: async () => ({ ok: true, message: '当前上下文已经一致。', operationId: null, backupPath: null }),
    undoModProfile: async () => ({ ok: false, message: '没有可撤销的配置档案操作。', operationId: null, backupPath: null }),
    exportModProfile: async () => ({ canceled: false, ok: true, message: '已导出。', filePath: 'E:\\profile.pzprofile', profile: previewProfile }),
    importModProfile: async () => ({ canceled: false, ok: true, message: '已导入。', filePath: 'E:\\profile.pzprofile', profile: previewProfile }),
    listVersions: async (): Promise<FreezeVersionSummary[]> => [
      { id: 'B42.12.3_build20489167', name: 'B42.21.0_build25485521_20261104_195505_长期生存主档', freezeRoot: previewSnapshot.config!.FreezeRoot, version: '42.12.3', buildId: '20489167', created: new Date().toISOString(), workshopProjectCount: 154, effectiveModCount: 287, origin: 'Managed', storageMode: 'FullCopy', isActive: true, isHealthy: true },
      { id: 'B41.78.16_buildLegacy', name: '共享包安装复核失败示例', freezeRoot: 'D:\\PZ_Freeze_Manager\\frozen\\B41.78.16', version: '41.78.16', buildId: 'legacy', created: new Date(Date.now() - 86400000 * 30).toISOString(), workshopProjectCount: 128, effectiveModCount: 164, origin: 'External', shareInstallStatus: 'Quarantined', isActive: false, isHealthy: false },
      { id: 'B42.10.0_challenge', name: '极寒冬季长期生存挑战与大型模组兼容性测试专用版本名称', freezeRoot: 'D:\\PZ_Freeze_Manager\\frozen\\B42.10.0', version: '42.10.0', buildId: '20311801', created: new Date(Date.now() - 86400000 * 12).toISOString(), workshopProjectCount: 141, effectiveModCount: 202, origin: 'Managed', isActive: false, isHealthy: true }
    ],
    importVersion: async () => ({ canceled: false, imported: 1, skipped: 0, message: '已登记 1 个外部版本。' }),
    createSharePackage: async () => ({ canceled: false, ok: true, filePath: 'E:\\PZ-share.pzshare', packageId: 'preview-package', digest: 'A'.repeat(64), message: '共享清单已生成。' }),
    inspectSharePackage: async () => ({ canceled: false, valid: true, canInstall: true, filePath: 'E:\\PZ-share.pzshare', packageId: 'preview-package', title: '长期生存主档', createdAt: new Date().toISOString(), source: 'Frozen', gameVersion: '42.22.0', buildId: '10240', modCount: 18, workshopCount: 15, digest: 'A'.repeat(64), trust: 'unsigned', rights: 'reference-only', findings: [{ severity: 'pass', title: '内容摘要一致', detail: 'SHA-256 已验证' }, { severity: 'warning', title: '制作者身份未签名', detail: 'v1 仅验证文件内容。' }], message: '共享包有效，本机内容满足精确重建条件。' }),
    installSharePackage: async () => ({ ok: true, message: '共享清单已安装为新的受管版本。', output: '预览模式', installedRoot: 'E:\\PZVault\\frozen\\preview-share' }),
    activateVersion: async () => previewSnapshot,
    activateSteam: async () => ({ ...previewSnapshot, activeSource: 'Steam' }),
    previewMigration: async (request) => {
      const hasLabel = Boolean(request.label?.trim())
      const steamFastLink = request.sourceType === 'Steam' && request.mode === 'FastLink'
      return {
        canRun: hasLabel && !steamFastLink, confirmationToken: hasLabel && !steamFastLink ? 'preview-only' : undefined,
        sourceLabel: request.sourceType === 'Steam' ? 'Steam 原版 42.22.2' : '冻结版本 42.12.3',
        sourcePath: request.sourceType === 'Steam' ? 'E:\\apps\\games\\steamapps\\common\\ProjectZomboid' : previewSnapshot.config!.FreezeRoot,
        targetPath: 'D:\\PZ_Freeze_Manager\\frozen\\B42.22.2_build26486631',
        mode: request.mode,
        warnings: [
          ...(!hasLabel ? ['请为新版本填写一个便于识别的名称；版本号只作为技术信息显示。'] : []),
          ...(steamFastLink ? ['Steam 原版会自动更新，不能作为薄版本的稳定基础；请先创建完整冻结版。'] : [])
        ],
        steps: ['验证来源与目标', '迁移游戏、MOD 与缓存', '登记新版本'],
        analysis: request.mode !== 'FastLink' ? {
          strategy: 'FullCopy',
          sourceGameFiles: 18432,
          sourceGameBytes: 23800000000,
          sourceCacheFiles: 1287,
          sourceCacheBytes: 2140000000,
          referencedModRoots: 0,
          referencedModFiles: 0,
          referencedModBytes: 0,
          copiedMutableFiles: 1287,
          copiedMutableBytes: 2140000000,
          estimatedWriteBytes: 25940000000,
          estimatedSavedBytes: 0,
          omittedFiles: 46,
          omittedBytes: 320000000,
          activeModIds: ['CommonSense', 'modoptions'],
          missingModIds: [],
          contextPath: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt',
          fallbackToAllMods: false
        } : {
          strategy: 'ThinReference',
          sourceGameFiles: 18432,
          sourceGameBytes: 23800000000,
          sourceCacheFiles: 1287,
          sourceCacheBytes: 2140000000,
          referencedModRoots: 154,
          referencedModFiles: 9842,
          referencedModBytes: 7600000000,
          copiedMutableFiles: 1287,
          copiedMutableBytes: 2140000000,
          estimatedWriteBytes: 2140000000,
          estimatedSavedBytes: 31400000000,
          omittedFiles: 46,
          omittedBytes: 320000000,
          activeModIds: ['CommonSense', 'modoptions'],
          missingModIds: [],
          contextPath: 'C:\\Users\\Player\\Zomboid\\Saves\\Sandbox\\save\\mods.txt',
          fallbackToAllMods: false
        },
        space: { requiredBytes: request.mode !== 'FastLink' ? 25940000000 : 2140000000, reserveBytes: 5368709120, availableBytes: 82400000000, sufficient: true }
      }
    },
    executeMigration: async (request) => {
      const hasLabel = Boolean(request.label?.trim())
      const blocked = !hasLabel || (request.sourceType === 'Steam' && request.mode === 'FastLink')
      return { ok: !blocked, action: request.mode === 'Deduplicate' ? 'MigrateDedup' : request.mode !== 'FastLink' ? 'MigrateSafe' : 'MigrateFast', message: blocked ? '迁移条件未满足。' : '版本迁移完成。', output: blocked ? '请检查版本名称、来源和迁移模式。' : '[PASS] Browser preview migration completed.', finishedAt: new Date().toISOString() }
    },
    chooseManagerRoot: async () => previewSnapshot,
    openLogs: async () => true,
    minimizeWindow: async () => undefined,
    toggleMaximizeWindow: async () => undefined,
    closeWindow: async () => undefined
  }

  window.vault = api
}
