import { diagnosticSummary } from './diagnostic-summary'
import { assertSegment, checkedDirectory } from './incremental-files'
import { recoveryIndex, volumeCapacity, worldProtection } from './library-health'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { app, BrowserWindow, clipboard, dialog, ipcMain, net, safeStorage, shell } from 'electron'
import { createRuntimeSettings } from './runtime-settings'
import { createGraphicsSettings } from './graphics-settings'
import { launcherRendering } from './launcher-rendering'
import { version } from '../../package.json'
import { createLauncherUpdate } from './launcher-update'
import { createGameOverlay } from './game-overlay'
import { createBackupSpace } from './backup-space'
import { exitBackups } from './exit-backup'
import { createInterruptedMaintenance } from './interrupted-maintenance'
import { previewSaveZipImport, applySaveZipImport } from './save-center'
import { createTaskCenter } from './task-center'
import { createExperimentalAgents } from './experimental-agents'
import { createZombieBuddy } from './zombiebuddy-service'
import { resolveWorkshopSource } from './mod-download-workshop'
import { workshopClientContext } from './mod-download-steam-client'
import { stageOfficialZombieBuddy } from './zombiebuddy-official'
import { createServerManager } from './server-management'
import { createShareV2 } from './share-v2-service'
import { createGameRepair } from './game-repair-service'
import { createThinMaintenance } from './thin-maintenance'
import { createDedupManager } from './dedup-service'
import { createModDownloads } from './mod-download-service'
import { workshopImpact } from './workshop-impact'
import { createPackageManager } from './mod-package-service'
import { createWorldLibrary } from './world-library'
import { createWorldSnapshots } from './world-snapshots'
import { createPersonalBackup } from './personal-backup'
import { createModRepair } from './mod-repair'
import { resolveTarget, fullTarget, checkGameStopped, assertNoThinReferences, refreshModCount, exclusiveTask, backupSelectedSave, exportSelectedZip, isVaultTaskActive, preservation } from './preservation-service'

import { createLaunchGuard } from './launch-guard-service'
import { isSessionRunning, listGameSessions, onSessionChange } from './game-session'
import { createFieldReview } from './field-review'
import { analyzeCompatibility } from './compatibility-service'
import { analyzeIntegrity } from './integrity-service'
import { executeMigration, previewMigration } from './migration-service'
import { invalidateMigrationPreviews } from './migration-confirmation'
import { loadModCenter } from './mod-center-service'
import { applyModLoadout, applyModProfile, compareModProfile, createModProfile, exportModProfile, importModProfile, listModProfiles, previewModLoadout, undoModProfile } from './mod-profile-service'
import { createSharePackage, inspectSharePackage, installSharePackage } from './share-package-service'
import { detectSteamInstallation, validateSteamGame, workshopLocations } from './steam-service'
import { onFrozenLaunch, activateSteam, activateVersion, chooseManagerRoot, getSnapshot, importVersion, listCurrentMods, listVersions, listVersionsReadOnly, openLogs } from './vault-service'

declare const __NEXUS_APPLICATION__: string | null

const rendering = launcherRendering(app.getPath('userData'), () => app.disableHardwareAcceleration(), app.isReady())
let mainWindow: BrowserWindow | null = null
const iconPath = join(__dirname, '../../assets/app-icon.png')

