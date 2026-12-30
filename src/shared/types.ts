export type LauncherAction = 'Launch' | 'Verify' | 'BackupSave' | 'MigrateSafe' | 'MigrateFast' | 'MigrateDedup'

export type SteamInstallation = {
  detected: boolean
  issue: string | null
  steamPath: string | null
  libraryPath: string | null
  manifestPath: string | null
  gamePath: string | null
  executablePath: string | null
  workshopPath: string | null
  cachePath: string | null
  version: string
  fullVersion: string
  revision: string | null
  gameJarSha256: string | null
  identityStatus: GameIdentityStatus
  cachedVersion: string | null
  cachedRevision: string | null
  buildId: string
  installedAt: string | null
  workshopProjectCount: number
}

export type GameIdentityStatus = 'verified' | 'stale-cache' | 'binary-only' | 'cache-only' | 'unknown'

export type GameIdentity = {
  version: string
  revision: string | null
  buildId: string
  jarSha256: string | null
  status: GameIdentityStatus
  source: 'binary' | 'cache' | 'metadata' | 'unknown'
  cachedVersion: string | null
  cachedRevision: string | null
  evidence: string[]
}

export type MigrationMode = 'SafeCopy' | 'FastLink' | 'Deduplicate'
export type MigrationSourceType = 'Steam' | 'Frozen'
export type FreezeStorageMode = 'FullCopy' | 'ThinReference' | 'Deduplicated'

export type ReferencedModRoot = {
  name: string
  sourcePath: string
  targetPath: string
  modIds: string[]
  workshopId: string | null
  files: number
  bytes: number
  linkMode?: 'junction' | 'hardlink'
  linkedFiles?: number
  copiedFiles?: number
}

export type MigrationStorageAnalysis = {
  strategy: FreezeStorageMode
  sourceGameFiles: number
  sourceGameBytes: number
  sourceCacheFiles: number
  sourceCacheBytes: number
  copiedMutableFiles: number
  copiedMutableBytes: number
  referencedModRoots: number
  referencedModFiles: number
  referencedModBytes: number
  omittedFiles: number
  omittedBytes: number
  estimatedWriteBytes: number
  estimatedSavedBytes: number
  activeModIds: string[]
  missingModIds: string[]
  contextPath: string | null
  fallbackToAllMods: boolean
}

export type MigrationRequest = {
  sourceType: MigrationSourceType
  sourceId?: string
  mode: MigrationMode
  label?: string
  protectSaves: boolean
}

export type MigrationPreview = {
  confirmationToken?: string
  canRun: boolean
  sourceLabel: string
  sourcePath: string | null
  targetPath: string | null
  mode: MigrationMode
  warnings: string[]
  steps: string[]
  analysis?: MigrationStorageAnalysis
  space?: {
    requiredBytes: number
    reserveBytes: number
    availableBytes: number
    sufficient: boolean
  }
}

export type FreezeConfig = {
  ManagerRoot: string
  FreezeRoot: string
  GamePath: string
  CachePath: string
  ReportPath: string
  BackupPath: string
  ManifestPath?: string
  LaunchArguments?: string[]
  Version?: string
  FullVersion?: string
  BuildID?: string
  Revision?: string
  GameJarSHA256?: string
  IdentityStatus?: GameIdentityStatus
  Created?: string
  DisplayName?: string
  WorkshopProjectCount?: number
  EffectiveModCount?: number
  UnresolvedModCount?: number
  LatestSaveActiveModCount?: number
  StorageMode?: FreezeStorageMode
  BaseFreezeRoot?: string
  BaseGamePath?: string
  BaseRevision?: string
  BaseGameJarSHA256?: string
  SourceFreezeRoot?: string
  MigrationMode?: MigrationMode
  MutableCachePolicyVersion?: number
  ReferencedMods?: ReferencedModRoot[]
  ShareInstallStatus?: 'Verified' | 'Quarantined'
  SharePackageID?: string
  SharePackageDigest?: string
}

