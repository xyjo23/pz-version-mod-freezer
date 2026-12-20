import type { ServerDraft } from './server-management'

export type ServerFieldType = 'boolean' | 'integer' | 'number' | 'text' | 'list'
export type ServerField = {
  key: string
  label: string
  type: ServerFieldType
  shared: boolean
  min?: number
  max?: number
}

export const newServerDraft = (name: string): ServerDraft => ({
  name, revision: null,
  ini: {
    Public: 'false', Open: 'false', UPnP: 'false', DefaultPort: '16261', UDPPort: '16262',
    MaxPlayers: '8', PauseEmpty: 'true', PVP: 'false', DoLuaChecksum: 'true',
    Mods: '', WorkshopItems: '', Map: 'Muldraugh, KY'
  },
  sandbox: {}
})

const field = (key: string, label: string, type: ServerFieldType, shared: boolean, min?: number, max?: number): ServerField =>
  ({ key, label, type, shared, min, max })
const group = (type: ServerFieldType, keys: string, shared: boolean) =>
  keys.trim().split(/\s+/).map(key => field(key, key, type, shared))

export const loadoutFields = [
  field('Mods', '运行时 Mod ID', 'list', true),
  field('WorkshopItems', '工坊项目号', 'list', true),
  field('Map', '地图目录', 'list', true)
]
export const hostFields = [
  field('PublicName', '显示名称', 'text', false),
  field('MaxPlayers', '人数上限', 'integer', true, 1, 100),
  field('DefaultPort', '主端口 · UDP', 'integer', false, 1, 65535),
  field('UDPPort', '直连端口 · UDP', 'integer', false, 1, 65535),
  field('RCONPort', '远程控制端口 · TCP', 'integer', false, 0, 65535),
  field('PingLimit', '延迟上限', 'integer', false, 0, 2147483647),
  field('PauseEmpty', '无人时暂停', 'boolean', true),
  field('PVP', '玩家互相伤害', 'boolean', true),
  field('Open', '允许新玩家加入', 'boolean', false),
  field('Public', '公开列出服务器', 'boolean', false),
  field('UPnP', '自动端口映射', 'boolean', false),
  field('DoLuaChecksum', '检查 Lua 文件', 'boolean', false),
  field('PublicDescription', '公开描述', 'text', false),
  field('ServerWelcomeMessage', '欢迎消息', 'text', false)
]

// Only known, typed fields travel to the UI. Credentials, identifiers, file
// paths, command filters, third-party tokens and unknown extension settings
// remain in the original file. Local-only fields are excluded from sharing.
export const iniFields: ServerField[] = [
  ...hostFields, ...loadoutFields,
  ...group('boolean', 'GlobalChat PlayerBumpPlayer NoFireSpread NoFire AnnounceDeath AnnounceAnimalDeath SleepAllowed SleepNeeded KnockedDownAllowed PlayerRespawnWithSelf PlayerRespawnWithOther SafetySystem ShowSafety PlayerSafehouse AdminSafehouse SafehouseAllowTrepass SafehouseAllowFire SafehouseAllowLoot SafehouseAllowRespawn SafehouseAllowNonResidential DisableSafehouseWhenPlayerConnected DisableSafehouseWhenOwnerConnected Faction DisableVehicleTowing DisableTrailerTowing DisableBurntTowing AllowDestructionBySledgehammer SledgehammerOnlyInSafehouse RemovePlayerCorpsesOnCorpseRemoval TrashDeleteAll PVPMeleeWhileHitReaction HidePlayersBehindYou ShowCoordinates ConstructionPreventsLootRespawn SafehousePreventsLootRespawn', true),
  ...group('boolean', 'SteamVAC AllowCoop AutoCreateUserInWhiteList DropOffWhiteListAfterDeath DisplayUserName ShowFirstAndLastName KickFastPlayers PVPLogToolChat PVPLogToolFile VoiceEnable Voice3D DisableRadioStaff DisableRadioAdmin DisableRadioGM DisableRadioOverseer DisableRadioModerator DisableRadioInvisible AllowNonAsciiUsername MouseOverToSeeDisplayName HideAdminsInPlayerList DisableScoreboard', false),
  ...group('integer', 'SafetyToggleTimer SafetyCooldownTimer HoursForLootRespawn MaxItemsForLootRespawn ItemNumbersLimitPerContainer SafehouseDaySurvivedToClaim SafeHouseRemovalTime FactionDaySurvivedToCreate FactionPlayersRequiredForTag WarAcceptTime WarStartDelay WarDuration WarSafehouseHitPoints MapRemotePlayerVisibility BloodSplatLifespanDays', true),
  ...group('integer', 'MaxAccountsPerUser VoiceMinDistance VoiceMaxDistance SaveWorldEveryMinutes MaxPacketsPerSecond MultiplayerStatisticsPeriod SendBufferSize', false),
  ...group('number', 'MinutesPerPage FastForwardMultiplier HoursForCorpseRemoval HoursForWorldItemRemoval PVPMeleeDamageModifier PVPFirearmDamageModifier CarEngineAttractionModifier', true),
  ...group('text', 'SpawnPoint SpawnItems WorldItemRemovalList SteamScoreboard', false)
]

