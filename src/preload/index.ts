import { contextBridge, ipcRenderer } from 'electron'

import type { VaultApi } from '../shared/types'

const api: VaultApi = {
  rendering: {
    inspect: () => ipcRenderer.invoke('rendering:inspect'),
    set: software => ipcRenderer.invoke('rendering:set', software)
  },
  personalBackup: {
    verify: () => ipcRenderer.invoke('personal:verify'),
    preview: request => ipcRenderer.invoke('personal:preview', request),
    apply: (token, confirmed) => ipcRenderer.invoke('personal:apply', token, confirmed)
  },
  updateSafety: id => ipcRenderer.invoke('downloads:updateSafety', id),
  worldSnapshots: {
    verify: (id, pending) => ipcRenderer.invoke('snapshots:verify', id, pending),
    interruptions: () => ipcRenderer.invoke('snapshots:interruptions'),
    repairIndex: (token, confirmed) => ipcRenderer.invoke('snapshots:repair-index', token, confirmed),
    list: ref => ipcRenderer.invoke('snapshots:list', ref),
    preview: request => ipcRenderer.invoke('snapshots:preview', request),
    apply: token => ipcRenderer.invoke('snapshots:apply', token)
  },
  modRepair: {
    scan: (target, options) => ipcRenderer.invoke('mod-repair:scan', target, options),
    preview: (target, request) => ipcRenderer.invoke('mod-repair:preview', target, request),
    apply: (target, token, confirmed) => ipcRenderer.invoke('mod-repair:apply', target, token, confirmed),
    undo: (target, id) => ipcRenderer.invoke('mod-repair:undo', target, id),
    recover: (target, id) => ipcRenderer.invoke('mod-repair:recover', target, id)
  },
  worlds: {
    list: () => ipcRenderer.invoke('worlds:list'),
    check: ref => ipcRenderer.invoke('worlds:check', ref),
    bind: (ref, enabled) => ipcRenderer.invoke('worlds:bind', ref, enabled),
    prepare: (ref, action) => ipcRenderer.invoke('worlds:prepare', ref, action)
  },
  graphics: {
    inspect: target => ipcRenderer.invoke('graphics:inspect', target),
    apply: (...args) => ipcRenderer.invoke('graphics:apply', ...args)
  },
  runtime: {
    inspect: target => ipcRenderer.invoke('runtime:inspect', target),
    apply: (...args) => ipcRenderer.invoke('runtime:apply', ...args)
  },
  overlay: {
    configure: (enabled, secondary) => ipcRenderer.invoke('overlay:configure', enabled, secondary),
    preview: () => ipcRenderer.invoke('overlay:preview')
  },
  updates: {
    check: () => ipcRenderer.invoke('updates:check'),
    download: version => ipcRenderer.invoke('updates:download', version),
    install: version => ipcRenderer.invoke('updates:install', version)
  },
  tasks: {
    list: () => ipcRenderer.invoke('tasks:list'),
    command: (id, command) => ipcRenderer.invoke('tasks:command', id, command)
  },
  zombieBuddy: {
    inspect: target => ipcRenderer.invoke('zb:inspect', target),
    preview: (target, action, choice) => ipcRenderer.invoke('zb:preview', target, action, choice),
    apply: (target, token, confirmed) => ipcRenderer.invoke('zb:apply', target, token, confirmed)
  },
  agents: {
    list: target => ipcRenderer.invoke('agents:list', target),
    preview: (target, source) => ipcRenderer.invoke('agents:preview', target, source),
    install: (target, token, trusted) => ipcRenderer.invoke('agents:install', target, token, trusted),
    change: (target, id, action, trusted) => ipcRenderer.invoke('agents:change', target, id, action, trusted)
  },
  servers: {
    list: (...args) => ipcRenderer.invoke('servers:list', ...args),
    read: (...args) => ipcRenderer.invoke('servers:read', ...args),
    preview: (...args) => ipcRenderer.invoke('servers:preview', ...args),
    preflight: (...args) => ipcRenderer.invoke('servers:preflight', ...args),
    apply: (...args) => ipcRenderer.invoke('servers:apply', ...args),
    undo: (...args) => ipcRenderer.invoke('servers:undo', ...args)
  },
  shareV2: {
    prepare: (...args) => ipcRenderer.invoke('shareV2:prepare', ...args),
    create: (...args) => ipcRenderer.invoke('shareV2:create', ...args),
    inspect: (...args) => ipcRenderer.invoke('shareV2:inspect', ...args),
    trust: (...args) => ipcRenderer.invoke('shareV2:trust', ...args),
    forget: (...args) => ipcRenderer.invoke('shareV2:forget', ...args),
    apply: (...args) => ipcRenderer.invoke('shareV2:apply', ...args),
    undo: (...args) => ipcRenderer.invoke('shareV2:undo', ...args)
  },
  thin: {
    scan: () => ipcRenderer.invoke('thin:scan'),
    preview: (...args) => ipcRenderer.invoke('thin:preview', ...args),
    apply: (...args) => ipcRenderer.invoke('thin:apply', ...args)
  },
  gameRepair: {
    preview: (...args) => ipcRenderer.invoke('game-repair:preview', ...args),
    apply: (...args) => ipcRenderer.invoke('game-repair:apply', ...args)
  },
  dedup: {
    inspect: (...args) => ipcRenderer.invoke('dedup:inspect', ...args),
    apply: (...args) => ipcRenderer.invoke('dedup:apply', ...args),
    recover: (...args) => ipcRenderer.invoke('dedup:recover', ...args),
    audit: (...args) => ipcRenderer.invoke('dedup:audit', ...args),
    collect: (...args) => ipcRenderer.invoke('dedup:collect', ...args)
  },
  care: {
    diagnostic: id => ipcRenderer.invoke('care:diagnostic', id),
    saveDiagnostic: (id, preview) => ipcRenderer.invoke('care:saveDiagnostic', id, preview),
    overview: () => ipcRenderer.invoke('care:overview'),
    capacity: () => ipcRenderer.invoke('care:capacity'),
    onSessionChange: notify => {
      const listener = () => notify()
      ipcRenderer.on('care:sessionChanged', listener)
      return () => { ipcRenderer.removeListener('care:sessionChanged', listener) }
    },
    protection: (target, id) => ipcRenderer.invoke('care:protection', target, id),
    previewZip: target => ipcRenderer.invoke('care:previewZip', target),
    importZip: (...args) => ipcRenderer.invoke('care:importZip', ...args),
    policy: () => ipcRenderer.invoke('care:policy'),
    configure: value => ipcRenderer.invoke('care:configure', value),
    space: () => ipcRenderer.invoke('care:space'),
    recycle: (...args) => ipcRenderer.invoke('care:recycle', ...args)
  },
  interrupted: {
    scan: () => ipcRenderer.invoke('interrupted:scan'),
    apply: (...args) => ipcRenderer.invoke('interrupted:apply', ...args)
  },
  preservation: {
    getSaves: (...args) => ipcRenderer.invoke('preservation:getSaves', ...args),
    backupSave: (...args) => ipcRenderer.invoke('preservation:backupSave', ...args),
    exportSaveZip: (target, saveId) => ipcRenderer.invoke('preservation:exportSaveZip', target, saveId),
    previewRestore: (...args) => ipcRenderer.invoke('preservation:previewRestore', ...args),
    restoreSave: (...args) => ipcRenderer.invoke('preservation:restoreSave', ...args),
    previewIncrement: (...args) => ipcRenderer.invoke('preservation:previewIncrement', ...args),
    applyIncrement: (...args) => ipcRenderer.invoke('preservation:applyIncrement', ...args),
    rollbackIncrement: (...args) => ipcRenderer.invoke('preservation:rollbackIncrement', ...args)
  },
  getSnapshot: () => ipcRenderer.invoke('vault:get-snapshot'),
  detectSteam: () => ipcRenderer.invoke('vault:detect-steam'),
  downloads: {
    workshopUpdates: ids => ipcRenderer.invoke('downloads:workshopUpdates', ids),
    workshop: all => ipcRenderer.invoke('downloads:workshop', all),
    workshopRefresh: id => ipcRenderer.invoke('downloads:workshopRefresh', id),
    workshopBrowse: (options, requestId) => ipcRenderer.invoke('downloads:workshopBrowse', options, requestId),
    cancelWorkshopBrowse: requestId => ipcRenderer.invoke('downloads:cancelWorkshopBrowse', requestId),
    workshopCover: id => ipcRenderer.invoke('downloads:workshopCover', id),
    workshopRequired: id => ipcRenderer.invoke('downloads:workshopRequired', id),
    nexusStatus: () => ipcRenderer.invoke('downloads:nexusStatus'),
    nexusSsoStatus: () => ipcRenderer.invoke('downloads:nexusSsoStatus'),
    connectNexusSso: () => ipcRenderer.invoke('downloads:connectNexusSso'),
    cancelNexusSso: () => ipcRenderer.invoke('downloads:cancelNexusSso'),
    openNexusKeys: () => ipcRenderer.invoke('downloads:openNexusKeys'),
    connectNexus: key => ipcRenderer.invoke('downloads:connectNexus', key),
    recheckNexus: () => ipcRenderer.invoke('downloads:recheckNexus'),
    cancelNexusCheck: () => ipcRenderer.invoke('downloads:cancelNexusCheck'),
    disconnectNexus: () => ipcRenderer.invoke('downloads:disconnectNexus'),
    nexusLink: expectedEntryId => ipcRenderer.invoke('downloads:nexusLink', expectedEntryId),
    nexusPackage: (id, gameVersion) => ipcRenderer.invoke('downloads:nexusPackage', id, gameVersion),
    search: (...args) => ipcRenderer.invoke('downloads:search', ...args),
    open: (...args) => ipcRenderer.invoke('downloads:open', ...args),
    start: (...args) => ipcRenderer.invoke('downloads:start', ...args),
    list: (...args) => ipcRenderer.invoke('downloads:list', ...args),
    control: (...args) => ipcRenderer.invoke('downloads:control', ...args),
    importZip: (...args) => ipcRenderer.invoke('downloads:importZip', ...args)
  },
  packages: {
    dependencies: (...args) => ipcRenderer.invoke('packages:dependencies', ...args),
    selection: (token, ids) => ipcRenderer.invoke('packages:selection', token, ids),
    inspect: (...args) => ipcRenderer.invoke('packages:inspect', ...args),
    install: (...args) => ipcRenderer.invoke('packages:install', ...args),
    installed: (...args) => ipcRenderer.invoke('packages:installed', ...args),
    change: (...args) => ipcRenderer.invoke('packages:change', ...args)
  },
  guard: {
    cancelScan: id => ipcRenderer.invoke('guard:cancel-scan', id),
    onScan: notify => {
      const listener = (_event: Electron.IpcRendererEvent, value: import('../shared/launch-guard').ScanStatus | null) => notify(value)
      ipcRenderer.on('guard:scan', listener)
      return () => { ipcRenderer.removeListener('guard:scan', listener) }
    },
    onStage: notify => {
      const listener = (_event: Electron.IpcRendererEvent, stage: import('../shared/launch-guard').GuardStage) => notify(stage)
      ipcRenderer.on('guard:stage', listener)
      return () => { ipcRenderer.removeListener('guard:stage', listener) }
    },
    inspect: (contextPath, resume) => ipcRenderer.invoke('guard:inspect', contextPath, resume),
    repair: token => ipcRenderer.invoke('guard:repair', token),
    launch: (token, accepted) => ipcRenderer.invoke('guard:launch', token, accepted)
  },
  sessions: () => ipcRenderer.invoke('vault:list-sessions'),
  fieldReview: (id, command) => ipcRenderer.invoke('vault:field-review', id, command),
  validateSteam: () => ipcRenderer.invoke('vault:validate-steam'),
  openPath: (targetPath: string) => ipcRenderer.invoke('vault:open-path', targetPath),
  listCurrentMods: () => ipcRenderer.invoke('vault:list-current-mods'),
  analyzeIntegrity: () => ipcRenderer.invoke('vault:analyze-integrity'),
  analyzeCompatibility: context => ipcRenderer.invoke('vault:analyze-compatibility', context),
  loadModCenter: context => ipcRenderer.invoke('vault:load-mod-center', context),
  previewModLoadout: (contextPath: string, requestedModIds: string[]) => ipcRenderer.invoke('vault:preview-mod-loadout', contextPath, requestedModIds),
  applyModLoadout: (contextPath: string, requestedModIds: string[], previewToken: string) => ipcRenderer.invoke('vault:apply-mod-loadout', contextPath, requestedModIds, previewToken),
  listModProfiles: () => ipcRenderer.invoke('vault:list-mod-profiles'),
  createModProfile: (name: string, contextPath?: string) => ipcRenderer.invoke('vault:create-mod-profile', name, contextPath),
  compareModProfile: (profileId: string, contextPath?: string) => ipcRenderer.invoke('vault:compare-mod-profile', profileId, contextPath),
  applyModProfile: (profileId: string, previewToken: string, contextPath?: string) => ipcRenderer.invoke('vault:apply-mod-profile', profileId, previewToken, contextPath),
  undoModProfile: (id, context) => ipcRenderer.invoke('vault:undo-mod-profile', id, context),
  exportModProfile: (profileId: string) => ipcRenderer.invoke('vault:export-mod-profile', profileId),
  importModProfile: () => ipcRenderer.invoke('vault:import-mod-profile'),
  listVersions: () => ipcRenderer.invoke('vault:list-versions'),
  importVersion: () => ipcRenderer.invoke('vault:import-version'),
  createSharePackage: () => ipcRenderer.invoke('vault:create-share-package'),
  inspectSharePackage: () => ipcRenderer.invoke('vault:inspect-share-package'),
  installSharePackage: (filePath: string) => ipcRenderer.invoke('vault:install-share-package', filePath),
  activateVersion: (versionId: string) => ipcRenderer.invoke('vault:activate-version', versionId),
  activateSteam: () => ipcRenderer.invoke('vault:activate-steam'),
  previewMigration: (request) => ipcRenderer.invoke('vault:preview-migration', request),
  executeMigration: (request) => ipcRenderer.invoke('vault:execute-migration', request),
  chooseManagerRoot: () => ipcRenderer.invoke('vault:choose-root'),
  openLogs: () => ipcRenderer.invoke('vault:open-logs'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close')
}

contextBridge.exposeInMainWorld('vault', api)