export type FreezeVersionSummary = {
  id: string
  name: string
  freezeRoot: string
  gamePath?: string
  cachePath?: string
  backupPath?: string
  version: string
  fullVersion?: string
  buildId?: string
  created?: string
  workshopProjectCount?: number
  effectiveModCount?: number
  unresolvedModCount?: number
  storageMode?: FreezeStorageMode
  origin: 'Managed' | 'External'
  managerRoot?: string
  registeredAt?: string
  shareInstallStatus?: 'Verified' | 'Quarantined'
  isActive: boolean
  isHealthy: boolean
}

export type VersionImportResult = {
  canceled: boolean
  imported: number
  skipped: number
  message: string
}

export type SharePackageMod = {
  name: string
  modId: string
  workshopId: string | null
  source: 'Workshop' | 'Local'
  selectedVersion: string | null
  variants: string[]
  require: string[]
  incompatible: string[]
  loadAfter: string[]
  loadBefore: string[]
  contentFingerprint: string
  files: number
  bytes: number
  delivery: 'steam-workshop-reference' | 'local-reference'
  embedded: false
}

export type SharePackageManifestV1 = {
  packageId: string
  createdAt: string
  producer: { name: 'Project Zomboid Vault'; version: string }
  title: string
  source: 'Steam' | 'Frozen'
  game: {
    appId: '108600'
    version: string
    fullVersion: string
    buildId: string
    revision: string | null
    jarSha256: string | null
    identityStatus: GameIdentityStatus
  }
  loadout: {
    contextKind: 'save' | 'server'
    contextName: string
    modIds: string[]
    workshopIds: string[]
  }
  mods: SharePackageMod[]
  analysis: {
    integrityVerdict: CompatibilitySeverity
    compatibilityVerdict: CompatibilitySeverity
    integritySummary: string
    compatibilitySummary: string
    warnings: string[]
  }
  rights: {
    policy: 'reference-only-v1'
    embeddedFiles: 0
    statement: string
  }
  exclusions: string[]
}

export type SharePackageEnvelopeV1 = {
  format: 'pz-vault-share'
  schemaVersion: 1
  manifest: SharePackageManifestV1
  integrity: { algorithm: 'SHA-256'; digest: string }
  signature: { status: 'unsigned'; reason: string }
}

export type SharePackageFinding = {
  severity: 'blocker' | 'warning' | 'pass'
  title: string
  detail: string
}

export type SharePackageCreateResult = {
  canceled: boolean
  ok: boolean
  filePath: string | null
  packageId: string | null
  digest: string | null
  message: string
}

export type SharePackageInspection = {
  canceled: boolean
  valid: boolean
  canInstall: boolean
  filePath: string | null
  packageId: string | null
  title: string | null
  createdAt: string | null
  source: 'Steam' | 'Frozen' | null
  gameVersion: string | null
  buildId: string | null
  modCount: number
  workshopCount: number
  digest: string | null
  trust: 'unsigned' | 'invalid'
  rights: 'reference-only' | 'unknown'
  findings: SharePackageFinding[]
  message: string
}

export type SharePackageInstallResult = {
  ok: boolean
  message: string
  output: string
  installedRoot: string | null
}

export type LauncherSnapshot = {
  activeSource: 'Steam' | 'Frozen'
  isConfigured: boolean
  isHealthy: boolean
  managerRoot: string | null
  enginePath: string | null
  config: FreezeConfig | null
  lastBackup: { name: string; createdAt: string; size: number } | null
  issue: string | null
}

export type ActionResult = {
  ok: boolean
  action: LauncherAction
  message: string
  output: string
  finishedAt: string
}

export type ModSummary = {
  key: string
  name: string
  modId: string | null
  workshopId: string | null
  source: 'Workshop' | 'Local'
}

export type CompatibilitySeverity = 'blocker' | 'warning' | 'unknown' | 'pass'
export type AnalysisConfidence = 'confirmed' | 'inferred' | 'unverified'

export type IntegrityFinding = {
  id: string
  severity: CompatibilitySeverity
  confidence: AnalysisConfidence
  category: 'identity' | 'baseline' | 'game' | 'mods' | 'reference' | 'external'
  title: string
  summary: string
  impact: string
  action: string
  rule: string
  evidence: string[]
}

