import { join } from 'node:path'

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { exclusiveTask, isVaultTaskActive, preservation } from './preservation-service'

import type { LauncherAction } from '../shared/types'
import { analyzeCompatibility } from './compatibility-service'
import { analyzeIntegrity } from './integrity-service'
import { executeMigration, previewMigration } from './migration-service'
import { loadModCenter } from './mod-center-service'
import { applyModLoadout, applyModProfile, compareModProfile, createModProfile, exportModProfile, importModProfile, listModProfiles, previewModLoadout, undoModProfile } from './mod-profile-service'
import { createSharePackage, inspectSharePackage, installSharePackage } from './share-package-service'
import { detectSteamInstallation, launchSteamGame, validateSteamGame } from './steam-service'
import { activateSteam, activateVersion, chooseManagerRoot, getSnapshot, importVersion, listCurrentMods, listVersions, openLogs, runAction } from './vault-service'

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
    if (!isVaultTaskActive()) return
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
  for (const [name, action] of Object.entries(preservation)) {
    ipcMain.handle('preservation:' + name, (_event, ...args) => Reflect.apply(action, undefined, args))
  }
  ipcMain.handle('vault:get-snapshot', getSnapshot)
  ipcMain.handle('vault:detect-steam', detectSteamInstallation)
  ipcMain.handle('vault:launch-steam', () => exclusiveTask(launchSteamGame))
  ipcMain.handle('vault:validate-steam', () => exclusiveTask(validateSteamGame))
  ipcMain.handle('vault:open-path', async (_event, targetPath: string) => (await shell.openPath(targetPath)) === '')
  ipcMain.handle('vault:list-current-mods', listCurrentMods)
  ipcMain.handle('vault:analyze-integrity', () => analyzeIntegrity())
  ipcMain.handle('vault:analyze-compatibility', analyzeCompatibility)
  ipcMain.handle('vault:load-mod-center', loadModCenter)
  ipcMain.handle('vault:preview-mod-loadout', (_event, contextPath: string, requestedModIds: string[]) => previewModLoadout(contextPath, requestedModIds))
  ipcMain.handle('vault:apply-mod-loadout', (_event, contextPath: string, requestedModIds: string[], previewToken: string) => exclusiveTask(() => applyModLoadout(contextPath, requestedModIds, previewToken)))
  ipcMain.handle('vault:list-mod-profiles', listModProfiles)
  ipcMain.handle('vault:create-mod-profile', (_event, name: string, contextPath?: string) => createModProfile(name, contextPath))
  ipcMain.handle('vault:compare-mod-profile', (_event, profileId: string, contextPath?: string) => compareModProfile(profileId, contextPath))
  ipcMain.handle('vault:apply-mod-profile', (_event, profileId: string, previewToken: string, contextPath?: string) => exclusiveTask(() => applyModProfile(profileId, previewToken, contextPath)))
  ipcMain.handle('vault:undo-mod-profile', () => exclusiveTask(undoModProfile))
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
  ipcMain.handle('vault:run-action', (_event, action: LauncherAction) => exclusiveTask(() => runAction(action)))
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