const createWindow = (onClose: () => void): void => {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 980,
    minHeight: 640,
    show: false,
    frame: false,
    icon: iconPath,
    backgroundColor: '#090d0c',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.on('close', event => {
    if (!isVaultTaskActive()) {
      if (isSessionRunning() && mainWindow && dialog.showMessageBoxSync(mainWindow, {
        type: 'warning', title: '会话仍在监控中', message: '关闭启动器会停止本次会话监控，游戏会继续运行。本次退出将无法自动备份。',
        buttons: ['保持监控', '退出启动器'], defaultId: 0, cancelId: 0
      }) !== 1) event.preventDefault()
      return
    }
    event.preventDefault()
    if (mainWindow) void dialog.showMessageBox(mainWindow, { type: 'info', message: '任务仍在执行，请在操作完成后关闭启动器。' })
  })
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => { mainWindow = null; onClose() })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.pzvault.launcher')
  const base = app.getPath('userData')
  const servers = createServerManager({ target: fullTarget, check: checkGameStopped })
  const filters = [{ name: 'PZ Vault 配置共享包 v2', extensions: ['pzshare'] }]
  const requireProtection = () => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥保护不可用，无法使用本机签名身份。')
  }
  const shareV2 = createShareV2({
    base, servers, target: fullTarget, check: checkGameStopped,
    protect: value => { requireProtection(); return safeStorage.encryptString(value) },
    unprotect: data => { requireProtection(); return safeStorage.decryptString(data) },
    pickOpen: async () => {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], filters })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    pickSave: async () => {
      const result = await dialog.showSaveDialog({ defaultPath: 'PZ-config-v2.pzshare', filters })
      if (result.canceled || !result.filePath) return null
      if (!/\.pzshare$/i.test(result.filePath)) throw new Error('请保存为 .pzshare 文件。')
      return result.filePath
    }
  })
  const managerRoot = async () => {
    const { managerRoot } = await getSnapshot()
    if (!managerRoot) throw new Error('请先选择版本管理目录。')
    return managerRoot
  }
  const dedup = createDedupManager({ managerRoot, check: checkGameStopped })
  const thin = createThinMaintenance({ managerRoot, versions: listVersions, check: checkGameStopped, base })
  ipcMain.handle('thin:scan', () => exclusiveTask(() => thin.scan()))
  ipcMain.handle('thin:preview', (_, action, target, replacement) => exclusiveTask(() =>
    tasks.run('storage', '核对薄版依赖', () => thin.preview(action, target, replacement))))
  ipcMain.handle('thin:apply', (_, token, confirmed) => exclusiveTask(() =>
    tasks.run('storage', '维护薄版依赖', () => thin.apply(token, confirmed === true))))
  const gameRepair = createGameRepair({ snapshot: getSnapshot, versions: listVersions, steam: detectSteamInstallation, check: checkGameStopped })
  ipcMain.handle('game-repair:preview', (_, target, sourceId) => exclusiveTask(() =>
    tasks.run('storage', '核对同版游戏文件', () => gameRepair.preview(target, sourceId))))
  ipcMain.handle('game-repair:apply', (_, target, token, confirmed) => exclusiveTask(() =>
    tasks.run('storage', '补齐游戏文件', () => gameRepair.apply(target, token, confirmed === true))))
  async function managedRoot(target: string) {
    const registered = (await listVersions()).find(v => v.freezeRoot === target && v.origin === 'Managed')
    if (!registered || registered.storageMode === 'ThinReference') throw new Error('请选择本库的完整或去重冻结版。')
    return registered.freezeRoot
  }
  ipcMain.handle('dedup:inspect', (_, target) => exclusiveTask(() => tasks.run('storage', '核对游戏资源', async () => dedup.inspect(await managedRoot(target)))))
  ipcMain.handle('dedup:apply', (_, target, token) => exclusiveTask(() => tasks.run('storage', '转换版本存储方式', async () => dedup.apply(await managedRoot(target), token))))
  ipcMain.handle('dedup:recover', (_, target, token) => exclusiveTask(() => tasks.run('storage', '恢复去重事务', async () => dedup.recover(await managedRoot(target), token))))
  ipcMain.handle('dedup:audit', () => exclusiveTask(() => tasks.run('storage', '审计去重仓库', () => dedup.audit())))
  ipcMain.handle('dedup:collect', (_, token) => exclusiveTask(() => tasks.run('storage', '回收未引用对象', () => dedup.collect(token))))
  ipcMain.handle('servers:list', (_, target) => exclusiveTask(() => servers.list(target)))
  ipcMain.handle('servers:read', (_, target, name) => exclusiveTask(() => servers.read(target, name)))
  ipcMain.handle('servers:preview', (_, target, draft) => exclusiveTask(() => servers.preview(target, draft)))
  ipcMain.handle('servers:preflight', (_, target, draft) => exclusiveTask(() => servers.preflight(target, draft)))
  ipcMain.handle('servers:apply', (_, target, token) => exclusiveTask(() => servers.apply(target, token)))
  ipcMain.handle('servers:undo', (_, target, id) => exclusiveTask(() => servers.undo(target, id)))
  ipcMain.handle('shareV2:prepare', (_, target, selection) => exclusiveTask(() => shareV2.prepare(target, selection)))
  ipcMain.handle('shareV2:create', (_, target, token) => exclusiveTask(() => tasks.run('share', '导出签名共享包', () => shareV2.create(target, token))))
  ipcMain.handle('shareV2:inspect', (_, target, selection, previous) => exclusiveTask(() => shareV2.inspect(target, selection, previous)))
  ipcMain.handle('shareV2:trust', (_, target, token, fingerprint) => exclusiveTask(() => shareV2.trust(target, token, fingerprint)))
  ipcMain.handle('shareV2:forget', (_, fingerprint) => exclusiveTask(() => shareV2.forget(fingerprint)))
  ipcMain.handle('shareV2:apply', (_, target, token, action) => exclusiveTask(() => tasks.run('share', '应用签名共享包', () => shareV2.apply(target, token, action))))
  ipcMain.handle('shareV2:undo', (_, target, id) => exclusiveTask(() => shareV2.undo(target, id)))
  const worlds = createWorldLibrary({ base, versions: listVersionsReadOnly, idle: checkGameStopped, activate: activateVersion })
  ipcMain.handle('worlds:list', () => worlds.list())
  ipcMain.handle('worlds:check', (_, ref) => worlds.check(ref))
  ipcMain.handle('worlds:bind', (_, ref, enabled) => exclusiveTask(() => worlds.bind(ref, enabled)))
  ipcMain.handle('worlds:prepare', (_, ref, action) => exclusiveTask(() => worlds.prepare(ref, action)))
  const runtime = createRuntimeSettings({ base, snapshot: getSnapshot })
  const graphics = createGraphicsSettings({ base, snapshot: getSnapshot })
  ipcMain.handle('graphics:inspect', (_, target) => exclusiveTask(() => graphics.inspect(target)))
  ipcMain.handle('rendering:inspect', () => rendering.inspect())
  ipcMain.handle('rendering:set', (_, software) => exclusiveTask(() => rendering.set(software)))
  ipcMain.handle('graphics:apply', (_, target, revision, action) => exclusiveTask(() => graphics.apply(target, revision, action)))
  ipcMain.handle('runtime:inspect', (_, target) => exclusiveTask(() => runtime.inspect(target)))
  ipcMain.handle('runtime:apply', (_, target, revision, change) => exclusiveTask(() => runtime.apply(target, revision, change)))
  const { api: downloads, packageFor, lookupWorkshopId, lookupWorkshopModIds } = createModDownloads({
    workshopRequest: (url, options) => net.fetch(url, { ...options, credentials: 'omit', redirect: 'error' }),
    nexusApplication: __NEXUS_APPLICATION__,
    root: base, steam: async () => ({ ...await workshopLocations(), ...await workshopClientContext() }),
    readNxm: () => clipboard.readText(), openExternal: url => shell.openExternal(url),
    pickZip: async () => {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'MOD ZIP', extensions: ['zip'] }] })
      return result.canceled ? null : result.filePaths[0] ?? null
    }
  })
  const tasks = createTaskCenter(base, downloads)
  const snapshots = createWorldSnapshots({ base, managerRoot, versions: listVersionsReadOnly, check: checkGameStopped })
  const maintenance = createInterruptedMaintenance({ base, managerRoot, versions: listVersionsReadOnly, check: checkGameStopped })
  ipcMain.handle('interrupted:scan', () => exclusiveTask(() =>
    tasks.run('storage', '排查未完成的版本操作', () => maintenance.scan())))
  ipcMain.handle('interrupted:apply', (_, token, confirmed) => exclusiveTask(() =>
    tasks.run('storage', '恢复中断操作', () => maintenance.apply(token, confirmed === true))))
  const storage = createBackupSpace({ base, managerRoot, check: checkGameStopped, snapshots, trash: folder => shell.trashItem(folder) })
  ipcMain.handle('care:space', () => exclusiveTask(() => tasks.scanSpace(control => storage.scan(control))))
  ipcMain.handle('care:recycle', (_, token, id, confirmed) => exclusiveTask(() =>
    tasks.run('storage', '核对并移入回收站', () => storage.recycle(token, id, confirmed === true))))
  const auto = exitBackups({
    base, check: checkGameStopped, resolve: async root => (await resolveTarget(root)).saves,
    run: work => exclusiveTask(async () => (await tasks.run('preservation', '退出自动备份', async () => ({ message: await work() }))).message)
  })
  onFrozenLaunch(auto.prepare)
  onSessionChange(() => {
    try { mainWindow?.webContents.send('care:sessionChanged') } catch { /* window closed */ }
  })
  const diagnostic = async (id: string) => {
    const row = (await listGameSessions(join(base, 'game-sessions'))).find(item => item.id === id)
    if (!row) throw Error('会话已过期，请刷新记录。')
    return diagnosticSummary(version, row, await tasks.list())
  }
  ipcMain.handle('care:diagnostic', (_, id) => diagnostic(id))
  ipcMain.handle('care:saveDiagnostic', async (_, id, preview) => {
    const summary = await diagnostic(id)
    if (summary !== preview) throw Error('会话或任务状态已变化，请重新预览后再保存。')
    const chosen = await dialog.showSaveDialog({ title: '另存诊断摘要，不会上传或覆盖原文件',
      defaultPath: 'PZ-Vault-diagnostic.txt', filters: [{ name: '诊断摘要', extensions: ['txt'] }] })
    if (chosen.canceled || !chosen.filePath) return false
    const file = chosen.filePath
    if (!/\.txt$/i.test(file)) throw Error('请使用新的 .txt 文件名。')
    assertSegment(basename(file))
    await checkedDirectory(dirname(file))
    try { await fs.writeFile(file, summary, { flag: 'wx', flush: true }) }
    catch { throw Error('未能保存，请选择可写位置和未占用的文件名。') }
    return true
  })
  ipcMain.handle('care:overview', () => exclusiveTask(() =>
    recoveryIndex(managerRoot, () => snapshots.interruptions(), () => tasks.list())))
  ipcMain.handle('care:capacity', async () => volumeCapacity(await managerRoot()))
  ipcMain.handle('care:protection', async (_, target, id) => {
    if (typeof target !== 'string' || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('存档标识无效。')
    return worldProtection(await listVersionsReadOnly(), base, target, id, (await auto.policy()).enabled)
  })
  ipcMain.handle('care:policy', () => auto.policy())
  ipcMain.handle('care:configure', (_, value) => exclusiveTask(() => auto.configure(value)))
  ipcMain.handle('care:previewZip', (_, target) => exclusiveTask(async () => {
    await checkGameStopped()
    const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: '单世界 ZIP', extensions: ['zip'] }] })
    if (result.canceled || !result.filePaths[0]) return null
    const { saves } = await resolveTarget(target)
    return tasks.run('preservation', '检查世界 ZIP', control => previewSaveZipImport(saves, result.filePaths[0], control.progress))
  }))
  ipcMain.handle('care:importZip', (_, target, token, confirmed) => exclusiveTask(async () => {
    if (confirmed !== true) throw new Error('请确认导入新副本。')
    await checkGameStopped()
    const { saves } = await resolveTarget(target)
    return tasks.run('preservation', '导入世界副本', control => applySaveZipImport(saves, token, checkGameStopped, control.progress))
  }))
  const personalBackup = createPersonalBackup({
    base, managerRoot, snapshots, versions: listVersionsReadOnly, check: checkGameStopped,
    pick: async action => {
      const filters = action === 'verify'
        ? [{ name: '个人备份包或中断的导出', extensions: ['pzbackup', 'partial'] }]
        : [{ name: 'PZ Vault 个人备份包', extensions: ['pzbackup'] }]
      if (action === 'export') {
        const chosen = await dialog.showSaveDialog({ filters, defaultPath: 'PZ-' + new Date().toISOString().slice(0, 10) + '.pzbackup' })
        return chosen.canceled ? null : chosen.filePath ?? null
      }
      const chosen = await dialog.showOpenDialog({ properties: ['openFile'], filters })
      return chosen.canceled ? null : chosen.filePaths[0] ?? null
    }
  })
  ipcMain.handle('personal:verify', () => exclusiveTask(() =>
    tasks.run('preservation', '完整检查个人备份包', control => personalBackup.verify(control.progress))))
  ipcMain.handle('personal:preview', (_, request) => exclusiveTask(() =>
    tasks.run('preservation', '核对个人备份包', () => personalBackup.preview(request))))
  ipcMain.handle('personal:apply', (_, token, confirmed) => exclusiveTask(() =>
    tasks.run('preservation', personalBackup.action(token) === 'export' ? '导出个人备份包' : '导入个人备份包',
      control => personalBackup.apply(token, confirmed === true, control.progress))))
  ipcMain.handle('snapshots:list', (_, ref) => snapshots.list(ref))
  ipcMain.handle('snapshots:interruptions', () => exclusiveTask(() => snapshots.interruptions()))
  ipcMain.handle('snapshots:verify', (_, id, pending) => exclusiveTask(() =>
    tasks.run('preservation', '完整检查环境快照', control => snapshots.verify(id, pending === true, control.progress))))
  ipcMain.handle('snapshots:repair-index', (_, token, confirmed) => exclusiveTask(() =>
    tasks.run('preservation', '复核并补登记环境快照', control => snapshots.repairIndex(token, confirmed === true, control.progress))))
  ipcMain.handle('snapshots:preview', (_, action) => exclusiveTask(() =>
    tasks.run('preservation', '预览世界环境', () => snapshots.preview(action))))
  ipcMain.handle('snapshots:apply', (_, token) => exclusiveTask(() =>
    tasks.run('preservation', '复制并核验世界环境', control => snapshots.apply(token, control.progress))))
  const modRepair = createModRepair({
    base, versions: listVersionsReadOnly, target: fullTarget, check: checkGameStopped,
    checkThin: assertNoThinReferences, after: refreshModCount, steam: workshopLocations,
    downloads: downloads.list, packageFor, snapshots: snapshots.sources
  })
  ipcMain.handle('mod-repair:scan', (_, target, options) => exclusiveTask(() =>
    tasks.run('analysis', '扫描缺失和损坏的 MOD', () => modRepair.scan(target, options))))
  ipcMain.handle('mod-repair:preview', (_, target, request) => exclusiveTask(() =>
    tasks.run('analysis', '预览 MOD 修复', () => modRepair.preview(target, request))))
  ipcMain.handle('mod-repair:apply', (_, target, token, confirmed) => exclusiveTask(() =>
    tasks.run('preservation', '修复 MOD', () => modRepair.apply(target, token, confirmed === true))))
  ipcMain.handle('mod-repair:undo', (_, target, id) => exclusiveTask(() =>
    tasks.run('preservation', '撤回 MOD 修复', () => modRepair.undo(target, id))))
  ipcMain.handle('mod-repair:recover', (_, target, id) => exclusiveTask(() =>
    tasks.run('preservation', '恢复中断的 MOD 修复', () => modRepair.recover(target, id))))
  const overlay = createGameOverlay()
  ipcMain.handle('overlay:configure', (_, enabled, secondary) => overlay.configure(enabled, secondary))
  ipcMain.handle('overlay:preview', () => overlay.preview())
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE || !app.isPackaged
  const updates = createLauncherUpdate({
    current: version, base, portable,
    assertReady: async () => {
      await checkGameStopped()
      if ((await downloads.list()).some(t => ['queued', 'downloading', 'verifying'].includes(t.status))) {
        throw new Error('请先完成或暂停 MOD 下载。')
      }
    },
    confirm: async release => {
      const { response } = await dialog.showMessageBox({
        type: 'question', buttons: ['取消', portable ? '显示文件' : '启动安装程序'], defaultId: 0, cancelId: 0,
        message: portable ? '在文件夹中显示已校验的便携版？' : '启动安装程序并退出当前启动器？',
        detail: release.name + '\nSHA-256  ' + release.sha256 + '\n校验值来自本项目发布页。请核对文件及来源，系统可能提示未知发布者。'
      })
      return response === 1
    },
    launch: async file => {
      if (portable) { shell.showItemInFolder(file); return }
      const error = await shell.openPath(file)
      if (error) throw new Error('系统未能打开安装程序。')
      setImmediate(() => app.quit())
    }
  })
  ipcMain.handle('updates:check', () => updates.check())
  ipcMain.handle('updates:download', (_, version) => tasks.run('update', '下载并校验启动器', control =>
    updates.download(version, control.progress)))
  ipcMain.handle('updates:install', (_, version) => exclusiveTask(() => updates.install(version)))
  ipcMain.handle('tasks:list', () => tasks.list())
  ipcMain.handle('tasks:command', (_, id, command) => tasks.command(id, command))
  const agents = createExperimentalAgents({
    base, target: fullTarget, check: checkGameStopped,
    pickJar: async () => {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Java Agent', extensions: ['jar'] }] })
      return result.canceled ? null : result.filePaths[0] ?? null
    }
  })
  const zombie = createZombieBuddy({
    base, target: fullTarget, check: checkGameStopped, checkThin: assertNoThinReferences, after: refreshModCount,
    workshop: () => resolveWorkshopSource('3619862853', detectSteamInstallation),
    official: stageOfficialZombieBuddy
  })
  ipcMain.handle('zb:inspect', (_, target) => exclusiveTask(() => zombie.inspect(target)))
  ipcMain.handle('zb:preview', (_, target, action, choice) => exclusiveTask(() => zombie.preview(target, action, choice)))
  ipcMain.handle('zb:apply', (_, target, token, confirmed) => exclusiveTask(() =>
    tasks.run('storage', '管理 ZombieBuddy', () => zombie.apply(target, token, confirmed === true))))
  ipcMain.handle('agents:list', (_, target) => exclusiveTask(() => agents.list(target)))
  ipcMain.handle('agents:preview', (_, target, source) => exclusiveTask(() => agents.preview(target, source)))
  ipcMain.handle('agents:install', (_, target, token, trusted) => exclusiveTask(() => agents.install(target, token, trusted === true)))
  ipcMain.handle('agents:change', (_, target, id, action, trusted) => exclusiveTask(() => agents.change(target, id, action, trusted === true)))
  const packages = createPackageManager({
    steam: detectSteamInstallation, downloads: downloads.list,
    base, packageFor, target: fullTarget, check: checkGameStopped, checkThin: assertNoThinReferences, after: refreshModCount
  })
  ipcMain.handle('downloads:updateSafety', (_, id) => exclusiveTask(async () => {
    const workshopId = lookupWorkshopId(id)
    if (!workshopId) throw new Error('请选择当前工坊列表中的项目。')
    const known = lookupWorkshopModIds(id)
    const [versions, local] = await Promise.all([
      listVersionsReadOnly(), downloads.workshopRefresh(id).catch(() => null)
    ])
    const impact = await workshopImpact(versions, workshopId, [...known, ...(local?.modIds ?? [])], local?.workshopState ?? null)
    return {
      workshopId, localState: local?.workshopState, manifest: local?.workshopManifest, latest: local?.workshopLatest,
      modIds: impact.modIds, incomplete: impact.incomplete,
      versions: impact.versions.map(hit => {
        const version = versions.find(v => v.freezeRoot === hit.target)
        return { ...hit, name: version?.name || hit.target, version: version?.version || '' }
      })
    } satisfies import('../shared/update-safety').UpdateSafety
  }))
  ipcMain.handle('downloads:workshop', (_, all) => downloads.workshop(all === true))
  ipcMain.handle('downloads:workshopUpdates', (_, ids) => downloads.workshopUpdates(ids))
  ipcMain.handle('downloads:workshopRefresh', (_, id) => downloads.workshopRefresh(id))
  ipcMain.handle('downloads:workshopBrowse', (_, options, requestId) => downloads.workshopBrowse(options, requestId))
  ipcMain.handle('downloads:cancelWorkshopBrowse', (_, requestId) => downloads.cancelWorkshopBrowse(requestId))
  ipcMain.handle('downloads:workshopCover', (_, id) => downloads.workshopCover(id))
  ipcMain.handle('downloads:workshopRequired', (_, id) => downloads.workshopRequired(id))
  ipcMain.handle('downloads:nexusStatus', () => downloads.nexusStatus())
  ipcMain.handle('downloads:nexusSsoStatus', () => downloads.nexusSsoStatus())
  ipcMain.handle('downloads:connectNexusSso', () => downloads.connectNexusSso())
  ipcMain.handle('downloads:cancelNexusSso', () => downloads.cancelNexusSso())
  ipcMain.handle('downloads:openNexusKeys', () => downloads.openNexusKeys())
  ipcMain.handle('downloads:connectNexus', (_, key) => downloads.connectNexus(key))
  ipcMain.handle('downloads:recheckNexus', () => downloads.recheckNexus())
  ipcMain.handle('downloads:cancelNexusCheck', () => downloads.cancelNexusCheck())
  ipcMain.handle('downloads:disconnectNexus', () => downloads.disconnectNexus())
  ipcMain.handle('downloads:nexusLink', (_, expectedEntryId) => downloads.nexusLink(expectedEntryId))
  ipcMain.handle('downloads:nexusPackage', (_, id, gameVersion) => exclusiveTask(() => downloads.nexusPackage(id, gameVersion)))
  ipcMain.handle('downloads:search', (_, source, query) => downloads.search(source, query))
  ipcMain.handle('downloads:open', async (_, id) => {
    const workshopId = lookupWorkshopId(id)
    if (workshopId) {
      const known = lookupWorkshopModIds(id)
      const [versions, local] = await Promise.all([
        listVersionsReadOnly().catch(() => []),
        downloads.workshopRefresh(id).catch(() => null)
      ])
      const impact = await workshopImpact(versions, workshopId, [...known, ...(local?.modIds ?? [])], local?.workshopState ?? null)
      if (!mainWindow || mainWindow.isDestroyed()) return false
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: impact.warn ? 'warning' : 'info', title: '工坊订阅影响检查',
        message: '同一 Steam 账号的订阅由多个版本共享，退订可能影响其他存档。',
        detail: impact.detail + '\n\n仅打开官方详情页。订阅或退订仍需在 Steam 中确认。',
        buttons: ['返回', '打开 Steam 详情页'], defaultId: 0, cancelId: 0
      })
      if (response !== 1) return false
    }
    return downloads.open(id)
  })
  ipcMain.handle('downloads:start', (_, id) => downloads.start(id))
  ipcMain.handle('downloads:list', () => downloads.list())
  ipcMain.handle('downloads:importZip', () => exclusiveTask(downloads.importZip))
  ipcMain.handle('downloads:control', (_, id, command) => downloads.control(id, command))
  ipcMain.handle('packages:inspect', (_, target, id) => exclusiveTask(() => packages.inspect(target, id)))
  ipcMain.handle('packages:selection', (_, token, ids) => packages.selection(token, ids))
  ipcMain.handle('packages:dependencies', (_, target, token) => exclusiveTask(() => packages.dependencies(target, token)))
  ipcMain.handle('packages:install', (_, target, token, ids, trusted) => exclusiveTask(() => tasks.run('mod', '安装 MOD 包', () => packages.install(target, token, ids, trusted === true))))
  ipcMain.handle('packages:installed', (_, target) => packages.installed(target))
  ipcMain.handle('packages:change', (_, target, id, action) => exclusiveTask(() => tasks.run('mod', '变更已安装 MOD', () => packages.change(target, id, action))))
  ipcMain.handle('preservation:exportSaveZip', (_, target, saveId) => exportSelectedZip(target, saveId, {
    base,
    confirm: async (detail, compatible) => {
      const { response } = await dialog.showMessageBox({
        type: 'warning', title: '核对世界 ZIP', message: '请选择存档导出方式', detail,
        buttons: compatible ? ['取消', '完整留存', '导出回导副本'] : ['取消', '完整留存'], defaultId: 0, cancelId: 0
      })
      return response === 1 ? 'full' : response === 2 && compatible ? 'portable' : null
    },
    pick: async defaultPath => {
      const chosen = await dialog.showSaveDialog({
        title: '导出单个世界，现有文件不会被覆盖', defaultPath, filters: [{ name: '世界存档 ZIP', extensions: ['zip'] }]
      })
      return chosen.canceled ? null : chosen.filePath ?? null
    },
    run: work => tasks.run('preservation', '导出世界 ZIP', control => work(control.progress))
  }))
  const protection: Record<string, string> = {
    backupSave: '备份选中存档', restoreSave: '恢复存档', previewIncrement: '扫描增量来源', applyIncrement: '增量迁入 MOD', rollbackIncrement: '撤销增量迁移'
  }
  for (const [name, action] of Object.entries(preservation)) {
    ipcMain.handle('preservation:' + name, (_event, ...args) => {
      if (name === 'backupSave') return tasks.run('preservation', protection[name], control =>
        backupSelectedSave(args[0], args[1], control.progress))
      const invoke = () => Reflect.apply(action, undefined, args)
      return protection[name] ? tasks.run('preservation', protection[name], invoke) : invoke()
    })
  }
  ipcMain.handle('vault:get-snapshot', getSnapshot)
  ipcMain.handle('vault:detect-steam', detectSteamInstallation)
  const launchGuard = createLaunchGuard(undefined, stage => {
    // A progress notification carries no paths and must never affect a guarded operation.
    try { mainWindow?.webContents.send('guard:stage', stage) } catch { /* window closed */ }
  }, value => {
    mainWindow?.webContents.send('guard:scan', value)
  })
  ipcMain.handle('guard:cancel-scan', (_, id: string) => launchGuard.cancelScan!(id))
  ipcMain.handle('guard:inspect', (_, context?: string, resume?) => exclusiveTask(() => launchGuard.inspect(context, resume)))
  ipcMain.handle('guard:repair', (_, token: string) => exclusiveTask(() => launchGuard.repair(token)))
  ipcMain.handle('guard:launch', (_, token: string, accepted: boolean) => exclusiveTask(async () => {
    const result = await launchGuard.launch(token, accepted === true)
    if (rendering.minimizeAfterLaunch(result.ok, isSessionRunning()) && mainWindow?.isVisible() && !mainWindow.isMinimized()) {
      mainWindow.minimize()
    }
    return result
  }))
  ipcMain.handle('vault:list-sessions', () => listGameSessions(join(app.getPath('userData'), 'game-sessions')))
  const fieldReview = createFieldReview({ base, versions: listVersionsReadOnly, check: checkGameStopped })
  ipcMain.handle('vault:field-review', (_, id, command) => exclusiveTask(() => fieldReview(id, command)))
  ipcMain.handle('vault:validate-steam', () => exclusiveTask(async () => { await checkGameStopped(); return validateSteamGame() }))
  ipcMain.handle('vault:open-path', async (_event, targetPath: string) => {
    if (typeof targetPath !== 'string' || !/^[A-Za-z]:[\\/]/.test(targetPath)) return false
    if (!(await fs.stat(targetPath).catch(() => null))?.isDirectory()) return false
    return (await shell.openPath(targetPath)) === ''
  })
  ipcMain.handle('vault:list-current-mods', listCurrentMods)
  ipcMain.handle('vault:analyze-integrity', () => exclusiveTask(async () => {
    if ((await getSnapshot()).activeSource === 'Steam') await checkGameStopped()
    return tasks.run('analysis', '完整性校验', () => analyzeIntegrity())
  }))
  ipcMain.handle('vault:analyze-compatibility', (_, context?: string) => tasks.run('analysis', '兼容性分析', () => analyzeCompatibility(context)))
  ipcMain.handle('vault:load-mod-center', (_, context?: string) => loadModCenter(context))
  ipcMain.handle('vault:preview-mod-loadout', (_event, contextPath: string, requestedModIds: string[]) => previewModLoadout(contextPath, requestedModIds))
  ipcMain.handle('vault:apply-mod-loadout', (_event, contextPath: string, requestedModIds: string[], previewToken: string) => exclusiveTask(() => applyModLoadout(contextPath, requestedModIds, previewToken)))
  ipcMain.handle('vault:list-mod-profiles', listModProfiles)
  ipcMain.handle('vault:create-mod-profile', (_event, name: string, contextPath?: string) => createModProfile(name, contextPath))
  ipcMain.handle('vault:compare-mod-profile', (_event, profileId: string, contextPath?: string) => compareModProfile(profileId, contextPath))
  ipcMain.handle('vault:apply-mod-profile', (_event, profileId: string, previewToken: string, contextPath?: string) => exclusiveTask(() => applyModProfile(profileId, previewToken, contextPath)))
  ipcMain.handle('vault:undo-mod-profile', (_, id?: string, context?: string) => exclusiveTask(() => undoModProfile(id, undefined, context)))
  ipcMain.handle('vault:export-mod-profile', (_event, profileId: string) => exportModProfile(profileId))
  ipcMain.handle('vault:import-mod-profile', importModProfile)
  ipcMain.handle('vault:list-versions', listVersions)
  ipcMain.handle('vault:import-version', () => exclusiveTask(() => tasks.run('share', '登记外部版本', importVersion)))
  ipcMain.handle('vault:create-share-package', createSharePackage)
  ipcMain.handle('vault:inspect-share-package', inspectSharePackage)
  ipcMain.handle('vault:install-share-package', (_event, filePath: string) => exclusiveTask(() => tasks.run('share', '从共享包重建版本', () => installSharePackage(filePath))))
  ipcMain.handle('vault:activate-version', (_event, versionId: string) => exclusiveTask(() => activateVersion(versionId)))
  ipcMain.handle('vault:activate-steam', () => exclusiveTask(activateSteam))
  ipcMain.handle('vault:preview-migration', (_event, request) => previewMigration(request))
  ipcMain.handle('vault:execute-migration', (_event, request) => exclusiveTask(async () => {
    const { managerRoot } = await getSnapshot()
    if (!managerRoot) throw new Error('请先选择版本管理目录。')
    return tasks.migrate(request, managerRoot, control => executeMigration(request, control))
  }))
  ipcMain.handle('vault:choose-root', () => exclusiveTask(async () => {
    invalidateMigrationPreviews()
    try { return await chooseManagerRoot() }
    finally { invalidateMigrationPreviews() }
  }))
  ipcMain.handle('vault:open-logs', openLogs)
  ipcMain.handle('window:minimize', () => mainWindow?.minimize())
  ipcMain.handle('window:toggle-maximize', () =>
    mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow?.maximize()
  )
  ipcMain.handle('window:close', () => mainWindow?.close())
  if (hasSingleInstanceLock) createWindow(overlay.dispose)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(overlay.dispose)
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