export type IntegrityReport = {
  schemaVersion: 1
  generatedAt: string
  source: 'Steam' | 'Frozen'
  sourceLabel: string
  plainSummary: string
  reportPath: string | null
  verdict: CompatibilitySeverity
  storageMode?: FreezeStorageMode
  methodology: string[]
  limitations: string[]
  summary: {
    checkedFiles: number
    missingFiles: number
    changedFiles: number
    addedFiles: number
    unreadableFiles: number
    brokenReferences: number
    findings: number
  }
  findings: IntegrityFinding[]
  rawOutput: string
}

export type CompatibilityIssue = {
  id: string
  severity: CompatibilitySeverity
  confidence: AnalysisConfidence
  appliesToScope: boolean
  category: 'identity' | 'version' | 'dependency' | 'load-order' | 'conflict' | 'files' | 'save' | 'server' | 'security'
  title: string
  summary: string
  impact: string
  action: string
  rule: string
  evidence: string[]
  modIds: string[]
}

export type CompatibilityModRecord = {
  key: string
  name: string
  modId: string | null
  workshopId: string | null
  source: 'Workshop' | 'Local'
  rootPath: string
  /** Excluded by this build's directory layout, retained for inventory. */
  sourceIssue?: string | null
  /** Discoverable but unsafe to infer automatically (e.g. unknown version or invalid range). */
  sourceUncertainty?: string | null
  hasCommon?: boolean
  selectedVersion: string | null
  variants: string[]
  versionMin: string | null
  versionMax: string | null
  require: string[]
  incompatible: string[]
  loadAfter: string[]
  loadBefore: string[]
  active: boolean
}

export type ModCatalogFileKind = 'lua' | 'pz-script' | 'java-archive' | 'jvm-bytecode' | 'native-binary' | 'xml' | 'json' | 'translation' | 'map' | 'asset' | 'media' | 'metadata' | 'other'

export type ModCatalogFile = {
  relativePath: string
  sourcePath: string
  layerPath: string
  bytes: number
  modifiedAt: string
  sha256: string
  kind: ModCatalogFileKind
}

export type JavaClassEvidence = {
  name: string
  entryPath: string
  sha256: string
  majorVersion: number
  release: number | null
  nativeMethods: number
}

export type JavaRuntimeEvidence = {
  releasePath: string
  version: string
  major: number
  classMajor: number
  implementor: string | null
}

export type JavaClassOwner = {
  catalogId: string
  archivePath: string
  sha256: string
  release: number | null
  multiRelease: boolean
}

export type JavaArchiveEvidence = {
  relativePath: string
  sourcePath: string
  archiveSha256: string
  completeness: 'complete' | 'partial'
  entries: number
  classes: number
  uncompressedBytes: number
  minimumClassMajor: number | null
  maximumClassMajor: number | null
  nativeMethods: number
  manifest: {
    mainClass: string | null
    classPath: string[]
    implementationVersion: string | null
    multiRelease: boolean
  }
  definedClasses: JavaClassEvidence[]
  externalClasses: string[]
  projectZomboidClasses: string[]
  mixinFrameworks: string[]
  mixinTargets: string[]
  errors: string[]
}

export type ModCatalogEntry = {
  catalogId: string
  key: string
  name: string
  modId: string | null
  workshopId: string | null
  source: 'Workshop' | 'Local'
  rootPath: string
  active: boolean
  version: {
    target: string
    selected: string | null
    variants: string[]
    layers: string[]
    minimum: string | null
    maximum: string | null
    resolutionIssue: string | null
    sourceUncertainty?: string | null
    hasCommon?: boolean
  }
  dependencies: {
    require: string[]
    incompatible: string[]
    loadAfter: string[]
    loadBefore: string[]
  }
  metadata: {
    path: string | null
    sha256: string | null
    readError: string | null
  }
  content: {
    files: ModCatalogFile[]
    totalFiles: number
    totalBytes: number
    contentDigest: string
    layerOverrides: Array<{ relativePath: string; replacedLayer: string; effectiveLayer: string }>
    skippedLinks: string[]
    unreadable: Array<{ path: string; error: string }>
    jars: string[]
    classes: string[]
    nativeBinaries: string[]
    javaArchives: JavaArchiveEvidence[]
  }
  evidence: string[]
}

