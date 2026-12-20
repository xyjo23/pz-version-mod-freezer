import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { createModDownloads } from './mod-download-service'
import { createPackageManager } from './mod-package-service'
import { fullTarget, checkGameStopped, assertNoThinReferences, refreshModCount, exclusiveTask, isVaultTaskActive, preservation } from './preservation-service'

import { launchGuard } from './launch-guard-service'
import { isSessionRunning, listGameSessions } from './game-session'
import { analyzeCompatibility } from './compatibility-service'
import { analyzeIntegrity } from './integrity-service'
import { executeMigration, previewMigration } from './migration-service'
import { loadModCenter } from './mod-center-service'
import { applyModLoadout, applyModProfile, compareModProfile, createModProfile, exportModProfile, importModProfile, listModProfiles, previewModLoadout, undoModProfile } from './mod-profile-service'
import { createSharePackage, inspectSharePackage, installSharePackage } from './share-package-service'
import { detectSteamInstallation, validateSteamGame } from './steam-service'
import { activateSteam, activateVersion, chooseManagerRoot, getSnapshot, importVersion, listCurrentMods, listVersions, openLogs } from './vault-service'

let mainWindow: BrowserWindow | null = null
const iconPath = join(__dirname, '../../assets/app-icon.png')

const createWindow = (): void => {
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
        type: 'warning', title: '会话仍在监控中', message: '关闭启动器会停止本次会话监控，游戏会继续运行。',
        buttons: ['保持监控', '退出启动器'], defaultId: 0, cancelId: 0
      }) !== 1) event.preventDefault()
      return
    }
    event.preventDefault()
    if (mainWindow) void dialog.showMessageBox(mainWindow, { type: 'info', message: '任务仍在执行，请在操作完成后关闭启动器。' })
  })
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => (mainWindow = null))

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
  const { api: downloads, packageFor } = createModDownloads({
    root: base, steam: detectSteamInstallation, readNxm: () => clipboard.readText(), openExternal: url => shell.openExternal(url),
    pickZip: async () => {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'MOD ZIP', extensions: ['zip'] }] })
      return result.canceled ? null : result.filePaths[0] ?? null
    }
  })
  const packages = createPackageManager({
    base, packageFor, target: fullTarget, check: checkGameStopped, checkThin: assertNoThinReferences, after: refreshModCount
  })
  ipcMain.handle('downloads:workshop', () => downloads.workshop())
  ipcMain.handle('downloads:nexusStatus', () => downloads.nexusStatus())
  ipcMain.handle('downloads:connectNexus', (_, key) => downloads.connectNexus(key))
  ipcMain.handle('downloads:disconnectNexus', () => downloads.disconnectNexus())
  ipcMain.handle('downloads:nexusLink', () => downloads.nexusLink())
  ipcMain.handle('downloads:search', (_, source, query) => downloads.search(source, query))
  ipcMain.handle('downloads:open', (_, id) => downloads.open(id))
  ipcMain.handle('downloads:start', (_, id) => downloads.start(id))
  ipcMain.handle('downloads:list', () => downloads.list())
  ipcMain.handle('downloads:importZip', () => exclusiveTask(downloads.importZip))
  ipcMain.handle('downloads:control', (_, id, command) => downloads.control(id, command))
  ipcMain.handle('packages:inspect', (_, target, id) => exclusiveTask(() => packages.inspect(target, id)))
  ipcMain.handle('packages:install', (_, target, token, ids, trusted) => exclusiveTask(() => packages.install(target, token, ids, trusted === true)))
  ipcMain.handle('packages:installed', (_, target) => packages.installed(target))
  ipcMain.handle('packages:change', (_, target, id, action) => exclusiveTask(() => packages.change(target, id, action)))
  for (const [name, action] of Object.entries(preservation)) {
    ipcMain.handle('preservation:' + name, (_event, ...args) => Reflect.apply(action, undefined, args))
  }
  ipcMain.handle('vault:get-snapshot', getSnapshot)
  ipcMain.handle('vault:detect-steam', detectSteamInstallation)
  ipcMain.handle('guard:inspect', (_, context?: string) => exclusiveTask(() => launchGuard.inspect(context)))
  ipcMain.handle('guard:repair', (_, token: string) => exclusiveTask(() => launchGuard.repair(token)))
  ipcMain.handle('guard:launch', (_, token: string, accepted: boolean) => exclusiveTask(() => launchGuard.launch(token, accepted === true)))
  ipcMain.handle('vault:list-sessions', () => listGameSessions(join(app.getPath('userData'), 'game-sessions')))
  ipcMain.handle('vault:validate-steam', () => exclusiveTask(async () => { await checkGameStopped(); return validateSteamGame() }))
  ipcMain.handle('vault:open-path', async (_event, targetPath: string) => {
    if (typeof targetPath !== 'string' || !/^[A-Za-z]:[\\/]/.test(targetPath)) return false
    if (!(await fs.stat(targetPath).catch(() => null))?.isDirectory()) return false
    return (await shell.openPath(targetPath)) === ''
  })
  ipcMain.handle('vault:list-current-mods', listCurrentMods)
  ipcMain.handle('vault:analyze-integrity', () => exclusiveTask(async () => {
    if ((await getSnapshot()).activeSource === 'Steam') await checkGameStopped()
    return analyzeIntegrity()
  }))
  ipcMain.handle('vault:analyze-compatibility', analyzeCompatibility)
  ipcMain.handle('vault:load-mod-center', loadModCenter)
  ipcMain.handle('vault:preview-mod-loadout', (_event, contextPath: string, requestedModIds: string[]) => previewModLoadout(contextPath, requestedModIds))
  ipcMain.handle('vault:apply-mod-loadout', (_event, contextPath: string, requestedModIds: string[], previewToken: string) => exclusiveTask(() => applyModLoadout(contextPath, requestedModIds, previewToken)))
  ipcMain.handle('vault:list-mod-profiles', listModProfiles)
  ipcMain.handle('vault:create-mod-profile', (_event, name: string, contextPath?: string) => createModProfile(name, contextPath))
  ipcMain.handle('vault:compare-mod-profile', (_event, profileId: string, contextPath?: string) => compareModProfile(profileId, contextPath))
  ipcMain.handle('vault:apply-mod-profile', (_event, profileId: string, previewToken: string, contextPath?: string) => exclusiveTask(() => applyModProfile(profileId, previewToken, contextPath)))
  ipcMain.handle('vault:undo-mod-profile', (_, id?: string) => exclusiveTask(() => undoModProfile(id)))
  ipcMain.handle('vault:export-mod-profile', (_event, profileId: string) => exportModProfile(profileId))
  ipcMain.handle('vault:import-mod-profile', importModProfile)
  ipcMain.handle('vault:list-versions', listVersions)
  ipcMain.handle('vault:import-version', () => exclusiveTask(importVersion))
  ipcMain.handle('vault:create-share-package', createSharePackage)
  ipcMain.handle('vault:inspect-share-package', inspectSharePackage)
  ipcMain.handle('vault:install-share-package', (_event, filePath: string) => exclusiveTask(() => installSharePackage(filePath)))
  ipcMain.handle('vault:activate-version', (_event, versionId: string) => exclusiveTask(() => activateVersion(versionId)))
  ipcMain.handle('vault:activate-steam', () => exclusiveTask(activateSteam))
  ipcMain.handle('vault:preview-migration', (_event, request) => previewMigration(request))
  ipcMain.handle('vault:execute-migration', (_event, request) => exclusiveTask(() => executeMigration(request)))
  ipcMain.handle('vault:choose-root', () => exclusiveTask(chooseManagerRoot))
  ipcMain.handle('vault:open-logs', openLogs)
  ipcMain.handle('window:minimize', () => mainWindow?.minimize())
  ipcMain.handle('window:toggle-maximize', () =>
    mainWindow?.isMaximized() ? mainWindow.unmaximize() : mainWindow?.maximize()
  )
  ipcMain.handle('window:close', () => mainWindow?.close())
  if (hasSingleInstanceLock) createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