export const sandboxFields: ServerField[] = [
  field('Zombies', '丧尸数量档位', 'integer', true, 1, 6),
  field('DayLength', '一天时长档位', 'integer', true, 1, 26),
  field('StartMonth', '起始月份', 'integer', true, 1, 12),
  field('StartDay', '起始日期', 'integer', true, 1, 31),
  field('WaterShut', '停水档位', 'integer', true, 1, 8),
  field('ElecShut', '停电档位', 'integer', true, 1, 8),
  field('StarterKit', '初始装备', 'boolean', true),
  field('Nutrition', '营养系统', 'boolean', true),
  field('MultiHitZombies', '多目标攻击', 'boolean', true),
  field('XpMultiplier', '经验倍率', 'number', true, 0),
  field('ZombieConfig.PopulationMultiplier', '丧尸人口倍率', 'number', true, 0),
  field('ZombieConfig.PopulationStartMultiplier', '初始人口倍率', 'number', true, 0),
  field('MultiplierConfig.Global', '全局经验倍率', 'number', true, 0),
  ...group('boolean', 'ZombieVoronoiNoise ZombieMigrate BoneFracture EnableVehicles VehicleEasyUse TrafficJam PlayerDamageFromCrash Map.AllowMiniMap Map.AllowWorldMap Map.MapAllKnown ZombieLore.ZombiesFenceLunge MultiplierConfig.GlobalToggle RemoveStoryLoot RemoveZombieLoot PlantGrowingSeasons', true),
  ...group('integer', 'Distribution DayNightCycle ClimateCycle FogCycle ZombieRespawn StartYear StartTime WaterShutModifier ElecShutModifier Temperature Rain ErosionSpeed ErosionDays Farming CompostTime StatsDecrease NatureAbundance Alarm LockedHouses FoodRotSpeed FridgeFactor TimeSinceApo PlantResilience PlantAbundance EndRegen Helicopter MetaEvent SleepingEvent GeneratorSpawning AnnotatedMapChance CharacterFreePoints ConstructionBonusPoints NightDarkness NightLength InjurySeverity BloodLevel CarSpawnRate LockedCar ZombieLore.Speed ZombieLore.Strength ZombieLore.Toughness ZombieLore.Transmission ZombieLore.Mortality ZombieLore.Reanimate ZombieLore.Cognition ZombieLore.Memory ZombieLore.Sight ZombieLore.Hearing ZombieConfig.PopulationPeakDay ZombieConfig.RallyGroupSize', true),
  ...group('number', 'FoodLootNew LiteratureLootNew MedicalLootNew RecipeResourceLootNew CannedFoodLootNew WeaponLootNew RangedWeaponLootNew AmmoLootNew OtherLootNew ToolLootNew GeneratorFuelConsumption CarGasConsumption HoursForCorpseRemoval MinutesPerPage MuscleStrainFactor DiscomfortFactor WoundInfectionFactor ZombieConfig.PopulationPeakMultiplier ZombieConfig.RespawnHours ZombieConfig.RespawnUnseenHours ZombieConfig.RespawnMultiplier ZombieConfig.RedistributeHours ZombieConfig.FollowSoundDistance', true)
]