export type ModCatalog = {
  schemaVersion: 1
  generatedAt: string
  source: 'Steam' | 'Frozen'
  sourceLabel: string
  catalogPath: string
  game: GameIdentity
  javaRuntime: JavaRuntimeEvidence | null
  digestAlgorithm: 'SHA-256'
  catalogDigest: string
  completeness: 'complete' | 'partial'
  summary: {
    discoveredMods: number
    resolvedMods: number
    unresolvedMods: number
    activeMods: number
    uniqueModIds: number
    workshopProjects: number
    duplicateModIds: number
    files: number
    bytes: number
    jars: number
    classes: number
    nativeBinaries: number
    javaArchivesAnalyzed: number
    javaClasses: number
    javaArchiveErrors: number
    projectZomboidClassReferences: number
    mixinArchives: number
    duplicateJavaClasses: number
    unreadable: number
    skippedLinks: number
  }
  indexes: {
    byModId: Record<string, string[]>
    byWorkshopId: Record<string, string[]>
    requiredBy: Record<string, string[]>
    javaClassOwners: Record<string, JavaClassOwner[]>
  }
  methodology: string[]
  limitations: string[]
  mods: ModCatalogEntry[]
}

export type ModCenterEntry = {
  catalogId: string
  name: string
  modId: string | null
  workshopId: string | null
  source: 'Workshop' | 'Local'
  rootPath: string
  active: boolean
  version: ModCatalogEntry['version']
  dependencies: ModCatalogEntry['dependencies'] & {
    missingRequired: string[]
    activeIncompatible: string[]
    requiredBy: Array<{ catalogId: string; name: string; modId: string | null }>
  }
  content: {
    totalFiles: number
    totalBytes: number
    contentDigest: string
    kindCounts: Record<ModCatalogFileKind, number>
    layerOverrides: number
    unreadable: number
    skippedLinks: number
    jars: number
    classes: number
    nativeBinaries: number
    javaArchives: Array<{
      relativePath: string
      completeness: 'complete' | 'partial'
      classes: number
      minimumClassMajor: number | null
      maximumClassMajor: number | null
      nativeMethods: number
      projectZomboidReferences: number
      mixinFrameworks: string[]
      mixinTargets: string[]
      multiRelease: boolean
      errors: string[]
    }>
    duplicateJavaClasses: number
  }
  flags: {
    duplicateModId: boolean
    unresolved: boolean
    hasBinaryCode: boolean
    incompleteEvidence: boolean
  }
  evidence: string[]
}

export type ModCenterSnapshot = {
  schemaVersion: 1
  generatedAt: string
  source: ModCatalog['source']
  sourceLabel: string
  catalogPath: string
  catalogDigest: string
  completeness: ModCatalog['completeness']
  game: GameIdentity
  javaRuntime: JavaRuntimeEvidence | null
  summary: ModCatalog['summary'] & {
    missingDependencies: number
    activeIncompatibilities: number
    modsWithBinaryCode: number
  }
  methodology: string[]
  limitations: string[]
  activeContext: CompatibilityContext | null
  analysisContext?: CompatibilityContext | null
  saveContexts?: CompatibilityContext[]
  serverContexts: CompatibilityContext[]
  mods: ModCenterEntry[]
}

export type ModLoadoutPlan = {
  previewedAt: string
  status: 'exact' | 'different' | 'blocked'
  canApply: boolean
  target: CompatibilityContext | null
  requestedModIds: string[]
  orderedModIds: string[]
  workshopIds: string[]
  autoAddedDependencies: string[]
  addedModIds: string[]
  removedModIds: string[]
  orderChanged: boolean
  workshopOrderChanged: boolean
  blockers: string[]
  warnings: string[]
  sourceFileSha256: string | null
  previewToken: string | null
}

export type ModLoadoutMutationResult = {
  ok: boolean
  message: string
  operationId: string | null
  backupPath: string | null
  plan?: ModLoadoutPlan
}

export type ModProfile = {
  format: 'pz-vault-mod-profile'
  schemaVersion: 1
  id: string
  name: string
  createdAt: string
  updatedAt: string
  game: {
    source: 'Steam' | 'Frozen'
    sourceLabel: string
    version: string
    buildId: string
    revision: string | null
    jarSha256: string | null
  }
  binding: {
    kind: 'save' | 'server'
    name: string
    sourcePath: string | null
  }
  loadout: {
    modIds: string[]
    workshopIds: string[]
  }
  catalog: {
    digest: string
    completeness: ModCatalog['completeness']
  }
  digestAlgorithm: 'SHA-256'
  profileDigest: string
}

export type ModProfileListResult = {
  profiles: ModProfile[]
  invalid: Array<{ file: string; error: string }>
}

export type ModProfileComparison = {
  profileId: string
  comparedAt: string
  status: 'exact' | 'different' | 'blocked'
  canApply: boolean
  target: CompatibilityContext | null
  previewToken: string | null
  summary: string
  gameIdentityMatches: boolean
  sourceFileSha256: string | null
  differences: {
    missingInstalledModIds: string[]
    missingWorkshopIds: string[]
    enableModIds: string[]
    disableModIds: string[]
    orderChanged: boolean
    workshopOrderChanged: boolean
  }
  blockers: string[]
  warnings: string[]
}

export type ModProfileMutationResult = {
  ok: boolean
  message: string
  operationId: string | null
  backupPath: string | null
  comparison?: ModProfileComparison
}

export type ModProfileTransferResult = {
  canceled: boolean
  ok: boolean
  message: string
  filePath: string | null
  profile?: ModProfile
}

export type CompatibilityContext = {
  kind: 'save' | 'server'
  name: string
  path: string
  modIds: string[]
  workshopIds: string[]
  workshopItemsDeclared?: boolean
  missingModIds: string[]
  missingWorkshopIds: string[]
}

export type FileOverlapClassification = 'lua' | 'scripts' | 'map' | 'tile-definition' | 'translation' | 'binary' | 'asset' | 'metadata' | 'other'

export type FileOverlap = {
  relativePath: string
  classification: FileOverlapClassification
  severity: CompatibilitySeverity
  modIds: string[]
  overridesBaseGame: boolean
  contentIdentical: boolean | null
  semanticStatus?: 'keys-disjoint' | 'keys-conflict' | 'unparsed' | 'lua-symbol-conflict' | 'lua-registration-repeat' | 'lua-static-disjoint' | 'lua-unparsed' | 'script-definition-conflict' | 'script-definitions-identical' | 'script-definitions-disjoint' | 'script-unparsed'
  semanticEvidence?: string[]
}

export type CompatibilityReport = {
  schemaVersion: 1
  generatedAt: string
  source: 'Steam' | 'Frozen'
  sourceLabel: string
  scopeLabel: string
  plainSummary: string
  reportPath: string | null
  modCatalog: {
    path: string
    digest: string
    completeness: ModCatalog['completeness']
    files: number
    jars: number
    classes: number
    nativeBinaries: number
    javaArchivesAnalyzed: number
    javaClasses: number
    javaArchiveErrors: number
    duplicateJavaClasses: number
    javaRuntime: JavaRuntimeEvidence | null
  }
  scriptDefinitions?: {
    path: string
    digest: string
    files: number
    parsedFiles: number
    partialFiles: number
    definitions: number
    crossPathConflicts: number
    composableVariations: number
    identicalSharedDefinitions: number
  }
  versionImpact?: {
    path: string
    digest: string
    completeness: 'complete' | 'partial'
    baselineVersion: string
    baselineBuildId: string
    currentVersion: string
    currentBuildId: string
    scriptDefinitionsChanged: number
    modScriptDefinitionsAffected: number
    overriddenBaseFilesChanged: number
    exactOldBaseCopies: number
    javaClassesChanged: number
    javaClassesRemoved: number
    javaClassesUnresolved: number
  }
  identity: GameIdentity
  verdict: CompatibilitySeverity
  methodology: string[]
  limitations: string[]
  summary: {
    installedMods: number
    activeMods: number
    workshopProjects: number
    blockers: number
    warnings: number
    unknowns: number
    passes: number
    overlapPaths: number
    identicalOverlapPaths: number
    baseGameOverrides: number
  }
  analysisContext: CompatibilityContext | null
  activeContext: CompatibilityContext | null
  saveContexts?: CompatibilityContext[]
  serverContexts: CompatibilityContext[]
  issues: CompatibilityIssue[]
  overlaps: FileOverlap[]
  mods: CompatibilityModRecord[]
}

export type VaultApi = {
  worlds: import('./world-library').WorldApi
  updateSafety(entryId: string): Promise<import('./update-safety').UpdateSafety>
  worldSnapshots: import('./world-snapshots').WorldSnapshotApi
  personalBackup: import('./personal-backup').PersonalBackupApi
  modRepair: import('./mod-repair').ModRepairApi
  runtime: import('./runtime-settings').RuntimeApi
  graphics: import('./graphics-settings').GraphicsApi
  rendering: {
    inspect(): Promise<{ active: boolean; next: boolean }>
    set(software: boolean): Promise<{ active: boolean; next: boolean }>
  }
  agents: import('./experimental-agents').AgentApi
  zombieBuddy: import('./zombiebuddy').ZombieApi
  overlay: { configure(enabled: boolean, secondary?: boolean): Promise<void>; preview(): Promise<void> }
  updates: import('./launcher-update').LauncherUpdateApi
  tasks: import('./task-center').TaskApi
  care: import('./care').CareApi
  interrupted: import('./interrupted-maintenance').InterruptedMaintenanceApi
  preservation: import('./preservation').PreservationApi
  getSnapshot: () => Promise<LauncherSnapshot>
  detectSteam: () => Promise<SteamInstallation>
  servers: import('./server-management').ServerApi
  shareV2: import('./share-v2').ShareV2Api
  thin: import('./thin-maintenance').ThinMaintenanceApi
  gameRepair: import('./game-repair').GameRepairApi
  dedup: import('./dedup').DedupApi
  downloads: import('./mod-download').DownloadApi
  packages: import('./mod-package').PackageApi
  guard: import('./launch-guard').LaunchGuardApi
  sessions: () => Promise<import('./game-session').GameSession[]>
  fieldReview?: import('./field-review').FieldReviewApi
  validateSteam: () => Promise<boolean>
  openPath: (targetPath: string) => Promise<boolean>
  listCurrentMods: () => Promise<ModSummary[]>
  analyzeIntegrity: () => Promise<IntegrityReport>
  analyzeCompatibility: (contextPath?: string) => Promise<CompatibilityReport>
  loadModCenter: (contextPath?: string) => Promise<ModCenterSnapshot>
  previewModLoadout: (contextPath: string, requestedModIds: string[]) => Promise<ModLoadoutPlan>
  applyModLoadout: (contextPath: string, requestedModIds: string[], previewToken: string) => Promise<ModLoadoutMutationResult>
  listModProfiles: () => Promise<ModProfileListResult>
  createModProfile: (name: string, contextPath?: string) => Promise<ModProfile>
  compareModProfile: (profileId: string, contextPath?: string) => Promise<ModProfileComparison>
  applyModProfile: (profileId: string, previewToken: string, contextPath?: string) => Promise<ModProfileMutationResult>
  undoModProfile: (expectedOperationId?: string, contextPath?: string) => Promise<ModProfileMutationResult>
  exportModProfile: (profileId: string) => Promise<ModProfileTransferResult>
  importModProfile: () => Promise<ModProfileTransferResult>
  listVersions: () => Promise<FreezeVersionSummary[]>
  importVersion: () => Promise<VersionImportResult>
  createSharePackage: () => Promise<SharePackageCreateResult>
  inspectSharePackage: () => Promise<SharePackageInspection>
  installSharePackage: (filePath: string) => Promise<SharePackageInstallResult>
  activateVersion: (versionId: string) => Promise<LauncherSnapshot>
  activateSteam: () => Promise<LauncherSnapshot>
  previewMigration: (request: MigrationRequest) => Promise<MigrationPreview>
  executeMigration: (request: MigrationRequest & { confirmationToken: string }) => Promise<ActionResult>
  chooseManagerRoot: () => Promise<LauncherSnapshot>
  openLogs: () => Promise<boolean>
  minimizeWindow: () => Promise<void>
  toggleMaximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
}
