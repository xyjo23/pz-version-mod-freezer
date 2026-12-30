import { VolumeReminder, type OpenRecovery } from './ProtectionStatus'
import { countModInventory } from '../../shared/mod-inventory'
import { settingsStore } from './preferences'
import {
  Activity,
  Download,
  Archive,
  ArrowRight,
  BookOpen,
  Boxes,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ClipboardCheck,
  Copy,
  Database,
  FileClock,
  FolderCog,
  FolderOpen,
  Gamepad2,
  HardDrive,
  History as HistoryIcon,
  FileCode2,
  GitBranch,
  LayoutDashboard,
  ListChecks,
  LoaderCircle,
  Maximize2,
  MemoryStick,
  Minus,
  PanelRightOpen,
  PackageOpen,
  Puzzle,
  Play,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  ShieldAlert,
  SlidersHorizontal,
  SquareTerminal,
  Wrench,
  Zap,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { LauncherTools, useUpdates } from './LauncherTools'
import { RuntimeComponents, RuntimeMemory } from './RuntimeWorkspace'
import { GraphicsSettings } from './GraphicsSettings'
import { LauncherRendering } from './LauncherRendering'
import { RuntimeGuide, RuntimeMaintenance, type GuideAction } from './RuntimeGuide'
import { TaskCenter, JobMeter, useTaskFeed } from './TaskCenter'
import { AppearanceSettings, useAppearance } from './Appearance'
import type { VaultJob } from '../../shared/task-center'
import { isOngoing } from '../../shared/task-center'
import { WelcomeGuide, type WelcomeRoute } from './WelcomeGuide'
import { version as launcherVersion } from '../../../package.json'
import type { ActionResult, AnalysisConfidence, CompatibilityContext, CompatibilityReport, CompatibilitySeverity, FileOverlapClassification, FreezeVersionSummary, IntegrityReport, LauncherAction, LauncherSnapshot, MigrationMode, MigrationPreview, MigrationSourceType, ModCenterEntry, ModCenterSnapshot, ModProfile, ModProfileComparison, ModProfileListResult, ModSummary, SharePackageInspection, SteamInstallation } from '../../shared/types'
import { IncrementWorkspace, SaveWorkspace } from './Preservation'
import { ServerWorkspace } from './ServerWorkspace'
import { ShareV2Workspace } from './ShareV2Workspace'
import { GameRepairWorkspace } from './GameRepairWorkspace'
import { ModRepairWorkspace } from './ModRepairWorkspace'
import { CareWorkspace, ExitBackupSettings } from './CareWorkspace'
import { ThinMaintenanceWorkspace } from './ThinMaintenanceWorkspace'
import { contextLabel } from './WorldOrder'
import { WorldLibrary } from './WorldLibrary'
import { chooseContext, type ChosenWorld, type WorldAction } from './world-home'
import type { WorldRef, WorldRow } from '../../shared/world-library'
import { ModWorkbench, hasModDraft } from './ModWorkbench'
import { DedupWorkspace } from './DedupWorkspace'
import './library-tools.css'
import './vault-access.css'
import { DownloadWorkspace } from './DownloadWorkspace'
import { GuardWorkspace, SessionWorkspace } from './LaunchWorkspace'
import { VaultMark } from './VaultMark'
import { layoutRadarItems } from './radar-layout'

const utilities = [
  ['version-control', '版本控制', Boxes, '完整复制、迁移、去重冻结、快速薄版'],
  ['integrity', '完整性与兼容性', ClipboardCheck, '校验文件、MOD 冲突分析和配置档案'],
  ['share', '共享包 v1', PackageOpen, '制作、核验和安装 pzshare'],
  ['saves', '存档中心', Archive, '备份、恢复旧档、整档替换与 ZIP 导入导出'],
  ['care', '中断恢复与空间', ShieldCheck, '上次没完成、回退、清理备份、腾空间'],
  ['increment', '增量迁移', GitBranch, '迁入 MOD、撤销和中断核查'],
  ['servers', '服务器管理', Server, '地图、端口和沙盒设置'],
  ['shareV2', '配置共享 v2', ShieldCheck, '签名、信任与同步服务器配置'],
  ['dedup', '去重仓库', Database, '转换、回收、审计、恢复中断'],
  ['thin', '薄版维护', Boxes, '独立、重绑基础版和归档'],
  ['repair', '游戏补缺', Wrench, '补齐缺失游戏文件、复核中断'],
  ['mod-repair', 'MOD 修复', Wrench, '修复缺失或损坏的模组、撤回与中断恢复'],
  ['memory', '内存与显存', MemoryStick, '堆内存、画面和硬件加速'],
  ['targeted', '定向维护', Activity, '按当前环境选择维护操作']
] as const
type Utility = typeof utilities[number][0]
type Notice = { kind: 'success' | 'error'; text: string } | null
type AppView = 'tasks' | 'downloads' | 'guard' | 'sessions' | 'console' | 'mods' | 'versions' | 'maintenance' | 'help' | 'settings' | 'zombiebuddy'
type VersionDetailSelection = { kind: 'Steam' } | { kind: 'Frozen'; id: string }
type HelpTopicId = 'getting-started' | 'console' | 'versions' | 'migration' | 'compatibility' | 'troubleshooting'
type HelpTutorial = {
  id: HelpTopicId
  number: string
  eyebrow: string
  title: string
  summary: string
  prerequisites: string[]
  sections: Array<{
    title: string
    intro: string
    steps: Array<{ title: string; detail: string }>
  }>
  result: string
  warning?: string
}

const helpTutorials: HelpTutorial[] = [
  {
    id: 'getting-started', number: '01', eyebrow: 'FIRST RUN', title: '首次配置',
    summary: '先确认游戏位置，再选择直接游玩、创建独立版本或恢复备份。',
    prerequisites: ['从原版开始时，先在 Steam 中安装 Project Zomboid', '创建版本或恢复前，退出游戏并检查可用空间'],
    sections: [
      { title: '找到游戏', intro: '在「控制台」查看当前版本，在「版本管理」查看所有已识别的版本。', steps: [
        { title: '确认原版位置', detail: '打开 Steam 原版的「版本详情」，核对版本号、Build 编号和游戏目录。找不到游戏时，先检查 Steam 库和所在磁盘，再点「重新检测」。' },
        { title: '直接游玩', detail: '想保留 Steam 当前的设置和存档，可直接选择原版，无需先复制文件。想在游戏更新后继续用旧版本，请先创建冻结版。' }
      ] },
      { title: '准备自己的版本库', intro: '冻结版把游戏环境保留在指定目录中，存档和配置独立保存。', steps: [
        { title: '选择目录', detail: '在「维护工具」中选择管理目录。建议使用空间充足、盘符稳定的 NTFS 磁盘，单独建一个文件夹，避开游戏安装目录和存档目录。' },
        { title: '设置迁移保护', detail: '在「设置 → 存档保护」中，建议开启「迁移前创建存档安全快照」。创建版本前会额外备份来源的存档、数据库和主要配置。' },
        { title: '选择下一步', detail: '首次复制可到「维护工具 → 版本控制」。已有个人备份包，在「控制台 → 个人备份包」中先做完整检查。已有冻结版目录，可在「版本管理」中导入。' }
      ] }
    ],
    result: '能找到要使用的原版、冻结版或备份。需要复制或恢复时，已确认目标目录和可用空间。',
    warning: '可以随时从「帮助」重新打开「首次使用引导」。选择管理目录不会搬移旧文件，请先保留原目录。'
  },
  {
    id: 'console', number: '02', eyebrow: 'PLAY & SWITCH', title: '启动与切换',
    summary: '区分「启动当前版本」和「继续世界」，避免把进度写到另一个存档。',
    prerequisites: ['关闭其他游戏实例', '需要 Steam 身份时，请自行登录客户端'],
    sections: [
      { title: '选择版本或世界', intro: '同名世界可能分别保存在不同版本里。核对世界名称下方的版本和存档写入位置。', steps: [
        { title: '进主菜单选档', detail: '在「版本管理」切换到目标版本，回到「控制台」点「启动当前版本」。进入主菜单后再新建或选择世界。' },
        { title: '继续已有世界', detail: '在「控制台」选择世界，核对绑定状态和 MOD 清单，再点「继续世界」。如果世界属于其他版本，按页面提示切换。进入游戏后仍需完成游戏内确认。' },
        { title: '先检查或试运行', detail: '只想查看风险时点「启动检查」。准备调整 MOD 时，可先点「复制试运行」，确认副本位置后再用「试运行副本」。' }
      ] },
      { title: '看懂启动守卫', intro: '守卫核对游戏文件与 MOD 组合。检查范围只决定核对哪份清单，不会指定要加入的服务器。', steps: [
        { title: '处理提示', detail: '阻断项需要先解决。出现警告或待确认项时，检查原因后再决定是否继续。启用极速启动后，继续世界时若没有提示，会自动复检并启动。' },
        { title: '确认已入场', detail: '保持启动器运行，在「会话诊断 → 单人验收」查看所选世界、MOD 顺序以及保存后再次入场的记录。保存日志只能说明写入已经开始。' }
      ] }
    ],
    result: '游戏中的版本、世界与预期相符，存档写入位置正确。需要确认保存成功时，退出到主菜单后重新读档核对。',
    warning: '守卫展示的检查用时不含启动复检和游戏载入。取消检查后，磁盘仍可能在处理请求，等它结束后再重试。'
  },
  {
    id: 'versions', number: '03', eyebrow: 'VERSION LIBRARY', title: '版本管理',
    summary: '了解各版本共享哪些文件，选择适合长期保留或临时试验的方式。',
    prerequisites: ['创建新版本前，先在「维护工具」选好管理目录', '切换或维护前，确认游戏已经退出'],
    sections: [
      { title: '选择复制方式', intro: 'Steam 原版会随平台更新。要保留当前游戏和 MOD，在更新前创建冻结版。', steps: [
        { title: '安全完整复制', detail: '独立保存游戏、MOD、配置和存档。首次建库、长期保留或准备迁移到另一块磁盘时，优先选择此模式。' },
        { title: '去重冻结版', detail: '同一库中的版本可以共享内容相同的只读游戏文件。MOD 和存档独立。准备修改共享文件前，在「维护工具 → 去重仓库」核查引用并解除共享。' },
        { title: '快速薄版本', detail: '引用已有冻结版的游戏核心，复用同一 NTFS 分区上的 MOD，独立保存存档和配置。适合从已有环境快速分出测试版本。' }
      ] },
      { title: '管理现有版本', intro: '打开「版本管理」核对名称、来源和 Build。修改迁移目标后，原先登记的版本仍会显示。', steps: [
        { title: '导入外部版本', detail: '选择包含 metadata\\freeze.json 的冻结版本目录，或包含 frozen 子目录的管理目录。导入只登记位置，不会复制文件。' },
        { title: '检查不可用版本', detail: '在「版本详情」查看游戏、缓存和备份目录。先确认磁盘已连接、原目录仍在。薄版本还要核对基础版本，可到「维护工具 → 薄版维护」查看。' },
        { title: '核对多人配置', detail: '在「维护工具 → 服务器管理」读取或新建配置，预检后再确认差异。使用「配置共享 v2」时，先与发送者核对公钥指纹，再检查 MOD 和地图顺序。' }
      ] }
    ],
    result: '在版本列表中能找到目标版本，知道它依赖哪些文件，并确认游戏、存档和备份的位置。',
    warning: '薄版本仍依赖基础版本。请勿直接删除、移动基础版本，或用清理工具改写共享文件。'
  },
  {
    id: 'migration', number: '04', eyebrow: 'MIGRATION & BACKUP', title: '迁移、备份与恢复',
    summary: '只保留一个世界、回到更新前的环境，或把游戏和 MOD 一起带到另一台电脑。',
    prerequisites: ['退出游戏并等存档写入结束', '核对世界名称、模式和版本', '保留原件，确认目标磁盘空间充足'],
    sections: [
      { title: '创建新版本', intro: '在「维护工具 → 版本控制」复制整个来源环境。', steps: [
        { title: '选择来源和模式', detail: '从 Steam 原版开始时可选完整复制或去重。要创建快速薄版本，请选已有的非薄冻结版。' },
        { title: '核对迁移预览', detail: '输入版本名称，确认目标目录、预计写入量和可用空间，再点「确认并创建受管版本」。可在「任务中心」查看进度，完成后核对当前版本。' }
      ] },
      { title: '按需要选择备份', intro: '单档适合保留游戏进度。要回到相同的 MOD 组合，请连同环境一起保存。', steps: [
        { title: '只保留世界', detail: '在「维护工具 → 存档中心」选择世界并备份。需要单独的压缩文件时选「导出世界 ZIP」，该文件不含游戏和 MOD，可以在受管冻结版用「导入世界 ZIP」恢复副本。' },
        { title: '日常保护', detail: '在「设置 → 存档保护」开启退出自动备份。到「维护工具 → 中断恢复与空间」核对异常退出时的安装记录，或查看和清理旧备份。' },
        { title: '保留更新前的环境', detail: '在「控制台」选中世界，打开「环境快照」并点「预览创建快照」。核对目标和空间后确认，保存所选世界、游戏、MOD 和配置。' },
        { title: '换电脑或另存一份', detail: '在「控制台 → 个人备份包」选择「导出当前世界」，将完整的 .pzbackup 文件保存在另一块磁盘上。' }
      ] },
      { title: '先恢复副本', intro: '保留原世界，待副本能正常入场、保存并再次读档后，再决定如何处理原件。', steps: [
        { title: '恢复单档', detail: '在「存档中心」选择历史备份，先恢复为新世界。确实要替换原档时，逐项核对变化和移除的文件再确认。' },
        { title: '恢复快照', detail: '在「环境快照」选择记录，点「完整检查快照」，再点「预览恢复副本」。原世界已移走时，可从「查看全部」找回记录。' },
        { title: '恢复个人备份包', detail: '打开「个人备份包 → 完整检查备份包」，选中自己的文件。核验通过后预览恢复位置，再确认导入为新版本。' }
      ] }
    ],
    result: '在备份历史或目标磁盘上找到可核验的备份。恢复后可在控制台核对副本名称和独立的写入位置。',
    warning: '个人备份包未加密，含游戏程序和个人数据，请勿公开分享。只导入来自自己且可信的备份。'
  },
  {
    id: 'compatibility', number: '05', eyebrow: 'B42 MOD ANALYSIS', title: 'MOD 兼容性分析',
    summary: '找出缺失的前置，核对更新会影响的世界，并在副本中排查冲突。',
    prerequisites: ['切换到要检查的版本', '改动前退出游戏并备份目标世界', '记录当前启用的 MOD 及顺序'],
    sections: [
      { title: '核对清单与依赖', intro: '工坊号对应发布项目，Mod ID 对应游戏实际加载的内容。一个项目可能提供多个 Mod ID。', steps: [
        { title: '确认问题出在哪份清单', detail: '到「维护工具 → 完整性与兼容性」选择世界或服务器清单，运行兼容性分析。优先处理缺失前置、重复 ID、循环依赖和互斥项。' },
        { title: '查找缺失文件', detail: '在「维护工具 → MOD 修复」查看缺失项和来源。点「采纳推荐并预览」检查前置链，若多个候选内容不同，核对后手动选择。确认前不会改动 MOD 目录。' },
        { title: '从本机补充 MOD', detail: '在「维护工具 → 增量迁移」从已安装的工坊项目或另一个完整冻结版中选取 MOD。迁入后还需核对启用清单。' }
      ] },
      { title: '下载与更新', intro: '先检查来源和适用的游戏版本。安装文件与启用 MOD 分开进行。', steps: [
        { title: '检查工坊影响', detail: '打开「MOD 下载 → 检查工坊更新」，逐项点「更新保护」。查看引用它的版本和世界，比较清单，创建更新前快照。需要回退时可从快照恢复独立副本。' },
        { title: '安装 ZIP', detail: '在「MOD 下载」中选择 GitHub、Nexus 或导入本地 ZIP。Nexus 文件可能需要先到官网确认下载。对已下载的包核对 Mod ID 和脚本，再预览安装。更新、回滚和卸载可在「受管安装」中查看。' },
        { title: '确认加载器要求', detail: '需要 ZombieBuddy 时，在「组件管理」核对目标版本和安装来源，安装后单独启用。遇到 Java 插件授权提示，只允许你信任的插件。' }
      ] },
      { title: '排查组合冲突', intro: '文件重名只能说明存在重叠。对照游戏中的具体现象，在副本中缩小范围。', steps: [
        { title: '准备试运行副本', detail: '在「控制台」选择世界，点「复制试运行」。核对副本的存档位置，切换到该版本。在「MOD 中心」选中副本清单，点「编辑启用清单」。' },
        { title: '逐组复现', detail: '打开「冲突排查助手」，保留地图和基础项。将分组送到草稿，生成安全预览并确认。每组都重做相同操作，再记录是否复现。只有合组出错时，可固定一组继续拆分另一组。' }
      ] }
    ],
    result: '已清除明确阻断项，能说明改动涉及哪些 MOD 和世界，并在副本中确认实际效果。',
    warning: '同一 Steam 账号的订阅由多个版本共享。影响检查可能遗漏未登记版本和动态依赖。恢复本地快照不会回退工坊版本或改变订阅。'
  },
  {
    id: 'troubleshooting', number: '06', eyebrow: 'RECOVERY', title: '故障排查',
    summary: '分别处理启动慢、闪退、环境变化，以及备份或迁移中断。',
    prerequisites: ['记录目标版本、世界和发生时间', '保留出现问题的版本、日志和备份'],
    sections: [
      { title: '启动慢或游戏退出', intro: '先判断时间花在启动守卫、主菜单加载，还是进入世界之后。', steps: [
        { title: '检查卡在哪一步', detail: '查看启动守卫的完整性和兼容性耗时。需要停止时点「取消检查」。若磁盘请求尚未结束，等系统处理完成后再检查。' },
        { title: '检查显存', detail: '到「维护工具 → 内存与显存」查看可用选项。显存紧张时可关闭占用显存的后台程序，或打开启动器省显存模式。增大 Java 堆内存无法增加显存。' },
        { title: '查找本次异常', detail: '在「会话诊断」选中对应记录，查看最后到达的阶段、退出状态、新增异常和上次正常会话的清单差异。需要更多细节时，在「设置 → 操作日志」打开日志目录。' }
      ] },
      { title: '世界或 MOD 表现异常', intro: '先确认文件是否变化，再判断 MOD 组合能否一起工作。', steps: [
        { title: '核对文件', detail: '在「维护工具 → 完整性与兼容性」运行完整性分析，查看游戏或 MOD 的缺失与变化。再按目标世界运行兼容性分析。' },
        { title: '复查游戏表现', detail: '对符合条件的 42.23 单人会话，打开「会话诊断 → 副本实测」，记录地图、动作和设置变化。日志中的关联项只是线索，需在副本中验证。' }
      ] },
      { title: '处理中断', intro: '先查看目标是否已经生成，不要用覆盖复制的方式补齐未知文件。', steps: [
        { title: '迁移中断', detail: '在「任务中心」找到原任务，重新预检来源、名称和目标。确认后再继续，等待新版本出现在「版本管理」中。' },
        { title: '备份中断', detail: '在「控制台 → 个人备份包」点「排查中断记录」。导出目录里的 .partial 文件可用「完整检查备份包」单独核验。只恢复检查通过的内容，保留原文件。' }
      ] }
    ],
    result: '已确认问题发生的阶段，找到对应日志或检查结果，并能在独立副本中重现或验证修复。',
    warning: '反馈问题时请提供版本、Build 编号、操作步骤和出错时间。发送日志前先隐藏账号、个人路径和授权信息。'
  }
]

const HelpTopicIcon = ({ id }: { id: HelpTopicId }): React.JSX.Element => {
  const Icon = id === 'getting-started' ? BookOpen : id === 'console' ? LayoutDashboard : id === 'versions' ? Boxes : id === 'migration' ? Zap : id === 'compatibility' ? ClipboardCheck : Wrench
  return <Icon />
}

const actionPlans: Record<LauncherAction, string[]> = {
  Launch: ['读取并校验当前版本身份', '绑定对应缓存与安全启动参数', '检测进程并生成启动观察报告'],
  Verify: ['载入游戏与模组 SHA-256 基线', '扫描冻结目录并逐项比对', '生成完整性校验报告'],
  BackupSave: ['检查独立缓存与存档目录', '创建存档压缩快照', '计算摘要并写入备份记录'],
  MigrateSafe: ['验证来源、目标和可用空间', '完整复制游戏、MOD、配置与独立存档', '登记新版本并切换当前目标'],
  MigrateDedup: ['核对基线与副本空间', '独立复制游戏与缓存', '共享只读资源并登记版本'],
  MigrateFast: ['验证 NTFS 分区和来源基线', '硬链接复用只读资源并复制可变数据', '记录复用关系并登记新版本']
}

const formatDate = (value?: string | null): string => {
  if (!value) return '暂无记录'
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
  }).format(new Date(value))
}

const formatBytes = (value?: number): string => {
  if (!value) return '—'
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`
  return `${(value / 1024 ** 2).toFixed(1)} MiB`
}
const javaMajorLabel = (major: number | null): string => {
  if (major === null) return '无 Class'
  const java = major >= 45 ? major - 44 : null
  return java ? `Java ${java}（Class ${major}）` : `Class ${major}`
}
const javaRangeLabel = (minimum: number | null, maximum: number | null, multiRelease: boolean): string => {
  const range = minimum !== null && maximum !== null && minimum !== maximum ? `${javaMajorLabel(minimum)} ～ ${javaMajorLabel(maximum)}` : javaMajorLabel(maximum)
  return multiRelease ? `${range} · 多版本 JAR` : range
}
const compactPath = (value?: string | null): string => value || '尚未配置'
const VERSION_NAME_LIMIT = 24

const VersionName = ({ name, variant = 'list' }: { name: string; variant?: 'list' | 'hero' }): React.JSX.Element => {
  const [revealed, setRevealed] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const characters = Array.from(name)
  const isLong = characters.length > VERSION_NAME_LIMIT
  const shortened = isLong ? `${characters.slice(0, VERSION_NAME_LIMIT).join('')}...` : name

  useEffect(() => {
    if (!revealed) return
    const close = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setRevealed(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [revealed])

  return <div className={`version-name-wrap ${variant === 'hero' ? 'hero-version-name' : ''}`} ref={rootRef}>{isLong ? <button className="version-name" onClick={(event) => { event.stopPropagation(); setRevealed((value) => !value) }}>{shortened}</button> : <span className="version-name">{name}</span>}{revealed && isLong && <div className="version-name-full">{name}</div>}</div>
}

type VersionRadarProps = {
  versions: FreezeVersionSummary[]
  steam: SteamInstallation | null
  activeSource: LauncherSnapshot['activeSource']
  onFrozenActivate: (versionId: string) => void
  onSteamActivate: () => void
}

const VersionRadar = ({ versions, steam, activeSource, onFrozenActivate, onSteamActivate }: VersionRadarProps): React.JSX.Element => {
  const items = useMemo(() => {
    const frozen = versions.map((version) => ({ id: version.id, kind: 'Frozen' as const, name: version.name, version: version.version, created: version.created, current: version.isActive, healthy: version.isHealthy }))
    if (!steam?.detected) return frozen
    return [{ id: 'steam-original', kind: 'Steam' as const, name: 'Steam 原版', version: steam.version, created: steam.installedAt ?? undefined, current: activeSource === 'Steam', healthy: true }, ...frozen]
  }, [activeSource, steam, versions])
  const positions = useMemo(() => layoutRadarItems(items.map((item) => ({ key: `${item.kind}-${item.id}`, version: item.version, created: item.created, current: item.current }))), [items])
  const currentItem = items.find((item) => item.current)
  const currentKey = currentItem ? `${currentItem.kind}-${currentItem.id}` : null
  const [selectedKey, setSelectedKey] = useState<string | null>(currentKey ?? (items[0] ? `${items[0].kind}-${items[0].id}` : null))
  useEffect(() => {
    if (currentKey) setSelectedKey(currentKey)
  }, [currentKey])
  useEffect(() => {
    if (selectedKey && !items.some((item) => `${item.kind}-${item.id}` === selectedKey)) setSelectedKey(currentKey ?? (items[0] ? `${items[0].kind}-${items[0].id}` : null))
  }, [currentKey, items, selectedKey])
  const selectedItem = items.find((item) => `${item.kind}-${item.id}` === selectedKey) ?? items[0] ?? null
  const activateSelected = (): void => {
    if (!selectedItem?.healthy || selectedItem.current) return
    selectedItem.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(selectedItem.id)
  }

  return <section className="version-radar-panel enter delay-1">
    <div className="radar-workspace">
      <div className="version-radar" role="group" aria-label="版本相对雷达，单击查看，双击切换版本">
        <div className="radar-grid-ring ring-a" /><div className="radar-grid-ring ring-b" /><div className="radar-grid-ring ring-c" />
        <div className="radar-axis horizontal"><span>更早</span><i /><span>更新</span></div>
        <div className="radar-axis vertical"><span>高版本</span><i /><span>低版本</span></div>
        <div className="radar-sweep" />
        {items.map((item, index) => {
          const position = positions[index] ?? { left: 50, top: 50 }
          const itemKey = `${item.kind}-${item.id}`
          return <button
            key={itemKey}
            className={`radar-blip ${item.current ? 'current' : ''} ${item.kind === 'Steam' ? 'steam' : ''} ${item.healthy ? '' : 'unhealthy'} ${selectedKey === itemKey ? 'selected' : ''}`}
            style={{ left: `${position.left}%`, top: `${position.top}%`, animationDelay: `${index * 180}ms` }}
            aria-pressed={selectedKey === itemKey}
            onClick={() => setSelectedKey(itemKey)}
            onDoubleClick={() => { if (item.healthy && !item.current) item.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(item.id) }}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); setSelectedKey(itemKey) } }}
            aria-label={`${item.name}，版本 ${item.version}，单击查看${item.healthy && !item.current ? '，双击切换' : ''}`}
          ><span className="radar-dot" /><span className="radar-tooltip"><b>{item.name}</b><small>版本 {item.version}</small><em>{item.current ? '当前中心' : formatDate(item.created)}</em></span></button>
        })}
        {!items.length && <div className="radar-no-versions">尚无可扫描版本</div>}
      </div>
      <aside className="radar-inspector" aria-live="polite">
        <div className="radar-inspector-head"><div><span className="eyebrow">RADAR INSPECTOR</span><h2>版本定位</h2></div><div className="radar-count"><b>{items.length}</b><span>本页</span></div></div>
        <p className="radar-guide">横向为登记时间，纵向为游戏版本。以当前版本为中心，若它不在本页，则以首项为中心。</p>
        <div className="radar-legend"><span><i className="current" />当前版本</span><span><i className="steam" />Steam</span><span><i />冻结版</span><span><i className="unhealthy" />不可用</span></div>
        {selectedItem ? <div className={`radar-selection ${selectedItem.healthy ? '' : 'unhealthy'}`}>
          <div className="radar-selection-status"><span>{selectedItem.kind === 'Steam' ? 'STEAM MANAGED' : 'FROZEN BUILD'}</span><b>{selectedItem.current ? '当前使用' : selectedItem.healthy ? '可以切换' : '暂不可用'}</b></div>
          <VersionName name={selectedItem.name} />
          <dl><div><dt>游戏版本</dt><dd>{selectedItem.version}</dd></div><div><dt>登记时间</dt><dd>{formatDate(selectedItem.created)}</dd></div></dl>
          <button className="primary-button radar-switch" disabled={!selectedItem.healthy || selectedItem.current} onClick={activateSelected}>{selectedItem.current ? <CheckCircle2 /> : selectedItem.healthy ? <RefreshCw /> : <ShieldAlert />}{selectedItem.current ? '当前版本无需切换' : selectedItem.healthy ? '切换到此版本' : '版本检查未通过'}</button>
          <small>单击光点只查看信息；只有点击上方按钮或双击光点才会切换。</small>
        </div> : <div className="radar-selection empty"><Search /><b>选择一个版本光点</b><span>这里会显示版本身份与可用状态。</span></div>}
      </aside>
    </div>
  </section>
}

const ConsoleVersionRadar = ({ versions, steam, activeSource, onFrozenActivate, onSteamActivate, showAll }: VersionRadarProps & { showAll(): void }): React.JSX.Element => {
  const total = versions.length + Number(!!steam?.detected)
  const items = useMemo(() => {
    const frozen = versions.map((version) => ({ id: version.id, kind: 'Frozen' as const, name: version.name, version: version.version, created: version.created, current: version.isActive, healthy: version.isHealthy }))
    const all = steam?.detected
      ? [{ id: 'steam-original', kind: 'Steam' as const, name: 'Steam 原版', version: steam.version, created: steam.installedAt ?? undefined, current: activeSource === 'Steam', healthy: true }, ...frozen]
      : frozen
    // Bound the miniature target count before laying out. Keep the active
    // version, then the original game, followed by the most recent builds.
    if (all.length <= 12) return all
    return all.sort((a, b) => Number(b.current) - Number(a.current) ||
      Number(b.kind === 'Steam') - Number(a.kind === 'Steam') ||
      (b.created ?? '').localeCompare(a.created ?? '')).slice(0, 12)
  }, [activeSource, steam, versions])
  const positions = useMemo(() => layoutRadarItems(items.map((item) => ({ key: `${item.kind}-${item.id}`, version: item.version, created: item.created, current: item.current }))), [items])
  return <div className="console-radar-visual"><div className="console-radar-top"><span>VERSION RADAR</span><b>{total} 个版本</b></div><div className="console-radar"><div className="radar-grid-ring ring-a" /><div className="radar-grid-ring ring-b" /><div className="radar-axis horizontal"><i /></div><div className="radar-axis vertical"><i /></div><div className="radar-sweep" />{items.map((item, index) => {
    const position = positions[index] ?? { left: 50, top: 50 }
    return <button key={`${item.kind}-${item.id}`} className={`radar-blip ${item.current ? 'current' : ''} ${item.kind === 'Steam' ? 'steam' : ''} ${item.healthy ? '' : 'unhealthy'}`} style={{ left: `${position.left}%`, top: `${position.top}%`, animationDelay: `${index * 180}ms` }} aria-disabled={!item.healthy} onDoubleClick={() => { if (item.healthy) item.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(item.id) }} onKeyDown={(event) => { if (event.key === 'Enter' && item.healthy) item.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(item.id) }} aria-label={`${item.name}，${item.healthy ? '双击或按 Enter 切换' : '当前版本不可切换'}`}><span className="radar-dot" /><span className="radar-tooltip"><b>{item.name}</b><small>版本 {item.version}</small><em>{item.current ? '当前中心' : item.healthy ? formatDate(item.created) : '不可切换'}</em></span></button>
  })}</div>{items.length < total ? <button className="va-all" onClick={showAll}>显示 {items.length} 个 · 检索全部 {total} 个版本</button> : <small className="console-radar-hint">悬停识别 · 双击或按 Enter 切换</small>}</div>
}

const compatibilityLabels: Record<CompatibilitySeverity, string> = {
  blocker: '阻断',
  warning: '警告',
  unknown: '待验证',
  pass: '通过'
}

const confidenceLabels: Record<AnalysisConfidence, string> = {
  confirmed: '事实已确认',
  inferred: '风险推断',
  unverified: '证据不足'
}

const reportGuidance: Record<CompatibilitySeverity, { title: string; detail: string }> = {
  blocker: { title: '先处理阻断项，再继续启动或迁移', detail: '红色结论代表已经找到会直接破坏当前目标的明确证据。按报告顺序处理后重新分析。' },
  warning: { title: '可以继续核对，但建议先处理警告', detail: '橙色结论不是必然失败。先确认影响范围和处理建议，再决定是否进入游戏验证。' },
  unknown: { title: '证据还不足，暂时不要当作通过', detail: '蓝色结论表示静态证据无法覆盖运行时行为。请展开依据，并结合实际日志或小范围测试。' },
  pass: { title: '当前检查范围内没有发现异常', detail: '绿色通过只覆盖报告列出的规则与文件范围；游戏更新或 MOD 清单变化后需要重新分析。' }
}

const overlapLabels: Record<FileOverlapClassification, string> = {
  lua: 'Lua 脚本',
  scripts: '游戏脚本',
  map: '地图文件',
  'tile-definition': 'Tile 定义',
  translation: '翻译文件',
  binary: '二进制扩展',
  asset: '资源文件',
  metadata: '元数据',
  other: '其他文件'
}

type ReadableFinding = {
  severity: CompatibilitySeverity
  confidence: AnalysisConfidence
  title: string
  summary: string
  impact: string
  action: string
  rule: string
  evidence: string[]
  appliesToScope?: boolean
}

const FindingCard = ({ entry, index }: { entry: ReadableFinding; index: number }): React.JSX.Element => (
  <article className={`compatibility-issue ${entry.severity} ${entry.appliesToScope === false ? 'out-of-scope' : ''}`}>
    <div className="issue-labels"><span className="issue-index">{String(index + 1).padStart(2, '0')}</span>
      <span className={`issue-state-icon ${entry.severity}`}>{entry.severity === 'pass' ? <CheckCircle2 /> : entry.severity === 'blocker' ? <ShieldAlert /> : entry.severity === 'warning' ? <CircleAlert /> : <Search />}</span>
      <span className="issue-severity">{compatibilityLabels[entry.severity]}</span>
      <span className={`confidence-label ${entry.confidence}`}>{confidenceLabels[entry.confidence]}</span>
      {entry.appliesToScope === false && <span className="scope-label">{entry.rule.startsWith('MAP-LOG-') || entry.rule === 'ANIMATION-LOG-TARGETS' ? '运行日志' : entry.rule === 'B42-COMPATIBLE-LAYER' ? '仅安装' : '其他配置'}</span>}
    </div>
    <div className="issue-content">
      <b>{entry.title}</b>
      <p>{entry.summary}</p>
      <div className="issue-meaning">
        <p><strong>会有什么影响</strong><span>{entry.impact}</span></p>
        <p><strong>应该怎么处理</strong><span>{entry.action}</span></p>
      </div>
      <details className="issue-evidence">
        <summary>查看判定依据 <span>{entry.rule}</span></summary>
        {entry.evidence.length > 0 ? <code>{entry.evidence.slice(0, entry.rule === 'MAP-LOG-CELL-SOURCES' ? 64 : 12).join('\n')}</code> : <small>该规则没有额外路径或日志证据。</small>}
      </details>
    </div>
  </article>
)

const ReportDecision = ({ verdict }: { verdict: CompatibilitySeverity }): React.JSX.Element => {
  const guidance = reportGuidance[verdict]
  return <section className={`report-decision ${verdict}`}>
    <div className="report-decision-icon">{verdict === 'pass' ? <CheckCircle2 /> : verdict === 'blocker' ? <ShieldAlert /> : verdict === 'warning' ? <CircleAlert /> : <Search />}</div>
    <div><span>建议下一步</span><b>{guidance.title}</b><p>{guidance.detail}</p></div>
    <ol aria-label="报告阅读顺序"><li><span>1</span>先看结论</li><li><span>2</span>处理当前范围</li><li><span>3</span>按需展开证据</li></ol>
  </section>
}

const ReportMethod = ({ methodology, limitations }: { methodology: string[]; limitations: string[] }): React.JSX.Element => (
  <details className="report-method">
    <summary>这份报告是怎样得出结论的</summary>
    <div><section><b>检查方法</b>{methodology.map((item) => <p key={item}>{item}</p>)}</section><section><b>结论边界</b>{limitations.map((item) => <p key={item}>{item}</p>)}</section></div>
  </details>
)

const CompatibilityResults = ({ report }: { report: CompatibilityReport }): React.JSX.Element => {
  const mapLogs = report.issues.filter((entry) => entry.rule.startsWith('MAP-LOG-'))
  const mapSources = mapLogs.find(entry => entry.rule === 'MAP-LOG-CELL-SOURCES')
  const animationLog = report.issues.find(entry => entry.rule === 'ANIMATION-LOG-TARGETS')
  const checks = report.issues.filter((entry) => !entry.rule.startsWith('MAP-LOG-') && entry !== animationLog)
  return (
  <section className="compatibility-report enter">
    <div className="compatibility-report-header">
      <div><span className="eyebrow">COMPATIBILITY REPORT</span><h2>{report.sourceLabel}</h2><p>生成于 {formatDate(report.generatedAt)} · 报告已保存到 {report.reportPath ?? '应用数据目录'}</p></div>
      <div className={`compatibility-verdict ${report.verdict}`}><span />{compatibilityLabels[report.verdict]}</div>
    </div>
    <div className="report-plain-summary"><b>本次结论</b><p>{report.plainSummary}</p><span>分析范围：{report.scopeLabel}</span></div>
    <ReportDecision verdict={report.verdict} />
    <div className="compatibility-stats">
      <div><span>已安装 MOD</span><b>{report.summary.installedMods}</b><small>激活 {report.summary.activeMods}</small></div>
      <div className="danger"><span>阻断</span><b>{report.summary.blockers}</b><small>必须处理</small></div>
      <div className="warning"><span>警告</span><b>{report.summary.warnings}</b><small>建议检查</small></div>
      <div className="unknown"><span>待验证</span><b>{report.summary.unknowns}</b><small>需要语义分析</small></div>
      <div><span>路径重叠</span><b>{report.summary.overlapPaths}</b><small>内容相同 {report.summary.identicalOverlapPaths} · 覆盖原版 {report.summary.baseGameOverrides}</small></div>
    </div>
    <div className="identity-evidence">
      <ShieldCheck /><div><b>{report.identity.version} · Build {report.identity.buildId}</b><span>revision {report.identity.revision ?? '未知'} · {report.identity.status === 'stale-cache' ? '运行缓存已过期，以二进制为准' : '二进制身份已解析'}</span></div>
    </div>
    <div className={`identity-evidence catalog-evidence ${report.modCatalog.completeness}`}>
      <Database /><div><b>统一 MOD 数据库 · {report.modCatalog.completeness === 'complete' ? '证据完整' : '证据不完整'}</b><span>{report.modCatalog.files} 个有效文件 · JAR {report.modCatalog.jars} · Class {report.modCatalog.classes} · 本地二进制 {report.modCatalog.nativeBinaries}</span><code>{report.modCatalog.digest}</code><small>{report.modCatalog.path}</small></div>
    </div>
    {report.scriptDefinitions && <div className={`identity-evidence catalog-evidence ${report.scriptDefinitions.partialFiles ? 'partial' : 'complete'}`}>
      <FileCode2 /><div><b>全局 PZ 脚本实体索引 · {report.scriptDefinitions.partialFiles ? '覆盖不完整' : '覆盖完整'}</b><span>{report.scriptDefinitions.definitions} 个定义 · 覆盖差异 {report.scriptDefinitions.crossPathConflicts} · 扩展组合 {report.scriptDefinitions.composableVariations} · 未解析 {report.scriptDefinitions.partialFiles}</span><code>{report.scriptDefinitions.digest}</code><small>{report.scriptDefinitions.path}</small></div>
    </div>}
    {report.versionImpact && <div className={`identity-evidence catalog-evidence ${report.versionImpact.completeness}`}>
      <GitBranch /><div><b>游戏更新影响基线 · {report.versionImpact.baselineVersion} → {report.versionImpact.currentVersion}</b><span>MOD 实体交集 {report.versionImpact.modScriptDefinitionsAffected} · 同路径原版变化 {report.versionImpact.overriddenBaseFilesChanged}（旧版精确副本 {report.versionImpact.exactOldBaseCopies}）· Java 类变化 {report.versionImpact.javaClassesChanged} / 移除 {report.versionImpact.javaClassesRemoved} / 未定位 {report.versionImpact.javaClassesUnresolved}</span><code>{report.versionImpact.digest}</code><small>{report.versionImpact.path}</small></div>
    </div>}
    {mapLogs.length > 0 && <details className="map-log-report">
      <summary>地图载入日志 · {mapSources ? (mapLogs.length - 1) + ' 类异常及地块来源' : mapLogs.length + ' 类异常'}<span>仅作参考，不计入当前配置结论</span></summary>
      <p>来自此游戏缓存的最近一次读档，可能与当前分析的存档不同。展开各项证据可查看地块、坐标或日志位置。</p>
      {(mapSources ? [mapSources, ...mapLogs.filter(entry => entry !== mapSources)] : mapLogs)
        .map((entry, index) => <FindingCard entry={entry} index={index} key={entry.id} />)}
    </details>}
    {animationLog && <details className="map-log-report" data-animation-log>
      <summary>骨骼索引与动画来源<span>仅作参考，不计入当前配置结论</span></summary>
      <FindingCard entry={animationLog} index={0} />
    </details>}
    <div className="compatibility-columns">
      <div className="compatibility-issues">
        <div className="report-section-title"><h3>规则结果</h3><span>{checks.filter((entry) => entry.appliesToScope).length} 项影响当前范围 · {checks.length} 项已列出</span></div>
        {checks.map((entry, index) => <FindingCard entry={entry} index={index} key={entry.id} />)}
      </div>
      <div className="overlap-evidence">
        <div className="report-section-title"><h3>同路径与语义证据</h3><span>显示 {report.overlaps.length}/{report.summary.overlapPaths}</span></div>
        {report.overlaps.length ? report.overlaps.slice(0, 40).map((overlap) => <article key={`${overlap.classification}:${overlap.relativePath}`}><div><span className={`overlap-kind ${overlap.severity}`}>{overlapLabels[overlap.classification]}</span>{overlap.contentIdentical === true && <span className="identical-overlap">内容相同</span>}{overlap.semanticStatus === 'keys-disjoint' && <span className="identical-overlap">翻译键不冲突</span>}{overlap.semanticStatus === 'keys-conflict' && <span className="base-override">同键不同值</span>}{overlap.semanticStatus === 'unparsed' && <span className="hash-unavailable">键值未解析</span>}{overlap.semanticStatus === 'lua-symbol-conflict' && <span className="base-override">Lua 同名写入</span>}{overlap.semanticStatus === 'lua-registration-repeat' && <span className="hash-unavailable">Lua 重复注册</span>}{overlap.semanticStatus === 'lua-static-disjoint' && <span className="identical-overlap">未见静态同名写入</span>}{overlap.semanticStatus === 'lua-unparsed' && <span className="hash-unavailable">Lua 未完整解析</span>}{overlap.semanticStatus === 'script-definition-conflict' && <span className="base-override">实体定义不同</span>}{overlap.semanticStatus === 'script-definitions-identical' && <span className="identical-overlap">实体定义一致</span>}{overlap.semanticStatus === 'script-definitions-disjoint' && <span className="identical-overlap">实体键不重叠</span>}{overlap.semanticStatus === 'script-unparsed' && <span className="hash-unavailable">脚本未完整解析</span>}{overlap.contentIdentical === null && <span className="hash-unavailable">哈希未完成</span>}{overlap.overridesBaseGame && <span className="base-override">覆盖原版</span>}</div><code>{overlap.relativePath}</code><small>{overlap.modIds.join(' · ')}</small></article>) : <div className="report-empty"><CheckCircle2 />没有需要展示的同路径证据</div>}
      </div>
    </div>
    <ReportMethod methodology={report.methodology} limitations={report.limitations} />
  </section>
  )
}

const IntegrityResults = ({ report }: { report: IntegrityReport }): React.JSX.Element => (
  <section className="compatibility-report integrity-report enter">
    <div className="compatibility-report-header">
      <div><span className="eyebrow">INTEGRITY REPORT</span><h2>{report.sourceLabel}</h2><p>生成于 {formatDate(report.generatedAt)} · 报告已保存到 {report.reportPath ?? '应用数据目录'}</p></div>
      <div className={`compatibility-verdict ${report.verdict}`}><span />{compatibilityLabels[report.verdict]}</div>
    </div>
    <div className="report-plain-summary"><b>本次结论</b><p>{report.plainSummary}</p><span>存储方式：{report.storageMode === 'ThinReference' ? '快速迁移版（引用与回退复制）' : report.storageMode === 'Deduplicated' ? '去重冻结版' : report.storageMode === 'FullCopy' ? '全量迁移版（独立文件）' : 'Steam 原版'}</span></div>
    <ReportDecision verdict={report.verdict} />
    <div className="compatibility-stats integrity-stats">
      <div><span>已检查项目</span><b>{report.summary.checkedFiles}</b><small>{report.storageMode === 'ThinReference' ? '文件与引用' : '基线文件'}</small></div>
      <div className="danger"><span>缺失</span><b>{report.summary.missingFiles}</b><small>基线内容不存在</small></div>
      <div className="warning"><span>变化</span><b>{report.summary.changedFiles}</b><small>SHA-256 不一致</small></div>
      <div className="warning"><span>新增</span><b>{report.summary.addedFiles}</b><small>基线外内容</small></div>
      <div className="danger"><span>不可读</span><b>{report.summary.unreadableFiles}</b><small>无法完成哈希</small></div>
      <div className="unknown"><span>断裂引用</span><b>{report.summary.brokenReferences}</b><small>快速版依赖异常</small></div>
    </div>
    <div className="integrity-findings">
      <div className="report-section-title"><h3>文件与结构结论</h3><span>{report.findings.length} 项</span></div>
      {report.findings.map((entry, index) => <FindingCard entry={entry} index={index} key={entry.id} />)}
    </div>
    <ReportMethod methodology={report.methodology} limitations={report.limitations} />
  </section>
)

const ModProfilesWorkspace = ({ report, onContentChanged }: { report: CompatibilityReport; onContentChanged: (context?: string) => Promise<void> }): React.JSX.Element => {
  const contexts = useMemo(() => {
    const candidates = [...(report.saveContexts ?? [report.activeContext]), ...report.serverContexts].filter((context): context is CompatibilityContext => context !== null)
    const seen = new Set<string>()
    return candidates.filter((context) => {
      const key = context.path.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [report.activeContext, report.saveContexts, report.serverContexts])
  const [profiles, setProfiles] = useState<ModProfileListResult>({ profiles: [], invalid: [] })
  const [selectedId, setSelectedId] = useState('')
  const contextPath = report.analysisContext?.path ?? ''
  const [name, setName] = useState(`${report.analysisContext?.name ?? '当前组合'} MOD 配置`)
  const [comparison, setComparison] = useState<ModProfileComparison | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    const next = await window.vault.listModProfiles()
    setProfiles(next)
    setSelectedId((current) => next.profiles.some((profile) => profile.id === current) ? current : next.profiles[0]?.id ?? '')
  }, [])

  useEffect(() => { void reload().catch((error) => setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })) }, [reload, report.generatedAt])
  const run = async (key: string, operation: () => Promise<void>): Promise<void> => {
    setBusy(key)
    setMessage(null)
    try { await operation() } catch (error) { setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) }) } finally { setBusy(null) }
  }

  const createProfile = (): void => { void run('create', async () => {
    const created = await window.vault.createModProfile(name, contextPath || undefined)
    await reload()
    setSelectedId(created.id)
    setComparison(null)
    setMessage({ tone: 'success', text: `已捕获“${created.name}”：${created.loadout.modIds.length} 个 Mod ID。` })
  }) }

  const compare = (profileId = selectedId): void => { if (!profileId) return; void run('compare', async () => {
    const next = await window.vault.compareModProfile(profileId, contextPath || undefined)
    setSelectedId(profileId)
    setComparison(next)
    setMessage({ tone: next.status === 'blocked' ? 'error' : 'success', text: next.summary })
  }) }

  const apply = (): void => { if (!comparison?.previewToken || !comparison.canApply) return; void run('apply', async () => {
    const result = await window.vault.applyModProfile(comparison.profileId, comparison.previewToken!, contextPath || undefined)
    setMessage({ tone: result.ok ? 'success' : 'error', text: result.message })
    setComparison(null)
    if (result.ok && result.operationId) await onContentChanged()
  }) }

  const undo = (): void => { void run('undo', async () => {
    const result = await window.vault.undoModProfile(undefined, contextPath)
    setMessage({ tone: result.ok ? 'success' : 'error', text: result.message })
    setComparison(null)
    if (result.ok) await onContentChanged()
  }) }

  const importProfile = (): void => { void run('import', async () => {
    const result = await window.vault.importModProfile()
    if (!result.canceled) {
      await reload()
      if (result.profile) setSelectedId(result.profile.id)
      setMessage({ tone: result.ok ? 'success' : 'error', text: result.message })
    }
  }) }

  const exportProfile = (profileId: string): void => { void run(`export:${profileId}`, async () => {
    const result = await window.vault.exportModProfile(profileId)
    if (!result.canceled) setMessage({ tone: result.ok ? 'success' : 'error', text: result.message })
  }) }

  return <section className="mod-profiles-workspace">
    <div className="mod-profiles-heading"><div><span className="eyebrow">MOD PROFILES · SAFE APPLY</span><h2>MOD 配置档案</h2><p>把明确的游戏身份、存档或服务器上下文、Mod ID 顺序与 Workshop 项目保存为可比较档案。</p></div><div className="profile-toolbar"><button className="secondary-button" disabled={busy !== null} onClick={importProfile}><Archive />导入</button><button className="secondary-button" disabled={busy !== null || !contextPath} onClick={undo}><RefreshCw />撤销上次应用</button></div></div>
    <div className="profile-capture-grid">
      <label><span>目标上下文</span><select data-scope="profile" value={contextPath} onChange={(event) => { setComparison(null); void onContentChanged(event.target.value) }} disabled={!contexts.length || busy !== null}>{!contextPath && contexts.length > 0 && <option value="" disabled>请选择目标</option>}{contexts.length ? contexts.map((context) => <option value={context.path} key={context.path}>{contextLabel(context)}</option>) : <option value="">没有明确上下文</option>}</select></label>
      <label><span>新档案名称</span><input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="例如：长期生存稳定组合" /></label>
      <button className="tool-action primary" disabled={!contextPath || !name.trim() || busy !== null} onClick={createProfile}>{busy === 'create' ? <LoaderCircle className="spin" /> : <Copy />}{busy === 'create' ? '正在重新分析并捕获' : '捕获当前配置'}</button>
    </div>
    {message && <div className={`profile-message ${message.tone}`}>{message.tone === 'success' ? <CheckCircle2 /> : <CircleAlert />}<span>{message.text}</span></div>}
    {profiles.invalid.length > 0 && <div className="profile-message error"><CircleAlert /><span>{profiles.invalid.length} 个本地档案无法验证，已隔离不使用：{profiles.invalid[0].error}</span></div>}
    <div className="profile-list">
      {profiles.profiles.length ? profiles.profiles.map((profile) => <article className={`profile-card ${selectedId === profile.id ? 'selected' : ''}`} key={profile.id} onClick={() => { setSelectedId(profile.id); setComparison(null) }}>
        <div className="profile-card-main"><div><b>{profile.name}</b><span>{profile.binding.kind === 'save' ? '存档' : '服务器'} · {profile.binding.name}</span></div><code>{profile.game.version} · Build {profile.game.buildId}</code><small>{profile.loadout.modIds.length} Mod ID · {profile.loadout.workshopIds.length} Workshop · {profile.catalog.completeness === 'complete' ? '完整证据' : '不完整证据'}</small></div>
        <div className="profile-card-actions"><button className="secondary-button" disabled={!contextPath || busy !== null} onClick={(event) => { event.stopPropagation(); compare(profile.id) }}>{busy === 'compare' && selectedId === profile.id ? <LoaderCircle className="spin" /> : <SlidersHorizontal />}比较</button><button className="icon-button" aria-label={`导出 ${profile.name}`} disabled={busy !== null} onClick={(event) => { event.stopPropagation(); exportProfile(profile.id) }}><Archive /></button></div>
      </article>) : <div className="profile-empty"><Database /><b>还没有 MOD 配置档案</b><span>先选择上方存档或服务器，再捕获当前配置。</span></div>}
    </div>
    {comparison && <div className={`profile-comparison ${comparison.status}`}>
      <div className="profile-comparison-head"><div><span>DIFF PREVIEW</span><h3>{comparison.status === 'exact' ? '已经一致' : comparison.status === 'blocked' ? '不允许应用' : '应用前差异'}</h3></div><b>{comparison.target ? `${comparison.target.kind === 'save' ? '存档' : '服务器'} · ${comparison.target.name}` : '没有目标'}</b></div>
      <p>{comparison.summary}</p>
      <div className="profile-diff-stats"><div><span>将启用</span><b>{comparison.differences.enableModIds.length}</b></div><div><span>将停用</span><b>{comparison.differences.disableModIds.length}</b></div><div><span>未安装</span><b>{comparison.differences.missingInstalledModIds.length}</b></div><div><span>Mod 顺序</span><b>{comparison.differences.orderChanged ? '变化' : '一致'}</b></div><div><span>Workshop 顺序</span><b>{comparison.differences.workshopOrderChanged ? '变化' : '一致'}</b></div></div>
      {comparison.blockers.map((blocker) => <div className="profile-evidence blocker" key={blocker}><ShieldAlert />{blocker}</div>)}
      {comparison.warnings.map((warning) => <div className="profile-evidence warning" key={warning}><CircleAlert />{warning}</div>)}
      {(comparison.differences.enableModIds.length > 0 || comparison.differences.disableModIds.length > 0) && <details><summary>查看 Mod ID 差异</summary><div className="profile-id-diff"><p><b>启用：</b>{comparison.differences.enableModIds.join('、') || '无'}</p><p><b>停用：</b>{comparison.differences.disableModIds.join('、') || '无'}</p></div></details>}
      <button className="migration-execute" disabled={!comparison.canApply || comparison.status !== 'different' || !comparison.previewToken || busy !== null} onClick={apply}>{busy === 'apply' ? <LoaderCircle className="spin" /> : <ShieldCheck />}{busy === 'apply' ? '正在备份并应用' : comparison.status === 'exact' ? '无需写入' : '确认应用并保留撤销备份'}</button>
    </div>}
  </section>
}

type ModCenterFilter = 'all' | 'active' | 'inactive' | 'issues' | 'binary' | 'workshop' | 'local'

const modKindLabels: Record<string, string> = {
  lua: 'Lua', 'pz-script': 'PZ Script', 'java-archive': 'JAR', 'jvm-bytecode': 'Class', 'native-binary': '本地二进制',
  xml: 'XML', json: 'JSON', translation: '翻译', map: '地图', asset: '资源', media: '媒体', metadata: '元数据', other: '其他'
}

const hasModCenterIssue = (mod: ModCenterEntry): boolean => (
  mod.flags.duplicateModId || mod.flags.unresolved || mod.flags.incompleteEvidence || mod.dependencies.missingRequired.length > 0 || mod.dependencies.activeIncompatible.length > 0
)

type WorldView = 'mods' | 'analysis' | 'guard' | 'mod-repair'
type WorldLinks = { scope?: string; select(path?: string): void; route(view: WorldView, path?: string): void }

const ModCenterWorkspace = ({ scope, select, route, search }: WorldLinks & { search(id: string): void }): React.JSX.Element => {
  const [snapshot, setSnapshot] = useState<ModCenterSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ModCenterFilter>('all')
  const [selectedId, setSelectedId] = useState('')
  const [plannerContextPath, setPlannerContextPath] = useState('')
  const [editingLoadout, setEditingLoadout] = useState(false)
  const [plannerBusy, setPlannerBusy] = useState<'undo' | null>(null)
  const [plannerMessage, setPlannerMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const detailRef = useRef<HTMLElement>(null)

  const reload = async (contextPath = scope): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const next = await window.vault.loadModCenter(contextPath || undefined)
      setSnapshot(next)
      setSelectedId((current) => next.mods.some((mod) => mod.catalogId === current) ? current : next.mods[0]?.catalogId ?? '')
      const chosen = next.analysisContext?.path ?? (next.analysisContext === undefined ? next.activeContext?.path : undefined)
      setPlannerContextPath(chosen ?? '')
      select(chosen)
    } catch (caught) {
      setSnapshot(null)
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    const timer = window.setTimeout(() => void reload(), 0)
    return () => window.clearTimeout(timer)
  }, [])
  const plannerContexts = useMemo(() => {
    const candidates = [...(snapshot?.saveContexts ?? [snapshot?.activeContext ?? null]), ...(snapshot?.serverContexts ?? [])].filter((context): context is CompatibilityContext => context !== null)
    const seen = new Set<string>()
    return candidates.filter((context) => {
      const key = context.path.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [snapshot])
  const plannerContext = plannerContexts.find((context) => context.path === plannerContextPath) ?? null
  const hasDraft = useMemo(() => snapshot && plannerContext && !editingLoadout && hasModDraft(snapshot, plannerContext), [editingLoadout, snapshot, plannerContext])
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return (snapshot?.mods ?? []).filter((mod) => {
      const matchesQuery = !needle || [mod.name, mod.modId, mod.workshopId, mod.rootPath].some((value) => value?.toLowerCase().includes(needle))
      const active = mod.active
      const matchesFilter = filter === 'all' || (filter === 'active' && active) || (filter === 'inactive' && !active) ||
        (filter === 'issues' && hasModCenterIssue(mod)) || (filter === 'binary' && mod.flags.hasBinaryCode) ||
        (filter === 'workshop' && mod.source === 'Workshop') || (filter === 'local' && mod.source === 'Local')
      return matchesQuery && matchesFilter
    })
  }, [filter, query, snapshot])
  const selected = filtered.find((mod) => mod.catalogId === selectedId) ?? filtered[0] ?? null
  const filterCounts = useMemo<Record<ModCenterFilter, number>>(() => {
    const mods = snapshot?.mods ?? []
    return {
      all: mods.length,
      active: mods.filter((mod) => mod.active).length,
      inactive: mods.filter((mod) => !mod.active).length,
      issues: mods.filter(hasModCenterIssue).length,
      binary: mods.filter((mod) => mod.flags.hasBinaryCode).length,
      workshop: mods.filter((mod) => mod.source === 'Workshop').length,
      local: mods.filter((mod) => mod.source === 'Local').length
    }
  }, [snapshot])
  const activeKinds = selected ? Object.entries(selected.content.kindCounts).filter(([, count]) => count > 0) : []
  const selectedVerdict = selected
    ? selected.dependencies.missingRequired.length || selected.dependencies.activeIncompatible.length || selected.flags.duplicateModId
      ? 'blocker'
      : selected.flags.unresolved || selected.flags.incompleteEvidence
        ? 'warning'
        : 'pass'
    : null

  useEffect(() => {
    detailRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [selected?.catalogId])

  const selectAdjacentMod = (catalogId: string, direction: -1 | 1): void => {
    const currentIndex = filtered.findIndex((mod) => mod.catalogId === catalogId)
    if (currentIndex < 0) return
    const nextIndex = Math.min(filtered.length - 1, Math.max(0, currentIndex + direction))
    const next = filtered[nextIndex]
    if (!next) return
    setSelectedId(next.catalogId)
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-mod-index="${nextIndex}"]`)?.focus())
  }

  const finishLoadout = async (message: string): Promise<void> => {
    setEditingLoadout(false)
    setPlannerMessage({ tone: 'success', text: message })
    await reload(plannerContextPath)
  }
  const undoLoadout = (): void => {
    if (!plannerContext) return
    setPlannerBusy('undo')
    setPlannerMessage(null)
    void window.vault.undoModProfile(undefined, plannerContext.path).then(async (result) => {
      if (result.ok) await finishLoadout(result.message)
      else setPlannerMessage({ tone: 'error', text: result.message })
    }).catch((caught) => setPlannerMessage({ tone: 'error', text: caught instanceof Error ? caught.message : String(caught) })).finally(() => setPlannerBusy(null))
  }

  if (loading && !snapshot) return <><section className="page-heading enter"><div><span className="eyebrow">MOD CENTER · EVIDENCE DATABASE</span><h1>MOD 中心</h1><p>正在按当前游戏版本重建统一数据库。</p></div></section><div className="mod-center-loading"><LoaderCircle className="spin" /><div><b>正在扫描 B42 版本层与有效文件</b><span>会计算内容摘要、依赖关系与二进制证据；不会执行或修改 MOD。</span></div></div></>

  if (error && !snapshot) return <><section className="page-heading enter"><div><span className="eyebrow">MOD CENTER · EVIDENCE DATABASE</span><h1>MOD 中心</h1><p>统一查看当前版本的 MOD 内容和关系。</p></div></section><div className="mod-center-error"><ShieldAlert /><div><b>无法建立 MOD 中心数据库</b><span>{error}</span></div><button className="secondary-button" onClick={() => void reload()}><RefreshCw />重新扫描</button>{scope && <button className="secondary-button" onClick={() => { select(undefined); void reload('') }}>重新发现清单</button>}</div></>

  return <>
    <section className="page-heading mod-center-page-heading enter"><div><span className="eyebrow">MOD CENTER · EVIDENCE DATABASE</span><h1>MOD 中心</h1><p>{snapshot?.sourceLabel} · 游戏 {snapshot?.game.version} · Build {snapshot?.game.buildId}</p></div><div className="mod-center-heading-actions"><button className="secondary-button" disabled={loading || editingLoadout} onClick={() => route('guard', plannerContext?.path)}>启动检查</button><button className="secondary-button" disabled={loading || editingLoadout} onClick={() => route('analysis', plannerContext?.path)}><ShieldCheck />查看兼容性报告</button><button className="secondary-button" disabled={loading || editingLoadout || plannerBusy !== null} onClick={() => void reload()}>{loading ? <LoaderCircle className="spin" /> : <RefreshCw />}{loading ? '正在重建' : '重新建立数据库'}</button></div></section>
    {snapshot && <>
      {editingLoadout && plannerContext ? <ModWorkbench context={plannerContext} snapshot={snapshot}
        search={search} exit={() => setEditingLoadout(false)} applied={finishLoadout} /> : <>
      <section className="mod-center-summary enter delay-1">
        <button type="button" className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}><span>已识别</span><b>{snapshot.summary.discoveredMods}</b><small>{snapshot.summary.workshopProjects} 个 Workshop 项目 · 点击查看全部</small></button>
        <button type="button" className={filter === 'active' ? 'selected' : ''} onClick={() => setFilter('active')}><span>当前启用</span><b>{snapshot.summary.activeMods}</b><small>点击筛选当前上下文</small></button>
        <button type="button" className={`${snapshot.summary.missingDependencies || snapshot.summary.activeIncompatibilities ? 'danger' : ''} ${filter === 'issues' ? 'selected' : ''}`} onClick={() => setFilter('issues')}><span>依赖异常</span><b>{snapshot.summary.missingDependencies + snapshot.summary.activeIncompatibilities}</b><small>缺失 {snapshot.summary.missingDependencies} · 启用互斥 {snapshot.summary.activeIncompatibilities}</small></button>
        <button type="button" className={`${snapshot.summary.duplicateModIds ? 'danger' : ''} ${filter === 'issues' ? 'selected' : ''}`} onClick={() => setFilter('issues')}><span>重复 Mod ID</span><b>{snapshot.summary.duplicateModIds}</b><small>点击查看所有问题项</small></button>
        <button type="button" className={filter === 'binary' ? 'selected' : ''} onClick={() => setFilter('binary')}><span>代码与二进制</span><b>{snapshot.summary.modsWithBinaryCode}</b><small>点击查看 JAR、Class 或本地二进制</small></button>
        <button type="button" className={`${snapshot.completeness === 'complete' ? 'safe' : 'warning'} ${filter === 'issues' ? 'selected' : ''}`} onClick={() => { if (snapshot.completeness !== 'complete') setFilter('issues') }}><span>证据覆盖</span><b>{snapshot.completeness === 'complete' ? '完整' : '不完整'}</b><small>{snapshot.summary.files} 个有效文件</small></button>
      </section>
      <section className="mod-loadout-bar">
        <div className="mod-loadout-copy"><SlidersHorizontal /><div><b>MOD 工作台</b>
          <span>{hasDraft ? '此清单有本地草稿，打开后将核对原清单。' : '左右分栏选择 MOD、拖动排序，实时查看依赖和冲突。'}</span>
        </div></div>
        <label><span>目标上下文</span><select data-scope="mods" value={plannerContextPath} disabled={loading || plannerBusy !== null || !plannerContexts.length} onChange={(event) => {
          setPlannerMessage(null); setSnapshot(null)
          select(event.target.value); void reload(event.target.value)
        }}>{!plannerContextPath && plannerContexts.length > 0 && <option value="" disabled>请选择要分析的清单</option>}{plannerContexts.length ? plannerContexts.map((context) => <option value={context.path} key={context.path}>{contextLabel(context)}</option>) : <option value="">没有明确上下文</option>}</select></label>
        <div className="mod-loadout-actions">
          <button className="secondary-button" disabled={!plannerContext || loading || plannerBusy !== null} onClick={undoLoadout}>{plannerBusy === 'undo' ? <LoaderCircle className="spin" /> : <RefreshCw />}撤销上次清单变更</button>
          <button className="tool-action primary" disabled={!plannerContext || loading || plannerBusy !== null} onClick={() => { setPlannerMessage(null); setEditingLoadout(true) }}><SlidersHorizontal />{hasDraft ? '继续编辑草稿' : '编辑启用清单'}</button>
        </div>
      </section>
      {plannerMessage && <div className={`profile-message ${plannerMessage.tone}`}>{plannerMessage.tone === 'success' ? <CheckCircle2 /> : <CircleAlert />}<span>{plannerMessage.text}</span></div>}
      <section className="mod-center-layout enter delay-2">
        <div className="mod-center-index">
          <div className="mod-center-controls"><label><Search /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、Mod ID、Workshop ID 或路径" />{query && <button className="mod-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}><X /></button>}</label><div className="mod-center-filters">{([
            ['all', '全部'], ['active', '启用'], ['inactive', '未启用'], ['issues', '有问题'], ['binary', '含代码'], ['workshop', 'Workshop'], ['local', '本地']
          ] as Array<[ModCenterFilter, string]>).map(([id, label]) => <button className={filter === id ? 'active' : ''} aria-pressed={filter === id} key={id} onClick={() => setFilter(id)}><span>{label}</span><b>{filterCounts[id]}</b></button>)}</div></div>
          <div className="mod-center-result-count"><span>显示 {filtered.length} / {snapshot.mods.length} 个 MOD</span><small>↑ ↓ 选择 · Enter 查看</small></div>
          <div className="mod-center-list">{filtered.map((mod, index) => <article className={`mod-center-row ${selected?.catalogId === mod.catalogId ? 'selected' : ''}`} data-mod-index={index} key={mod.catalogId} role="button" tabIndex={selected?.catalogId === mod.catalogId ? 0 : -1} aria-current={selected?.catalogId === mod.catalogId ? 'true' : undefined} onClick={() => setSelectedId(mod.catalogId)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(mod.catalogId) } else if (event.key === 'ArrowDown') { event.preventDefault(); selectAdjacentMod(mod.catalogId, 1) } else if (event.key === 'ArrowUp') { event.preventDefault(); selectAdjacentMod(mod.catalogId, -1) } }}><span className={`mod-center-state ${mod.active ? 'active' : ''}`} /><div><b>{mod.name}</b><code>{mod.modId ?? '未声明 Mod ID'}</code><small>{mod.source === 'Workshop' ? `Workshop ${mod.workshopId ?? '未知'}` : '本地 MOD'} · {mod.content.totalFiles} 文件</small></div><span className="mod-center-flags">{mod.dependencies.missingRequired.length > 0 && <i className="danger">缺依赖</i>}{mod.dependencies.activeIncompatible.length > 0 && <i className="danger">启用互斥</i>}{mod.flags.duplicateModId && <i className="danger">重复 ID</i>}{mod.flags.unresolved && <i>{mod.version.resolutionIssue ? '不适用' : '待核对'}</i>}{mod.flags.hasBinaryCode && <i className="code">代码</i>}</span></article>)}{!filtered.length && <div className="mod-center-no-results"><Search /><b>没有符合条件的 MOD</b><span>调整搜索内容或筛选条件。</span><button className="secondary-button" onClick={() => { setQuery(''); setFilter('all') }}>清除筛选</button></div>}</div>
        </div>
        <aside className="mod-center-detail" ref={detailRef}>{selected ? <>
          <header><div><span className="eyebrow">MOD EVIDENCE</span><h2>{selected.name}</h2><p>{selected.modId ?? '未声明 Mod ID'}</p></div><span className={`mod-detail-active ${selected.active ? 'active' : ''}`}>{selected.active ? '当前启用' : '当前未启用'}</span></header>
          <div className={`mod-detail-verdict ${selectedVerdict}`}><span>{selectedVerdict === 'pass' ? <CheckCircle2 /> : selectedVerdict === 'blocker' ? <ShieldAlert /> : <CircleAlert />}</span><div><b>{selectedVerdict === 'pass' ? '当前静态证据未发现明确问题' : selectedVerdict === 'blocker' ? '存在需要先处理的明确问题' : '部分证据需要进一步核对'}</b><small>{selectedVerdict === 'pass' ? '仍需结合完整组合的兼容性报告判断。' : selectedVerdict === 'blocker' ? '查看下方红色证据，修复后重新建立数据库。' : '这不是失败结论，请结合提示与运行日志验证。'}</small></div></div>
          <div className="mod-evidence-map"><div className={selected.version.resolutionIssue ? 'warning' : 'pass'}><span>版本层</span><b>{selected.version.resolutionIssue ? '不适用' : selected.version.selected ?? (selected.version.hasCommon ? 'common' : '根目录')}</b></div><div className={selected.dependencies.missingRequired.length || selected.dependencies.activeIncompatible.length ? 'blocker' : 'pass'}><span>依赖关系</span><b>{selected.dependencies.missingRequired.length + selected.dependencies.activeIncompatible.length ? `${selected.dependencies.missingRequired.length + selected.dependencies.activeIncompatible.length} 项异常` : '已解析'}</b></div><div className={selected.flags.hasBinaryCode ? 'info' : 'pass'}><span>可执行代码</span><b>{selected.flags.hasBinaryCode ? `${selected.content.jars} JAR · ${selected.content.nativeBinaries} Native` : '未发现'}</b></div><div className={selected.flags.incompleteEvidence ? 'warning' : 'pass'}><span>文件证据</span><b>{selected.flags.incompleteEvidence ? '不完整' : `${selected.content.totalFiles} 项`}</b></div></div>
          {(hasModCenterIssue(selected) || selected.flags.hasBinaryCode) && <div className="mod-detail-alerts">{selected.dependencies.missingRequired.length > 0 && <div className="danger"><ShieldAlert /><span><b>缺少必需依赖</b><small>{selected.dependencies.missingRequired.join('、')}</small></span></div>}{selected.dependencies.activeIncompatible.length > 0 && <div className="danger"><ShieldAlert /><span><b>声明的互斥 MOD 当前同时启用</b><small>{selected.dependencies.activeIncompatible.join('、')}</small></span></div>}{selected.flags.duplicateModId && <div className="danger"><CircleAlert /><span><b>Mod ID 存在重复来源</b><small>兼容性报告会列出所有实际目录。</small></span></div>}{selected.flags.unresolved && <div><CircleAlert /><span><b>{selected.version.resolutionIssue ? '此来源不适用于当前版本' : '来源需要核对'}</b><small>{selected.version.resolutionIssue ?? selected.version.sourceUncertainty ?? '没有可用 Mod ID。'}</small></span></div>}{selected.flags.incompleteEvidence && <div><CircleAlert /><span><b>内容证据不完整</b><small>{selected.content.unreadable} 项不可读，{selected.content.skippedLinks} 个目录链接被跳过。</small></span></div>}{selected.flags.hasBinaryCode && <div className="code"><FileCode2 /><span><b>包含可执行代码证据</b><small>JAR {selected.content.jars} · Class {selected.content.classes} · 本地二进制 {selected.content.nativeBinaries}；这里只登记，不执行。</small></span></div>}</div>}
          <section className="mod-detail-section"><h3>B42 版本解析</h3><dl><div><dt>目标游戏</dt><dd>{selected.version.target}</dd></div><div><dt>选中变体</dt><dd>{selected.version.selected ?? '未解析'}</dd></div><div><dt>可见变体</dt><dd>{selected.version.variants.join('、') || '仅 common'}</dd></div><div><dt>生效层</dt><dd>{selected.version.layers.length}</dd></div></dl><div className="mod-layer-list">{selected.version.layers.map((layer, index) => <span key={layer}><i>{index + 1}</i><code>{layer}</code></span>)}</div></section>
          <section className="mod-detail-section"><h3><GitBranch />依赖与顺序</h3><div className="mod-relations"><div><span>必需依赖</span><p>{selected.dependencies.require.join('、') || '无'}</p></div><div><span>依赖此 MOD</span><p>{selected.dependencies.requiredBy.map((mod) => mod.modId ?? mod.name).join('、') || '无'}</p></div><div><span>互斥项</span><p>{selected.dependencies.incompatible.join('、') || '无'}{selected.dependencies.activeIncompatible.length ? `（当前同时启用：${selected.dependencies.activeIncompatible.join('、')}）` : ''}</p></div><div><span>应后加载</span><p>{selected.dependencies.loadAfter.join('、') || '无'}</p></div><div><span>应前加载</span><p>{selected.dependencies.loadBefore.join('、') || '无'}</p></div></div></section>
          {selected.content.javaArchives.length > 0 && <section className="mod-detail-section"><h3><FileCode2 />Java / JAR 静态证据</h3><div className="mod-java-list">{selected.content.javaArchives.map((archive) => <article className={archive.completeness === 'partial' ? 'partial' : ''} key={archive.relativePath}><header><code>{archive.relativePath}</code><i>{archive.completeness === 'complete' ? '已完整解析' : '证据不完整'}</i></header><div><span><b>{archive.classes}</b> Class</span><span>{javaRangeLabel(archive.minimumClassMajor, archive.maximumClassMajor, archive.multiRelease)}</span><span><b>{archive.projectZomboidReferences}</b> 个 PZ API 引用</span><span><b>{archive.nativeMethods}</b> 个 native 方法</span></div>{archive.mixinFrameworks.length > 0 && <p>Mixin：{archive.mixinFrameworks.join('、')} · 静态目标 {archive.mixinTargets.length} 个</p>}{archive.errors.length > 0 && <p className="danger">{archive.errors.join('；')}</p>}</article>)}</div>{selected.content.duplicateJavaClasses > 0 && <div className="mod-java-duplicate"><CircleAlert />此 MOD 有 {selected.content.duplicateJavaClasses} 个类名也由其他 MOD 提供，详细哈希证据见兼容性报告。</div>}</section>}
          <section className="mod-detail-section"><h3>有效文件</h3><div className="mod-content-facts"><div><span>文件</span><b>{selected.content.totalFiles}</b></div><div><span>大小</span><b>{formatBytes(selected.content.totalBytes)}</b></div><div><span>层覆盖</span><b>{selected.content.layerOverrides}</b></div></div><div className="mod-kind-grid">{activeKinds.map(([kind, count]) => <span key={kind}><b>{count}</b>{modKindLabels[kind] ?? kind}</span>)}</div></section>
          <section className="mod-detail-section technical"><h3>技术证据</h3><div><span>内容 SHA-256</span><code>{selected.content.contentDigest}</code></div><div><span>实际目录</span><code>{selected.rootPath}</code></div><button className="secondary-button" onClick={() => void window.vault.openPath(selected.rootPath)}><FolderOpen />打开 MOD 目录</button></section>
        </> : <div className="mod-center-no-selection"><Database /><b>选择一个 MOD</b><span>这里会显示版本层、依赖和文件证据。</span></div>}</aside>
      </section>
      <section className="mod-center-footnote"><ShieldCheck /><span><b>默认只读</b>搜索和查看不会修改或执行 MOD；只有在工作台中生成预览并再次确认，才会备份后更新所选存档或服务器清单。</span><code>{snapshot.catalogDigest}</code></section>
      </>}
    </>}
  </>
}

export const App = (): React.JSX.Element => {
  const [snapshot, setSnapshot] = useState<LauncherSnapshot | null>(null)
  const [versions, setVersions] = useState<FreezeVersionSummary[]>([])
  const [versionQuery, searchVersions] = useState('')
  const [versionFilter, filterVersions] = useState('all')
  const [versionPage, setVersionPage] = useState(0)
  const clearVersionSearch = () => { searchVersions(''); filterVersions('all'); setVersionPage(0) }
  const [busyAction, setBusyAction] = useState<LauncherAction | null>(null)
  const [switchingId, setSwitchingVersion] = useState<string | null>(null)
  const [lastResult, setLastResult] = useState<ActionResult | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const previewMode = import.meta.env.DEV ? new URLSearchParams(window.location.search) : null
  const previewView = previewMode?.get('view')
  const [workshopId, setWorkshopId] = useState<string>()
  const [missingMod, setMissingMod] = useState('')
  const [activeView, setActiveView] = useState<AppView>(['tasks', 'downloads', 'guard', 'sessions', 'mods', 'versions', 'maintenance', 'help', 'settings', 'zombiebuddy'].includes(previewView ?? '') ? previewView as AppView : 'console')
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [commandQuery, setCommandQuery] = useState('')
  const temporaryPreferences = useSyncExternalStore(settingsStore.subscribe, settingsStore.limited)
  const appearance = useAppearance()
  const { motionEnabled } = appearance
  const [maintenanceSection, setMaintenanceSection] = useState<Utility>('version-control')
  const tasks = useTaskFeed(activeView === 'tasks' || (activeView === 'maintenance' && ['saves', 'care'].includes(maintenanceSection)))
  const activeJobs = tasks.jobs.filter(isOngoing)
  const currentMigration = activeJobs.find(job => job.kind === 'migration')
  const [quickStart, setQuickStart] = useState(() => settingsStore.getItem('pz-quick-start') === 'true')
  const [quickRequested, requestQuick] = useState(false)
  const updates = useUpdates()
  const [overlay, setOverlay] = useState(() => settingsStore.getItem('vault-game-overlay') === 'true')
  const [secondary, setSecondary] = useState(() => settingsStore.getItem('vault-overlay-secondary') === 'true')
  useEffect(() => {
    void window.vault.overlay.configure(overlay, secondary).catch(() => setNotice({ kind: 'error', text: '无法设置游戏浮窗。' }))
  }, [overlay, secondary])
  useEffect(() => {
    if (updates.release?.ready && updates.automatic) setNotice({ kind: 'success', text: '新版启动器校验通过，请在设置中查看。' })
  }, [updates.release?.ready, updates.automatic])
  const previewHelpTopic = previewMode?.get('helpTopic') as HelpTopicId | null
  const [activeHelpTopic, setActiveHelpTopic] = useState<HelpTopicId | null>(() => helpTutorials.some((topic) => topic.id === previewHelpTopic) ? previewHelpTopic : null)
  const helpScrollRef = useRef<HTMLDivElement>(null)
  const helpDialogRef = useRef<HTMLElement>(null)
  const commandDialogRef = useRef<HTMLElement>(null)
  const mainContentRef = useRef<HTMLElement>(null)
  const detailDrawerRef = useRef<HTMLElement>(null)
  const modsDrawerRef = useRef<HTMLElement>(null)
  const onboardingDialogRef = useRef<HTMLElement>(null)
  const [isDrawerOpen, setDrawerOpen] = useState(previewMode?.get('drawer') === 'open')
  const [detailSelection, setDetailSelection] = useState<VersionDetailSelection | null>(null)
  const [isModsDrawerOpen, setModsDrawerOpen] = useState(previewMode?.get('mods') === 'open')
  const [currentMods, setCurrentMods] = useState<ModSummary[]>([])
  const modTotals = useMemo(() => countModInventory(currentMods), [currentMods])
  const [modsLoading, setModsLoading] = useState(false)
  const [analysisMode, setAnalysisMode] = useState<'integrity' | 'compatibility'>('integrity')
  const [integrityReport, setIntegrityReport] = useState<IntegrityReport | null>(null)
  const [integrityLoading, setIntegrityLoading] = useState(false)
  const [compatibilityReport, setCompatibilityReport] = useState<CompatibilityReport | null>(null)
  const [compatibilityLoading, setCompatibilityLoading] = useState(false)
  const [showAnalysisResponsibilities, setShowAnalysisResponsibilities] = useState(false)
  const [isTerminalOpen, setTerminalOpen] = useState(previewMode?.get('terminal') === 'open')
  const [showTerminal, setShowTerminal] = useState(() => previewMode?.get('terminal') === 'open' || (settingsStore.getItem('pz-vault-show-terminal') ?? settingsStore.getItem('pz-vault-show-recent-activity')) === 'true')
  const [showVersionRadar, setShowVersionRadar] = useState(() => previewMode?.get('versionView') === 'radar' || settingsStore.getItem('pz-vault-version-registry-view') === 'radar')
  const [steam, setSteam] = useState<SteamInstallation | null>(null)
  const [shareSource, setShareSource] = useState<{ target: string; server?: string }>()
  const [migrationMode, setMigrationMode] = useState<MigrationMode>('SafeCopy')
  const [migrationSourceType, setMigrationSourceType] = useState<MigrationSourceType>('Steam')
  const [migrationSourceId, setMigrationSourceId] = useState('')
  const [migrationLabel, setMigrationLabel] = useState('')
  const [migrationPreview, setMigrationPreview] = useState<MigrationPreview | null>(null)
  const [choosingRoot, setChoosingRoot] = useState(false)
  const [migrationBusy, setMigrationBusy] = useState(false)
  const [versionImportBusy, setVersionImportBusy] = useState(false)
  const [shareBusy, setShareBusy] = useState<'create' | 'inspect' | 'install' | null>(null)
  const [shareInspection, setShareInspection] = useState<SharePackageInspection | null>(null)
  const [saveProtection, setSaveProtection] = useState(() => settingsStore.getItem('pz-vault-save-protection') === 'true')
  const [showWelcome, setShowWelcome] = useState(() => previewMode?.get('onboarding') === 'open' ||
    (!import.meta.env.DEV && settingsStore.getItem('pz-vault-save-onboarding-seen') !== 'true'))
  const [environmentError, setEnvironmentError] = useState('')
  const [openBackup, requestBackup] = useState(false)
  const isHelpOpen = Boolean(activeHelpTopic)
  const hasBlockingModal = showWelcome || isHelpOpen || isModsDrawerOpen || isDrawerOpen || commandPaletteOpen

  const environmentSerial = useRef(0)
  const refresh = useCallback(async () => {
    const serial = ++environmentSerial.current
    const [nextSnapshot, nextVersions, nextSteam] = await Promise.all([window.vault.getSnapshot(), window.vault.listVersions(), window.vault.detectSteam()])
    if (serial !== environmentSerial.current) return
    setSnapshot(nextSnapshot)
    setVersions(nextVersions)
    setSteam(nextSteam)
    setEnvironmentError('')
  }, [])

  const loadEnvironment = useCallback(async () => {
    try { await refresh() }
    catch (error) {
      setEnvironmentError(error instanceof Error && /登记无法解析|版本库设置无法解析|version-registry|launcher-settings/.test(error.message)
        ? '已停止更新登记。请保留原文件、检查权限和备份，再重新检测。' + error.message
        : '环境读取失败。请确认磁盘和版本库可以访问，再重新检测。')
    }
  }, [refresh])
  useEffect(() => { void loadEnvironment() }, [loadEnvironment])
  useEffect(() => { if (activeView !== 'console') requestBackup(false) }, [activeView])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 3800)
    return () => window.clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (activeHelpTopic) helpScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' })
  }, [activeHelpTopic])
  useEffect(() => {
    mainContentRef.current?.scrollTo({ top: 0, behavior: motionEnabled ? 'smooth' : 'auto' })
  }, [activeView])
  useEffect(() => {
    const modal = showWelcome
      ? onboardingDialogRef.current
      : isHelpOpen
        ? helpDialogRef.current
        : isModsDrawerOpen
          ? modsDrawerRef.current
          : isDrawerOpen
            ? detailDrawerRef.current
            : commandPaletteOpen
              ? commandDialogRef.current
            : null
    if (!modal) return
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusFrame = window.requestAnimationFrame(() => (modal.querySelector<HTMLElement>('[data-autofocus]') ?? modal).focus({ preventScroll: true }))
    const trapFocus = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return
      const focusable = [...modal.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter((element) => !element.hasAttribute('inert') && element.getAttribute('aria-hidden') !== 'true')
      if (!focusable.length) {
        event.preventDefault()
        modal.focus({ preventScroll: true })
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
        event.preventDefault()
        first.focus()
      }
    }
    modal.addEventListener('keydown', trapFocus)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      modal.removeEventListener('keydown', trapFocus)
      returnFocus?.focus({ preventScroll: true })
    }
  }, [showWelcome, isHelpOpen, isModsDrawerOpen, isDrawerOpen, commandPaletteOpen])
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (document.querySelector('.command-palette')) {
          setCommandPaletteOpen(false)
          setCommandQuery('')
          return
        }
        if (hasBlockingModal || document.querySelector('dialog[open]')) return
        setCommandPaletteOpen(true)
        setCommandQuery('')
        return
      }
      if (event.key === 'Escape') {
        setDrawerOpen(false)
        setDetailSelection(null)
        setModsDrawerOpen(false)
        setTerminalOpen(false)
        setActiveHelpTopic(null)
        setShowAnalysisResponsibilities(false)
        setCommandPaletteOpen(false)
        setCommandQuery('')
      }
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [hasBlockingModal])
  const [preflightRound, renewPreflight] = useState(0)
  useEffect(() => {
    if (!migrationPreview?.confirmationToken) return
    const timer = window.setTimeout(() => {
      setMigrationPreview(null)
      renewPreflight(round => round + 1)
      setNotice({ kind: 'success', text: '迁移预览即将过期，正在重新检查。请按新结果确认。' })
    }, 9 * 60_000)
    return () => window.clearTimeout(timer)
  }, [migrationPreview])
  const showingMigration = activeView === 'maintenance' && maintenanceSection === 'version-control'
  useLayoutEffect(() => {
    if (!showingMigration || choosingRoot || migrationBusy || !snapshot?.managerRoot) {
      setMigrationPreview(null)
      return
    }
    const request = { sourceType: migrationSourceType, sourceId: migrationSourceType === 'Frozen' ? migrationSourceId : undefined, mode: migrationMode, label: migrationLabel || undefined, protectSaves: saveProtection }
    let active = true
    setMigrationPreview(null)
    const timer = setTimeout(() => {
      void window.vault.previewMigration(request).then((preview) => { if (active) setMigrationPreview(preview) }).catch(error => {
        if (active) setMigrationPreview({ mode: migrationMode, canRun: false, sourceLabel: '', sourcePath: null, targetPath: null, warnings: [String(error)], steps: [] })
      })
    }, 180)
    return () => { active = false; clearTimeout(timer) }
  }, [preflightRound, showingMigration, choosingRoot, migrationBusy, snapshot?.managerRoot, migrationSourceType, migrationSourceId, migrationMode, migrationLabel, saveProtection, versions])

  const chooseRoot = async (): Promise<void> => {
    if (choosingRoot || migrationBusy) return
    setChoosingRoot(true)
    setMigrationPreview(null)
    ++environmentSerial.current
    try {
      const next = await window.vault.chooseManagerRoot()
      await refresh()
      if (next.managerRoot && next.managerRoot !== snapshot?.managerRoot) {
        setNotice({ kind: 'success', text: '已更新迁移目标。请重新核对目标目录和空间。' })
      }
    } catch (error) {
      await loadEnvironment()
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '未能设置管理目录，请重新检测。' })
    } finally { setChoosingRoot(false) }
  }

  const importExternalVersion = async (): Promise<void> => {
    setVersionImportBusy(true)
    try {
      const result = await window.vault.importVersion()
      if (result.canceled) return
      setVersions(await window.vault.listVersions())
      setNotice({ kind: result.imported ? 'success' : 'error', text: result.message })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '外部版本导入失败。' })
    } finally {
      setVersionImportBusy(false)
    }
  }

  const createShareManifest = async (): Promise<void> => {
    setShareBusy('create')
    try {
      const result = await window.vault.createSharePackage()
      if (result.canceled) return
      setNotice({ kind: result.ok ? 'success' : 'error', text: result.message })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '共享清单制作失败。' })
    } finally {
      setShareBusy(null)
    }
  }

  const inspectSharedManifest = async (): Promise<void> => {
    setShareBusy('inspect')
    try {
      const result = await window.vault.inspectSharePackage()
      if (result.canceled) return
      setShareInspection(result)
      setNotice({ kind: result.valid ? 'success' : 'error', text: result.message })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '共享包验证失败。' })
    } finally {
      setShareBusy(null)
    }
  }

  const installSharedManifest = async (): Promise<void> => {
    if (!shareInspection?.filePath) return
    setShareBusy('install')
    try {
      const result = await window.vault.installSharePackage(shareInspection.filePath)
      setNotice({ kind: result.ok ? 'success' : 'error', text: result.message })
      if (result.installedRoot) {
        await refresh()
        setIntegrityReport(null)
        setCompatibilityReport(null)
      }
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '共享版本安装失败。' })
    } finally {
      setShareBusy(null)
    }
  }

  const activateVersion = async (versionId: string): Promise<void> => {
    setSwitchingVersion(versionId)
    try {
      const next = await window.vault.activateVersion(versionId)
      setIntegrityReport(null)
      setCompatibilityReport(null)
      setSnapshot(next)
      setVersions(await window.vault.listVersions())
      const selected = versions.find((version) => version.id === versionId)
      setNotice({ kind: 'success', text: `已切换到“${selected?.name ?? versionId}”` })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '版本切换失败。' })
    } finally {
      setSwitchingVersion(null)
    }
  }

  const activateSteam = async (): Promise<void> => {
    setSwitchingVersion('steam-original')
    try {
      const next = await window.vault.activateSteam()
      setIntegrityReport(null)
      setCompatibilityReport(null)
      setSnapshot(next)
      setVersions(await window.vault.listVersions())
      setNotice({ kind: 'success', text: '已将“Steam 原版”设为当前版本' })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'Steam 原版切换失败。' })
    } finally {
      setSwitchingVersion(null)
    }
  }

  const toggleTerminal = (): void => {
    const next = !showTerminal
    setShowTerminal(next)
    if (!next) {
      setTerminalOpen(false)
    }
    settingsStore.setItem('pz-vault-show-terminal', String(next))
  }

  const toggleVersionRadar = (): void => {
    const next = !showVersionRadar
    setShowVersionRadar(next)
    settingsStore.setItem('pz-vault-version-registry-view', next ? 'radar' : 'list')
  }

  const updateSaveProtection = (enabled: boolean): void => {
    setSaveProtection(enabled)
    settingsStore.setItem('pz-vault-save-protection', String(enabled))
    settingsStore.setItem('pz-vault-save-onboarding-seen', 'true')
    setShowWelcome(false)
  }

  const migrateVersion = async (): Promise<void> => {
    if (!migrationPreview?.canRun || !migrationPreview.confirmationToken || choosingRoot || migrationBusy) return
    setMigrationPreview(null)
    const action: LauncherAction = migrationMode === 'Deduplicate' ? 'MigrateDedup' : migrationMode === 'SafeCopy' ? 'MigrateSafe' : 'MigrateFast'
    setMigrationBusy(true)
    setBusyAction(action)
    setLastResult(null)
    setTerminalOpen(false)
    setActiveView('tasks')
    try {
      const result = await window.vault.executeMigration({ confirmationToken: migrationPreview.confirmationToken, sourceType: migrationSourceType, sourceId: migrationSourceType === 'Frozen' ? migrationSourceId : undefined, mode: migrationMode, label: migrationLabel || undefined, protectSaves: saveProtection })
      setLastResult(result)
      setNotice({ kind: result.ok ? 'success' : 'error', text: result.message })
      if (result.ok) {
        setIntegrityReport(null)
        setCompatibilityReport(null)
      }
      await refresh()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '迁移执行失败。' })
    } finally {
      setBusyAction(null)
      void tasks.refresh()
      setMigrationBusy(false)
    }
  }

  const openGuard = () => {
    setResume(undefined)
    setDrawerOpen(false)
    setModsDrawerOpen(false)
    setTerminalOpen(false)
    setDetailSelection(null)
    requestQuick(quickStart)
    setActiveView('guard')
  }

  const [chosenWorld, setChosenWorld] = useState<ChosenWorld>()
  const [resume, setResume] = useState<WorldRef>()
  const openWorldSerial = useRef(0)
  useLayoutEffect(() => () => { openWorldSerial.current++ }, [activeView])
  useEffect(() => { if (activeView !== 'guard') setResume(undefined) }, [activeView])
  const analysisSerial = useRef(0)
  const runCompatibilityAnalysis = async (path = worldPath): Promise<void> => {
    const serial = ++analysisSerial.current
    setAnalysisMode('compatibility')
    setCompatibilityLoading(true)
    setCompatibilityReport(null)
    try {
      const report = await window.vault.analyzeCompatibility(path || undefined)
      if (serial !== analysisSerial.current) return
      selectWorld(report.analysisContext?.path)
      setCompatibilityReport(report)
      setNotice({ kind: report.verdict === 'blocker' ? 'error' : 'success', text: report.verdict === 'blocker' ? `兼容性分析完成：发现 ${report.summary.blockers} 个阻断项` : '兼容性分析完成' })
      await refresh()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '兼容性分析失败。' })
    } finally {
      if (serial === analysisSerial.current) setCompatibilityLoading(false)
    }
  }

  const runIntegrityAnalysis = async (): Promise<void> => {
    setAnalysisMode('integrity')
    setIntegrityLoading(true)
    setBusyAction('Verify')
    setLastResult(null)
    if (showTerminal) setTerminalOpen(true)
    try {
      const report = await window.vault.analyzeIntegrity()
      setIntegrityReport(report)
      const ok = report.verdict === 'pass'
      setLastResult({ ok, action: 'Verify', message: ok ? '完整性分析通过。' : report.verdict === 'unknown' ? '完整性分析等待外部验证。' : '完整性分析发现阻断项。', output: report.rawOutput, finishedAt: report.generatedAt })
      setNotice({ kind: ok ? 'success' : report.verdict === 'unknown' ? 'success' : 'error', text: ok ? '完整性分析完成：内容与登记基线一致' : report.verdict === 'unknown' ? '已提交验证，当前结论为待验证' : `完整性分析完成：发现 ${report.summary.findings} 个结论项` })
      await refresh()
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '完整性分析失败。' })
    } finally {
      setBusyAction(null)
      setIntegrityLoading(false)
    }
  }

  const openEnvironment = (): void => {
    if (!snapshot) return
    setModsDrawerOpen(false)
    setDetailSelection(snapshot.activeSource === 'Steam' ? { kind: 'Steam' } : activeVersion ? { kind: 'Frozen', id: activeVersion.id } : null)
    setDrawerOpen(true)
  }


  const openVersionDetails = (selection: VersionDetailSelection): void => {
    setModsDrawerOpen(false)
    setDetailSelection(selection)
    setDrawerOpen(true)
  }

  const status = useMemo(() => {
    if (snapshot?.activeSource === 'Steam') return steam?.detected ? { text: 'Steam 原版就绪', tone: 'success' } : { text: 'Steam 原版不可用', tone: 'danger' }
    if (!snapshot?.isConfigured) return { text: '等待连接', tone: 'neutral' }
    if (!snapshot.isHealthy) return { text: '需要处理', tone: 'danger' }
    return { text: '隔离环境就绪', tone: 'success' }
  }, [snapshot, steam])
  const isBusy = busyAction !== null
  const terminalAction = busyAction ?? lastResult?.action ?? null
  const terminalPlan = terminalAction ? actionPlans[terminalAction] : []
  const versionNeedle = versionQuery.trim().toLowerCase()
  const matches = useMemo(() => versions.filter(v => {
    if (versionFilter === 'Managed' || versionFilter === 'External') {
      if ((v.origin ?? 'Managed') !== versionFilter) return false
    } else if (versionFilter === 'unavailable' ? v.isHealthy : versionFilter !== 'all') return false
    return !versionNeedle || [v.name, v.version, v.buildId, v.freezeRoot].some(value => value?.toLowerCase().includes(versionNeedle))
  }), [versions, versionFilter, versionNeedle])
  const includeSteam = (versionFilter === 'all' || versionFilter === 'Steam' || (versionFilter === 'unavailable' && !steam?.detected))
    && (!versionNeedle || ['steam 原版', steam?.version, steam?.buildId].some(value => value?.toLowerCase().includes(versionNeedle)))
  const versionTotal = matches.length + Number(includeSteam && (!showVersionRadar || steam?.detected))
  const pageSize = 60
  const lastPage = Math.max(0, Math.ceil(matches.length / pageSize) - 1)
  const page = Math.min(versionPage, lastPage)
  const listed = useMemo(() => matches.slice(page * pageSize, (page + 1) * pageSize), [matches, page])
  const activeVersion = versions.find((version) => version.isActive)
  const legacyVersionName = snapshot?.config?.FreezeRoot?.split(/[\\/]/).filter(Boolean).pop()
  const currentDisplayName = snapshot?.activeSource === 'Steam' ? 'Steam 原版' : activeVersion?.name ?? snapshot?.config?.DisplayName ?? legacyVersionName ?? '尚未选择版本'
  const isSteamCurrent = snapshot?.activeSource === 'Steam'
  const effectiveDetailSelection = detailSelection ?? (isSteamCurrent ? { kind: 'Steam' as const } : activeVersion ? { kind: 'Frozen' as const, id: activeVersion.id } : null)
  const detailIsSteam = effectiveDetailSelection?.kind === 'Steam'
  const detailFrozen = effectiveDetailSelection?.kind === 'Frozen' ? versions.find((version) => version.id === effectiveDetailSelection.id) : null
  const detailIsCurrent = detailIsSteam ? isSteamCurrent : Boolean(detailFrozen?.isActive)
  const detailHealthy = detailIsSteam ? Boolean(steam?.detected) : Boolean(detailFrozen?.isHealthy)
  const detailName = detailIsSteam ? 'Steam 原版' : detailFrozen?.name ?? '版本未知'
  const detailTechnicalVersion = detailIsSteam ? steam?.version : detailFrozen?.version
  const detailBuildId = detailIsSteam ? steam?.buildId : detailFrozen?.buildId
  const detailRoot = detailIsSteam ? steam?.gamePath : detailFrozen?.freezeRoot
  const detailQuarantined = detailFrozen?.shareInstallStatus === 'Quarantined'
  const detailHealthTitle = detailQuarantined ? '共享版本已隔离' : detailHealthy ? '版本检查通过' : '版本不可用'
  const detailHealthText = detailQuarantined
    ? '安装后的游戏或 MOD 指纹与共享清单不一致，管理器已禁止切换和启动。'
    : detailIsSteam
      ? steam?.issue ?? 'Steam 原版、Workshop 与用户目录已识别。'
      : detailHealthy ? '游戏、缓存和版本路径均可访问。' : '该冻结版本缺少必要的游戏、缓存目录或基础依赖。'
  const detailBuildKind = detailIsSteam ? 'STEAM MANAGED' : detailFrozen?.storageMode === 'Deduplicated' ? '去重冻结版' : detailFrozen?.shareInstallStatus === 'Verified' ? 'VERIFIED SHARE BUILD' : detailQuarantined ? 'QUARANTINED SHARE BUILD' : 'FROZEN BUILD'
  const openCurrentVersionPath = (): void => {
    if (detailRoot) void window.vault.openPath(detailRoot)
  }
  const openSaveCenter = () => {
    setMaintenanceSection('saves')
    setActiveView('maintenance')
  }
  const workspaceTarget = isSteamCurrent ? 'Steam' : snapshot?.config?.FreezeRoot ?? ''
  const activeWorld = chosenWorld?.target === workspaceTarget ? chosenWorld : undefined
  const worldPath = activeWorld?.path
  const selectWorld = (path?: string, saveId?: string) => {
    if (worldPath !== path) setResume(undefined)
    if (worldPath !== path) setCompatibilityReport(null)
    setChosenWorld(previous => chooseContext(previous, workspaceTarget, path, saveId))
  }
  const routeWorld = (view: WorldView, path?: string) => {
    selectWorld(path)
    if (view === 'mod-repair') {
      requestQuick(false)
      setMaintenanceSection('mod-repair')
      navigateTo('maintenance')
    } else if (view === 'analysis') {
      setMaintenanceSection('integrity')
      navigateTo('maintenance')
      void runCompatibilityAnalysis(path ?? '')
    } else {
      requestQuick(false)
      navigateTo(view)
    }
  }
  useEffect(() => {
    analysisSerial.current++
    setCompatibilityLoading(false)
    setCompatibilityReport(null)
    setChosenWorld(current => current?.target === workspaceTarget ? current : undefined)
  }, [workspaceTarget])
  const refreshPreservation = async () => {
    setIntegrityReport(null)
    setCompatibilityReport(null)
    setMigrationPreview(null)
    setModsDrawerOpen(false)
    await refresh()
  }

  const openWorld = async ({ key, revision }: WorldRow, action: WorldAction) => {
    const serial = ++openWorldSerial.current
    const ref = { key, revision }
    const continuing = action === 'continue' || action === 'trial'
    const selected = await window.vault.worlds.prepare(ref, continuing ? 'continue' : action === 'saves' ? 'saves' : 'review')
    if (serial !== openWorldSerial.current) { await refresh(); return }
    await refreshPreservation()
    if (serial !== openWorldSerial.current) return
    if ((action !== 'saves' && !selected.contextPath) || (continuing && !selected.canContinue)) {
      throw new Error('选定世界已不可用，请刷新并重新选择。')
    }
    if (action === 'saves' && !selected.saveId && !selected.contextPath) throw new Error('未能确认存档身份，请刷新世界库。')
    setChosenWorld({ target: selected.target, path: selected.contextPath ?? undefined, saveId: selected.saveId })
    if (action === 'saves') return openSaveCenter()
    setResume(continuing ? ref : undefined)
    requestQuick(action === 'continue' && !selected.copy && quickStart)
    if (action === 'repair') {
      setMaintenanceSection('mod-repair')
      return navigateTo('maintenance')
    }
    if (action === 'mods') return navigateTo('mods')
    navigateTo('guard')
  }

  const openMods = async (): Promise<void> => {
    setDrawerOpen(false)
    setDetailSelection(null)
    setModsDrawerOpen(true)
    setModsLoading(true)
    try {
      setCurrentMods((await window.vault.listCurrentMods()).sort((a, b) => Number(!!a.modId) - Number(!!b.modId)))
    } catch (error) {
      setCurrentMods([])
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '无法读取当前版本的模组列表。' })
    } finally {
      setModsLoading(false)
    }
  }

  useEffect(() => {
    if (previewMode?.get('mods') === 'open') void openMods()
  }, [])

  const environmentButton = (
    <button className="environment-button" onClick={openEnvironment}>
      <FolderOpen /><span><b>{snapshot ? currentDisplayName : '正在读取当前版本'}</b><small>{snapshot?.activeSource === 'Steam' ? steam?.gamePath ?? 'Steam 原版' : snapshot?.config?.FreezeRoot ?? snapshot?.managerRoot ?? '尚未选择版本库'}</small></span>
      {snapshot?.isConfigured ? <PanelRightOpen /> : <ChevronRight />}
    </button>
  )
  const consoleVersionTools = <section className="console-version-tools enter delay-3"><button onClick={openSaveCenter}><div className="console-tool-icon blue"><Database /></div><span><b>存档中心</b><small>选择世界、备份与恢复</small></span><ChevronRight /></button>
    <button onClick={() => openRecovery('care')}><div className="console-tool-icon"><HistoryIcon /></div><span><b>中断恢复与空间</b><small>汇总未完成的操作、检查容量</small></span><ChevronRight /></button></section>
  const steamMetricGrid = steam?.detected ? <section className="metric-grid enter delay-2">
    <article className="metric-card"><div className="metric-icon safe"><ShieldCheck /></div><div><span>环境状态</span><strong>Steam 托管</strong><small>游戏、Workshop 与用户目录已识别</small></div><CheckCircle2 className="ok" /></article>
    <button className="metric-card interactive" onClick={() => void openMods()}><div className="metric-icon"><Database /></div><div><span>Workshop 项目</span><strong>{steam.workshopProjectCount ?? '—'}</strong><small>点击查看当前可识别模组</small></div><Gamepad2 className="muted" /></button>
    <article className="metric-card"><div className="metric-icon amber"><HardDrive /></div><div><span>版本来源</span><strong>Steam 原版</strong><small>{formatDate(steam.installedAt)} · 实时更新</small></div><RefreshCw className="muted" /></article>
  </section> : null
  const selectedHelpTutorial = helpTutorials.find((topic) => topic.id === activeHelpTopic) ?? null
  const selectedHelpIndex = selectedHelpTutorial ? helpTutorials.findIndex((topic) => topic.id === selectedHelpTutorial.id) : -1
  const viewMeta: Record<AppView, { label: string; context: string }> = {
    zombiebuddy: { label: '组件管理', context: 'RUNTIME COMPONENTS' },
    tasks: { label: '任务中心', context: 'BACKGROUND TASKS' },
    downloads: { label: 'MOD 下载', context: 'DOWNLOADS' },
    guard: { label: '启动守卫', context: 'LAUNCH CHECK' },
    sessions: { label: '会话诊断', context: 'SESSION HISTORY' },
    console: { label: '控制台', context: 'CURRENT ENVIRONMENT' },
    mods: { label: 'MOD 中心', context: 'EVIDENCE DATABASE' },
    versions: { label: '版本集合', context: 'VERSION REGISTRY' },
    maintenance: { label: '维护工具', context: 'VAULT OPERATIONS' },
    help: { label: '帮助中心', context: 'SURVIVOR GUIDE' },
    settings: { label: '设置', context: 'PREFERENCES' }
  }
  const selectUtility = (key: Utility) => {
    if (key === 'shareV2') setShareSource(undefined)
    setMaintenanceSection(key)
  }
  const navigationCommands: Array<{ view: AppView; label: string; detail: string; icon: typeof Boxes; section?: Utility; personal?: boolean }> = [
    { view: 'console' as const, label: '控制台', detail: '当前版本、启动与环境状态', icon: LayoutDashboard },
    { view: 'mods' as const, label: 'MOD 中心', detail: '浏览证据、依赖与启用清单', icon: Database },
    { view: 'versions' as const, label: '版本集合', detail: '找不到版本、切换、导入与检查登记版本', icon: Boxes },
    { view: 'zombiebuddy' as const, label: '组件管理', detail: 'ZombieBuddy、Java 扩展和内存设置', icon: Puzzle },
    { view: 'tasks' as const, label: '任务中心', detail: '后台进度、暂停、恢复与历史记录', icon: ListChecks },
    { view: 'downloads' as const, label: 'MOD 下载', detail: '查找来源、导入 ZIP 和管理安装', icon: Download },
    { view: 'sessions' as const, label: '会话诊断', detail: '启动记录、退出状态、闪退证据和脱敏诊断摘要', icon: Activity },
    { view: 'maintenance' as const, label: '维护工具', detail: '迁移、完整性、兼容性与共享包', icon: Wrench },
    { view: 'help' as const, label: '帮助中心', detail: '查看完整操作教程', icon: BookOpen },
    { view: 'settings' as const, label: '设置', detail: '界面、存档保护与日志', icon: Settings2 },
    { view: 'console', personal: true, label: '个人备份包', detail: '完整备份、pzbackup、快照补登记与排查中断记录', icon: Archive },
    ...utilities.map(([section, label, icon, detail]) => ({ view: 'maintenance' as const, section, label, icon, detail }))
  ]
  const normalizeSearch = (text: string) => text.toLowerCase().replace(/\s/g, '')
  const needle = normalizeSearch(commandQuery)
  const priority = ({ label }: typeof navigationCommands[number]) => {
    const name = normalizeSearch(label)
    return name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3
  }
  const filteredCommands = needle
    ? navigationCommands.filter(command => [command.label, command.detail, command.view].some(text => normalizeSearch(text).includes(needle)))
      .sort((a, b) => priority(a) - priority(b))
    : navigationCommands
  const navigateTo = (view: AppView, query = ''): void => {
    setWorkshopId(undefined)
    setMissingMod(query)
    setActiveView(view)
    setCommandPaletteOpen(false)
    setCommandQuery('')
  }
  const openRecovery: OpenRecovery = (route, version) => {
    if (route === 'personal') { navigateTo('console'); requestBackup(true) }
    else if (route === 'tasks') navigateTo('tasks')
    else if (route === 'versions') { clearVersionSearch(); searchVersions(version ?? ''); navigateTo('versions') }
    else { selectUtility(route); navigateTo('maintenance') }
    mainContentRef.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  const runCommand = (command: typeof navigationCommands[number]) => {
    if (command.section) selectUtility(command.section)
    if (command.section === 'integrity') setAnalysisMode(commandQuery.includes('兼容') || commandQuery.includes('冲突') ? 'compatibility' : 'integrity')
    if (command.personal) requestBackup(true)
    navigateTo(command.view)
    mainContentRef.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  const guideAction = (action: GuideAction): void => {
    switch (action) {
      case 'choose': void chooseRoot(); return
      case 'setup': setActiveHelpTopic('getting-started'); return
      case 'guard': routeWorld('guard', worldPath); return
      case 'mods': case 'settings': case 'versions': case 'sessions': case 'zombiebuddy': case 'downloads':
        navigateTo(action)
        return
      case 'compatibility': case 'integrity':
        setAnalysisMode(action)
        setMaintenanceSection('integrity')
        break
      default: setMaintenanceSection(action)
    }
    navigateTo('maintenance')
    mainContentRef.current?.scrollTo({ top: 0, behavior: 'instant' })
  }
  const finishWelcome = (route?: WelcomeRoute, protection?: boolean) => {
    if (protection !== undefined) updateSaveProtection(protection)
    else {
      settingsStore.setItem('pz-vault-save-onboarding-seen', 'true')
      setShowWelcome(false)
    }
    if (route === 'copy') guideAction('version-control')
    else if (route === 'restore') { navigateTo('console'); requestBackup(true) }
    else if (route) navigateTo(route)
  }

  const retryMigration = (job: VaultJob) => {
    if (!job.migration || migrationBusy) return
    const { request, managerRoot } = job.migration
    if (managerRoot !== snapshot?.managerRoot) {
      setNotice({ kind: 'error', text: '该任务属于其他版本库，请先切换回原管理目录。' })
      return
    }
    if (request.sourceType === 'Frozen' && !versions.some(v => v.id === request.sourceId && v.isHealthy)) {
      setNotice({ kind: 'error', text: '原始版本已不可用，请核对版本库。' })
      return
    }
    setMigrationPreview(null)
    setMigrationMode(request.mode)
    setMigrationSourceType(request.sourceType)
    setMigrationSourceId(request.sourceId ?? '')
    setMigrationLabel(request.label ?? '')
    if (request.protectSaves !== saveProtection) {
      setNotice({ kind: 'success', text: saveProtection
        ? '按当前设置重新预检，迁移前将额外创建存档快照。'
        : '按当前设置重新预检，本次不会创建额外快照。如需快照，请先在设置中开启存档保护。' })
    }
    setMaintenanceSection('version-control')
    navigateTo('maintenance')
    void refresh()
  }
  const migrationSources = versions.filter(v => v.isHealthy && v.storageMode !== 'ThinReference' && v.shareInstallStatus !== 'Quarantined')
  const migrationSourceReady = migrationSourceType === 'Steam' ? Boolean(steam?.detected) : migrationSources.some(v => v.id === migrationSourceId)
  const migrationDestinationReady = Boolean(snapshot?.managerRoot && migrationLabel.trim())
  const migrationCanRun = Boolean(!choosingRoot && !migrationBusy && migrationPreview?.canRun && migrationPreview.confirmationToken)
  const migrationStepClass = (step: number): string => {
    const complete = step === 1 ? migrationSourceReady : step === 2 ? migrationSourceReady : migrationCanRun
    const current = !migrationSourceReady ? step === 1 : !migrationDestinationReady || !migrationCanRun ? step === 3 : false
    return complete ? 'complete' : current ? 'current' : 'pending'
  }

  return (
    <div className={`app-shell ${motionEnabled ? 'motion-enabled' : 'motion-reduced'}`} data-view={activeView}>
      <div className="ambient-canvas" aria-hidden="true"><span className="ambient-grid" /><span className="ambient-orb orb-one" /><span className="ambient-orb orb-two" /><span className="ambient-scan" /></div>
      <header className="titlebar" inert={hasBlockingModal}>
        <div className="brand-mark"><VaultMark /></div>
        <div className="brand-copy"><strong>ZOMBOID VAULT</strong><span>ISOLATED BUILD MANAGER</span></div>
        <div className="titlebar-spacer" />
        <div className="titlebar-context" aria-live="polite"><span className="context-signal" /><div><small>{viewMeta[activeView].context}</small><b>{viewMeta[activeView].label}</b></div></div>
        <button className="command-trigger" onClick={() => { setCommandPaletteOpen(true); setCommandQuery('') }} aria-label="打开快速导航"><Search /><span>快速导航</span><kbd>Ctrl K</kbd></button>
        <button className="window-button" onClick={() => void window.vault.minimizeWindow()} aria-label="最小化"><Minus /></button>
        <button className="window-button" onClick={() => void window.vault.toggleMaximizeWindow()} aria-label="最大化"><Maximize2 /></button>
        <button className="window-button close" onClick={() => void window.vault.closeWindow()} aria-label="关闭"><X /></button>
      </header>

      <div className="workspace" inert={hasBlockingModal}>
        <aside className="sidebar">
          <div className="nav-section-label">工作区</div>
          <nav>
            <button className={`nav-item ${activeView === 'console' ? 'active' : ''}`} aria-current={activeView === 'console' ? 'page' : undefined} onClick={() => navigateTo('console')}><LayoutDashboard /><span>控制台</span><i /></button>
            <button data-nav="mods" className={`nav-item ${activeView === 'mods' ? 'active' : ''}`} aria-current={activeView === 'mods' ? 'page' : undefined} onClick={() => navigateTo('mods')}><Database /><span>MOD 中心</span><i /></button>
            <button className={`nav-item ${activeView === 'versions' ? 'active' : ''}`} aria-current={activeView === 'versions' ? 'page' : undefined} onClick={() => navigateTo('versions')}><Boxes /><span>版本管理</span><i /></button>
            <button data-nav="maintenance" className={`nav-item ${activeView === 'maintenance' ? 'active' : ''}`} aria-current={activeView === 'maintenance' ? 'page' : undefined} onClick={() => navigateTo('maintenance')}><Wrench /><span>维护工具</span><i /></button>
            <button data-nav="zombiebuddy" title="ZombieBuddy、Java 扩展和内存设置" className={'nav-item ' + (activeView === 'zombiebuddy' ? 'active' : '')} aria-current={activeView === 'zombiebuddy' ? 'page' : undefined} onClick={() => navigateTo('zombiebuddy')}><Puzzle /><span>组件管理</span><i /></button>
          </nav>
          <div className="nav-section-label utility-label">快捷入口</div>
          <nav>
            <button data-nav="tasks" className={'nav-item ' + (activeView === 'tasks' ? 'active' : '')} aria-current={activeView === 'tasks' ? 'page' : undefined} onClick={() => navigateTo('tasks')}><ListChecks /><span>任务中心</span>{activeJobs.length > 0 && <b className="tc-count">{activeJobs.length}</b>}<i /></button>
            <button data-nav="downloads" className={'nav-item ' + (activeView === 'downloads' ? 'active' : '')} aria-current={activeView === 'downloads' ? 'page' : undefined} onClick={() => navigateTo('downloads')}><Download /><span>MOD 下载</span><i /></button>
            <button data-nav="sessions" className={'nav-item ' + (activeView === 'sessions' ? 'active' : '')} aria-current={activeView === 'sessions' ? 'page' : undefined} onClick={() => navigateTo('sessions')}><Activity /><span>会话诊断</span><i /></button>
            <button data-nav="help" className={`nav-item ${activeView === 'help' ? 'active' : ''}`} aria-current={activeView === 'help' ? 'page' : undefined} onClick={() => navigateTo('help')}><BookOpen /><span>帮助</span><i /></button>
            <button className="nav-item" onClick={openEnvironment}><FolderCog /><span>版本详情</span></button>
          </nav>
          <div className="sidebar-foot">
            <div className="engine-chip"><span className="pulse-dot" /><div><b>v{launcherVersion}</b><span>{environmentError ? '读取环境失败' : !snapshot ? '正在读取环境' :
                snapshot.activeSource === 'Steam' ? (steam?.detected ? 'Steam 原版' : '未检测到原版') : snapshot.isHealthy ? '冻结版已连接' : '待配置环境'}</span></div></div>
            <button className={`icon-button ${activeView === 'settings' ? 'active' : ''}`} aria-label="设置" onClick={() => navigateTo('settings')}><Settings2 /></button>
          </div>
        </aside>

        <main className="main-content" ref={mainContentRef}>
          {temporaryPreferences && <div className="va-warning" role="status">本机偏好存储不可用。部分界面设置仅在当前窗口生效，重启后请重新核对。游戏存档和退出备份设置单独保存。</div>}
          <div className="view-stage" key={activeView}>
          {activeView === 'console' ? (
            <>
              <section className="page-heading console-heading enter"><div><span className="eyebrow">PROJECT ZOMBOID / BUILD VAULT</span><h1>幸存者控制台</h1></div>{environmentButton}</section>
              {snapshot?.managerRoot && <VolumeReminder key={snapshot.managerRoot} manager={snapshot.managerRoot} open={() => openRecovery('care')} />}
              {snapshot && <WorldLibrary key={workspaceTarget} openSaves={() => openRecovery('saves')} requestedBackup={openBackup ? () => requestBackup(false) : undefined} target={workspaceTarget} preferredPath={worldPath} preferredSaveId={activeWorld?.saveId}
                quickStart={quickStart} onOpen={openWorld} changed={refreshPreservation} />}
              {snapshot && <RuntimeGuide snapshot={snapshot} versions={versions} steam={steam} saveProtection={saveProtection} open={guideAction} />}
              {!snapshot ? (
                <div className="loading-state">{environmentError ? <><span role="alert">{environmentError}</span>
                  <button className="secondary-button" onClick={() => void loadEnvironment()}><RefreshCw/>重新检测</button></> :
                  <><LoaderCircle className="spin" />正在读取环境</>}</div>
              ) : snapshot.activeSource === 'Steam' ? steam?.detected ? (
                <><section className="hero-panel enter delay-1"><div className="hero-glow" /><div className="hero-content"><div className="status-pill success"><span />当前版本 · STEAM</div><h2>Steam 原版</h2><div className="build-line"><span>版本 {steam.version}</span><i /><span>Build {steam.buildId}</span></div><p className="hero-description">用 Steam 原版进入游戏，在游戏内新建或选择世界。</p><div className="hero-actions"><button className="launch-button" disabled={isBusy} onClick={() => openGuard()}>{busyAction === 'Launch' ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}<span><b>启动当前版本</b><small>STEAM MANAGED</small></span></button><button className="secondary-button" onClick={() => setDrawerOpen(true)}><PanelRightOpen />版本详情</button></div></div><ConsoleVersionRadar showAll={() => { clearVersionSearch(); navigateTo('versions') }} versions={versions} steam={steam} activeSource={snapshot.activeSource} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} /></section>{steamMetricGrid}{consoleVersionTools}</>
              ) : (
                <section className="empty-state enter delay-1"><div className="radar"><span /><span /><span /><ShieldAlert /></div><span className="eyebrow">STEAM NOT DETECTED</span><h2>没有找到 Project Zomboid 原版</h2><p>{steam?.issue ?? '正在检测 Steam 与 AppID 108600。'}</p><button className="primary-button" onClick={() => void refresh()}><RefreshCw />重新检测</button></section>
              ) : (
                <>
                  <section className="hero-panel enter delay-1">
                    <div className="hero-glow" /><div className="hero-content"><div className={`status-pill ${status.tone}`}><span />{status.text}</div><VersionName name={currentDisplayName} variant="hero" /><div className="build-line"><span>版本 {snapshot.config?.Version ?? '未知'}</span><i /><span>Build {snapshot.config?.BuildID ?? '—'}</span></div><p className="hero-description">启动此版本，在游戏内新建或手动选择世界。</p>{snapshot.issue && <div className="issue-line"><CircleAlert />{snapshot.issue}</div>}<div className="hero-actions"><button className="launch-button" disabled={!snapshot.isHealthy || isBusy} onClick={() => openGuard()}>{busyAction === 'Launch' ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}<span><b>启动当前版本</b><small>ISOLATED MODE</small></span></button><button className="secondary-button" onClick={() => setDrawerOpen(true)}><PanelRightOpen />版本详情</button></div></div>
                    <ConsoleVersionRadar showAll={() => { clearVersionSearch(); navigateTo('versions') }} versions={versions} steam={steam} activeSource={snapshot.activeSource} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} />
                  </section>
                  <section className="metric-grid enter delay-2">
                    <article className="metric-card"><div className="metric-icon safe"><ShieldCheck /></div><div><span>环境状态</span><strong>{snapshot.isHealthy ? '安全隔离' : '配置异常'}</strong><small>{snapshot.isHealthy ? '核心路径检查通过' : '需要重新定位环境'}</small></div><CheckCircle2 className={snapshot.isHealthy ? 'ok' : 'muted'} /></article>
                    <button className="metric-card interactive" onClick={() => void openMods()}><div className="metric-icon"><Database /></div><div><span>{snapshot.config?.UnresolvedModCount === undefined ? '登记模组数' : '已识别 MOD ID'}</span><strong>{snapshot.config?.EffectiveModCount ?? '—'}</strong><small>{snapshot.config?.UnresolvedModCount ? snapshot.config.UnresolvedModCount + ' 个目录待核对 · 查看' : '点击核对实际目录与标识'}</small></div><Gamepad2 className="muted" /></button>
                    <button className="metric-card interactive" onClick={openSaveCenter}><div className="metric-icon amber"><Archive /></div><div><span>备份与恢复</span><strong>备份历史</strong><small>手动备份 · 迁移快照</small></div><FileClock className="muted" /></button>
                  </section>
                  {consoleVersionTools}
                </>
              )}
            </>
          ) : activeView === 'tasks' ? (
            <TaskCenter {...tasks} retryMigration={retryMigration} downloads={() => navigateTo('downloads')} />
          ) : activeView === 'zombiebuddy' ? (
            <RuntimeComponents target={workspaceTarget} label={currentDisplayName} versions={versions}
              switching={switchingId !== null} activate={activateVersion} changed={refreshPreservation}
              prepareVersion={() => { setMaintenanceSection('version-control'); navigateTo('maintenance') }}
              openVersions={() => navigateTo('versions')} openMods={() => navigateTo('mods')} />
          ) : activeView === 'downloads' ? (
            <DownloadWorkspace missingMod={missingMod} target={workspaceTarget} label={currentDisplayName} versions={versions} changed={refreshPreservation}
              onMods={() => navigateTo('mods')} onIncrement={id => { setMaintenanceSection('increment'); navigateTo('maintenance'); setWorkshopId(id) }} />
          ) : activeView === 'guard' ? (
            <GuardWorkspace key={workspaceTarget} initialPath={worldPath} resume={resume} select={selectWorld} quick={quickRequested} search={id => navigateTo('downloads', id)} label={currentDisplayName} back={() => navigateTo('console')} sessions={() => navigateTo('sessions')}
              mods={() => navigateTo('mods')} analysis={() => routeWorld('analysis', worldPath)}
              graphics={isSteamCurrent ? undefined : () => { setMaintenanceSection('memory'); navigateTo('maintenance') }}
              repairMods={isSteamCurrent ? undefined : path => routeWorld('mod-repair', path)}
              changed={() => { void refreshPreservation() }}
              launched={result => { setLastResult(result); void refresh() }} />
          ) : activeView === 'sessions' ? (
            <SessionWorkspace back={() => navigateTo('console')} />
          ) : activeView === 'mods' ? (
            <ModCenterWorkspace key={workspaceTarget} scope={worldPath} select={selectWorld} route={routeWorld} search={id => navigateTo('downloads', id)} />
          ) : activeView === 'versions' ? (
            <>
              <section className="page-heading enter"><div><span className="eyebrow">GLOBAL VERSION REGISTRY</span><h1>版本集合</h1><p>集中登记 Steam 原版、所有管理器制作版本和外部导入版本；迁移目标目录不再限制这里的可见范围。</p></div><div className="page-heading-actions"><button className="secondary-button" disabled={versionImportBusy} onClick={() => void importExternalVersion()}>{versionImportBusy ? <LoaderCircle className="spin" /> : <PackageOpen />}导入外部版本</button><button className="secondary-button" disabled={choosingRoot || migrationBusy} onClick={() => void chooseRoot()}><FolderCog />设置迁移目标目录</button></div></section>
              <div className="va-filters" role="search" aria-label="检索版本">
                <label><Search size={16}/><input type="search" aria-label="搜索版本" value={versionQuery} placeholder="名称、版本、Build 或目录"
                  onChange={e => { searchVersions(e.target.value); setVersionPage(0) }} /></label>
                <select aria-label="版本来源或状态" value={versionFilter} onChange={e => { filterVersions(e.target.value); setVersionPage(0) }}>
                  <option value="all">全部来源</option><option value="Steam">Steam 原版</option><option value="Managed">管理器制作</option>
                  <option value="External">外部导入</option><option value="unavailable">不可用或隔离</option>
                </select>
                <span aria-live="polite">{versionTotal} 项</span>
                {lastPage > 0 && <><button disabled={!page} onClick={() => setVersionPage(page - 1)}>上一页</button>
                  <span>{page + 1} / {lastPage + 1}</span><button disabled={page === lastPage} onClick={() => setVersionPage(page + 1)}>下一页</button></>}
                <button onClick={toggleVersionRadar}>{showVersionRadar ? '列表视图' : '雷达视图'}</button>
              </div>
              {!versionTotal && (versionNeedle || versionFilter !== 'all') ? <div className="va-warning">没有匹配的版本。<button className="va-all" onClick={clearVersionSearch}>清除筛选</button></div> :
              showVersionRadar ? <VersionRadar versions={listed} steam={includeSteam && page === 0 ? steam : null} activeSource={snapshot?.activeSource ?? 'Steam'} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} /> : <section className="version-grid enter delay-1">
                {includeSteam && page === 0 && <article className={`version-card version-list-card ${steam?.detected ? '' : 'unavailable'} ${snapshot?.activeSource === 'Steam' ? 'active' : ''}`} role={steam?.detected ? 'button' : undefined} tabIndex={steam?.detected ? 0 : -1} aria-disabled={!steam?.detected} onClick={steam?.detected ? () => openVersionDetails({ kind: 'Steam' }) : undefined} onKeyDown={steam?.detected ? (event) => { if (event.key === 'Enter') openVersionDetails({ kind: 'Steam' }) } : undefined}><div className="version-list-main"><div className="version-badge">ST</div><div className="version-identity"><VersionName name="Steam 原版" /><div className="version-build">版本 {steam?.version ?? '未知'} · Build {steam?.buildId ?? '—'}</div></div><div className="version-hover-details"><span>来源 <b>Steam 自动登记</b></span><span>Workshop <b>{steam?.workshopProjectCount ?? '—'}</b></span><span>更新时间 <b>{formatDate(steam?.installedAt)}</b></span></div><button className={`tool-action ${snapshot?.activeSource === 'Steam' ? '' : 'primary'}`} disabled={!steam?.detected || snapshot?.activeSource === 'Steam' || switchingId !== null} onClick={(event) => { event.stopPropagation(); void activateSteam() }}>{switchingId === 'steam-original' ? <LoaderCircle className="spin" /> : snapshot?.activeSource === 'Steam' ? <CheckCircle2 /> : <RefreshCw />}{snapshot?.activeSource === 'Steam' ? '当前' : '切换'}</button><ChevronRight className="version-open-icon" /></div></article>}
                {listed.map((version) => <article className={`version-card version-list-card ${version.isActive ? 'active' : ''} ${version.isHealthy ? '' : 'unavailable'} ${version.shareInstallStatus === 'Quarantined' ? 'quarantined' : ''}`} key={version.id} role="button" tabIndex={0} onClick={() => openVersionDetails({ kind: 'Frozen', id: version.id })} onKeyDown={(event) => { if (event.key === 'Enter') openVersionDetails({ kind: 'Frozen', id: version.id }) }}><div className="version-list-main"><div className="version-badge">PZ</div><div className="version-identity"><VersionName name={version.name} /><div className="version-build">版本 {version.version} · Build {version.buildId ?? '—'}</div></div><div className="version-hover-details"><span>来源 <b>{version.shareInstallStatus === 'Verified' ? '共享包验证安装' : version.shareInstallStatus === 'Quarantined' ? '共享包隔离' : version.origin === 'External' ? '外部导入' : '管理器制作'}</b></span><span>{version.unresolvedModCount === undefined ? '登记模组' : '已识别 ID'} <b>{version.effectiveModCount ?? '—'}{version.unresolvedModCount ? ' · 待核 ' + version.unresolvedModCount : ''}</b></span><span>登记时间 <b>{formatDate(version.registeredAt ?? version.created)}</b></span></div><button className={`tool-action ${version.isActive ? '' : 'primary'}`} disabled={version.isActive || !version.isHealthy || switchingId !== null} onClick={(event) => { event.stopPropagation(); void activateVersion(version.id) }}>{switchingId === version.id ? <LoaderCircle className="spin" /> : version.isActive ? <CheckCircle2 /> : <RefreshCw />}{version.shareInstallStatus === 'Quarantined' ? '已隔离' : version.isActive ? '当前' : '切换'}</button><ChevronRight className="version-open-icon" /></div></article>)}
                {!versions.length && !versionNeedle && versionFilter === 'all' && <div className="version-empty compact"><Boxes /><h2>还没有登记冻结版本</h2><p>可以从 Steam 创建第一个版本，或导入包含 metadata\\freeze.json 的外部冻结版本目录。</p><div className="version-empty-actions"><button className="primary-button" onClick={() => { setMaintenanceSection('version-control'); setActiveView('maintenance') }}><ArrowRight />开始版本控制</button><button className="secondary-button" onClick={() => void importExternalVersion()}><PackageOpen />导入外部版本</button></div></div>}
              </section>}
            </>
          ) : activeView === 'maintenance' ? (
            <>
              <section className="page-heading enter"><div><span className="eyebrow">VAULT OPERATIONS</span><h1>维护工具</h1><p>管理版本、保护存档、检查 MOD 组合与共享清单。</p></div><button className="secondary-button" disabled={choosingRoot || migrationBusy} onClick={() => void chooseRoot()}><FolderCog />{snapshot?.managerRoot ? '更换管理目录' : '选择管理目录'}</button></section>
              <div className="maintenance-mode-tabs p1-tabs enter delay-1" role="group" aria-label="维护功能">
                {utilities.map(([key, label, Icon]) => <button key={key} data-utility={key}
                  className={maintenanceSection === key ? 'active' : ''} aria-pressed={maintenanceSection === key}
                  onClick={() => selectUtility(key)}><Icon />{label}</button>)}
              </div>
              {maintenanceSection === 'targeted' ? (
                <RuntimeMaintenance snapshot={snapshot} active={activeVersion} label={currentDisplayName} open={guideAction} />
              ) : maintenanceSection === 'memory' ? (
                <>
                  {workspaceTarget && !isSteamCurrent && <GraphicsSettings key={workspaceTarget} target={workspaceTarget} />}
                  <LauncherRendering />
                  <RuntimeMemory target={workspaceTarget} label={currentDisplayName} />
                </>
              ) : maintenanceSection === 'thin' ? (
                <ThinMaintenanceWorkspace key={snapshot?.managerRoot} changed={refreshPreservation} />
              ) : maintenanceSection === 'mod-repair' ? (
                <ModRepairWorkspace key={workspaceTarget} target={workspaceTarget} label={currentDisplayName}
                  scope={worldPath && /[\\/]mods\.txt$/i.test(worldPath) ? worldPath : undefined}
                  search={id => navigateTo('downloads', id)} changed={refreshPreservation} />
              ) : maintenanceSection === 'repair' ? (
                <GameRepairWorkspace key={workspaceTarget} target={workspaceTarget} versions={versions} changed={refreshPreservation}
                  openMigration={() => { setMigrationMode('SafeCopy'); setMigrationPreview(null); setMaintenanceSection('version-control') }} />
              ) : maintenanceSection === 'servers' ? (
                <ServerWorkspace key={workspaceTarget} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} onShare={(server?: string) => { setShareSource({ target: workspaceTarget, server }); setMaintenanceSection('shareV2') }} />
              ) : maintenanceSection === 'shareV2' ? (
                <ShareV2Workspace key={workspaceTarget} initialServer={shareSource?.target === workspaceTarget ? shareSource.server : undefined} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} onServer={() => setMaintenanceSection('servers')} />
              ) : maintenanceSection === 'dedup' ? (
                <DedupWorkspace key={snapshot?.managerRoot} managerRoot={snapshot?.managerRoot ?? ''} versions={versions} changed={refreshPreservation} />
              ) : maintenanceSection === 'care' ? (
                <CareWorkspace scanJob={activeJobs.find(job => job.kind === 'storage' && job.title === '统计备份和快照空间')} key={snapshot?.managerRoot} manager={snapshot?.managerRoot ?? ''} target={workspaceTarget} open={openRecovery} changed={refreshPreservation} />
              ) : maintenanceSection === 'saves' ? (
                <SaveWorkspace progress={activeJobs.find(job => job.kind === 'preservation' && job.state === 'running')} scope={worldPath} initialSaveId={activeWorld?.saveId} select={selectWorld} route={routeWorld} key={workspaceTarget} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} cache={isSteamCurrent ? steam?.cachePath ?? undefined : snapshot?.config?.CachePath} legacy={snapshot?.config?.BackupPath} />
              ) : maintenanceSection === 'increment' ? (
                <IncrementWorkspace workshopId={workshopId} key={workspaceTarget + (workshopId ?? '')} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} versions={versions} workshop={!!steam?.workshopPath} />
              ) : maintenanceSection === 'version-control' ? <section className="migration-workflow enter delay-2">
                <div className="workflow-header"><div><span className="eyebrow">NEW MANAGED VERSION</span><h2>创建受管版本</h2><p>明确选择来源、迁移模式和目标库。每次执行都会创建新的版本目录，不要求目标中预先存在文件。</p></div><div className={`workflow-ready ${migrationPreview?.canRun ? 'ready' : ''}`}><span />{migrationPreview?.canRun ? '可以执行' : '等待配置'}</div></div>
                {currentMigration && <section className="tc-current"><JobMeter job={currentMigration} /><button className="secondary-button" onClick={() => navigateTo('tasks')}>在任务中心管理</button></section>}
                <div className="workflow-progress" aria-label="迁移配置进度"><div className={migrationStepClass(1)}><span>{migrationSourceReady ? <CheckCircle2 /> : '1'}</span><p><b>选择来源</b><small>{migrationSourceReady ? '来源已识别' : '等待选择'}</small></p></div><i /><div className={migrationStepClass(2)}><span>{migrationSourceReady ? <CheckCircle2 /> : '2'}</span><p><b>选择模式</b><small>{migrationMode === 'SafeCopy' ? '完整复制' : migrationMode === 'Deduplicate' ? '去重冻结版' : '快速薄版本'}</small></p></div><i /><div className={migrationStepClass(3)}><span>{migrationCanRun ? <CheckCircle2 /> : '3'}</span><p><b>确认执行</b><small>{migrationCanRun ? '预检已通过' : migrationDestinationReady ? '检查迁移条件' : '填写名称与目录'}</small></p></div></div>
                <div className={`workflow-step ${migrationStepClass(1)}`}><div className="step-index">{migrationSourceReady ? <CheckCircle2 /> : '1'}</div><div className="step-body"><h3>选择迁移来源</h3><p>来源可以是实时 Steam 原版，也可以是健康的完整或去重冻结版。</p><div className="choice-grid source-choices"><button className={migrationSourceType === 'Steam' ? 'selected' : ''} onClick={() => { setMigrationSourceType('Steam'); setMigrationSourceId('') }}><div className="choice-icon steam"><span>ST</span></div><div><b>Steam 原版</b><small>{steam?.detected ? `${steam.version} · Build ${steam.buildId}` : steam?.issue ?? '正在检测'}</small></div>{migrationSourceType === 'Steam' && <CheckCircle2 />}</button><button className={migrationSourceType === 'Frozen' ? 'selected' : ''} disabled={!migrationSources.length} onClick={() => { setMigrationSourceType('Frozen'); setMigrationSourceId((current) => migrationSources.some(v => v.id === current) ? current : migrationSources[0]?.id || '') }}><div className="choice-icon"><Boxes /></div><div><b>已有冻结版本</b><small>{migrationSources.length ? `${migrationSources.length} 个版本可选` : '暂无可用来源'}</small></div>{migrationSourceType === 'Frozen' && <CheckCircle2 />}</button></div>{migrationSourceType === 'Frozen' && <label className="field-label">具体来源<select value={migrationSourceId} onChange={(event) => setMigrationSourceId(event.target.value)}><option value="">请选择冻结版本</option>{migrationSources.map((version) => <option value={version.id} key={version.id}>{version.name} · {version.version} · Build {version.buildId ?? '—'}{version.isActive ? '（当前）' : ''}</option>)}</select></label>}</div></div>
                <div className={`workflow-step ${migrationStepClass(2)}`}><div className="step-index">{migrationSourceReady ? <CheckCircle2 /> : '2'}</div><div className="step-body"><h3>选择迁移模式</h3><p>薄版本依赖基础版本。去重版在同一库中共享只读游戏资源，可恢复为独立副本。</p><div className="choice-grid mode-choices"><button className={migrationMode === 'SafeCopy' ? 'selected' : ''} onClick={() => setMigrationMode('SafeCopy')}><div className="choice-icon"><Copy /></div><div><b>安全完整复制</b><small>游戏、MOD、配置和存档全部独立</small><em>可独立归档</em></div>{migrationMode === 'SafeCopy' && <CheckCircle2 />}</button><button className={migrationMode === 'FastLink' ? 'selected risk' : 'risk'} onClick={() => setMigrationMode('FastLink')}><div className="choice-icon amber"><Zap /></div><div><b>快速薄版本</b><small>引用游戏核心与启用 MOD，仅复制存档和配置</small><em>低空间占用</em></div>{migrationMode === 'FastLink' && <CheckCircle2 />}</button>
                  <button data-migration="dedup" className={migrationMode === 'Deduplicate' ? 'selected' : ''} onClick={() => setMigrationMode('Deduplicate')}><div className="choice-icon"><Database /></div><div><b>去重冻结版</b><small>共享相同游戏文件，MOD 和存档独立</small><em>多版本节省空间</em></div>{migrationMode === 'Deduplicate' && <CheckCircle2 />}</button></div></div></div>
                <div className={`workflow-step ${migrationStepClass(3)}`}><div className="step-index">{migrationCanRun ? <CheckCircle2 /> : '3'}</div><div className="step-body"><h3>命名并确认迁移位置</h3><p>名称是所有页面显示的主标题；游戏版本号和 Build 只作为技术信息。完成后会自动登记并切换到新版本。</p><div className="destination-row"><div><span>版本管理目录</span><code>{snapshot?.managerRoot ?? '尚未选择'}</code></div><button className="secondary-button" disabled={choosingRoot || migrationBusy} onClick={() => void chooseRoot()}><FolderCog />更换</button></div><label className="field-label">版本名称（必填）<input value={migrationLabel} onChange={(event) => setMigrationLabel(event.target.value)} placeholder="例如：长期生存主档、怀旧模组服" required /></label>{migrationPreview && <div className={`migration-preview ${migrationPreview.canRun ? 'ready' : 'blocked'}`}><div className="migration-preview-heading"><div><span>{migrationPreview.canRun ? <CheckCircle2 /> : <ShieldAlert />}</span><p><b>{migrationPreview.canRun ? '执行前检查已经通过' : '还有条件需要处理'}</b><small>{migrationPreview.canRun ? '以下内容是本次操作将实际执行的范围。' : '阅读黄色提示，修正后系统会自动重新预检。'}</small></p></div><em>{migrationMode === 'SafeCopy' ? '完整复制' : migrationMode === 'Deduplicate' ? '去重冻结版' : '快速薄版本'}</em></div><div className="preview-path"><span>计划目标</span><code>{migrationPreview.targetPath ?? '尚未生成'}</code></div>{migrationPreview.analysis && <div className="migration-storage-analysis"><div><span>预计新增</span><b>{formatBytes(migrationPreview.analysis.estimatedWriteBytes)}</b><small>{migrationPreview.analysis.copiedMutableFiles} 个独立文件</small></div><div><span>引用游戏核心</span><b>{formatBytes(migrationPreview.analysis.sourceGameBytes)}</b><small>{migrationPreview.analysis.sourceGameFiles} 个文件</small></div><div><span>挂接启用 MOD</span><b>{formatBytes(migrationPreview.analysis.referencedModBytes)}</b><small>{migrationPreview.analysis.referencedModRoots} 个根目录</small></div><div className="saved"><span>预计节省</span><b>{formatBytes(migrationPreview.analysis.estimatedSavedBytes)}</b><small>相对完整复制</small></div></div>}{migrationPreview.space && <div className={`migration-space-check ${migrationPreview.space.sufficient ? 'sufficient' : 'insufficient'}`}><HardDrive /><div><b>{migrationPreview.space.sufficient ? '磁盘空间满足要求' : '磁盘空间不足，已阻止执行'}</b><span>预计写入 {formatBytes(migrationPreview.space.requiredBytes)} · 安全余量 {formatBytes(migrationPreview.space.reserveBytes)} · 当前可用 {formatBytes(migrationPreview.space.availableBytes)}</span></div></div>}<div className="preview-plan"><span>执行顺序</span>{migrationPreview.steps.map((step, index) => <div className="preview-step" key={step}><span>{index + 1}</span>{step}</div>)}</div>{migrationPreview.warnings.map((warning) => <div className="preview-warning" key={warning}><ShieldAlert />{warning}</div>)}</div>}<button className={`migration-execute ${migrationPreview?.canRun ? 'ready' : ''}`} disabled={!migrationCanRun} onClick={() => void migrateVersion()}>{migrationBusy ? <LoaderCircle className="spin" /> : migrationPreview?.canRun ? <Play /> : <ArrowRight />}{migrationBusy ? '正在创建版本，请勿关闭启动器' : migrationPreview?.canRun ? '确认并创建受管版本' : '完成上方配置后即可执行'}</button></div></div>
              </section> : maintenanceSection === 'integrity' ? <div className="compatibility-workspace enter delay-2">
                <div className="analysis-workspace-heading">
                  <div><span className="eyebrow">VERSION READINESS</span><h2>完整性与兼容性</h2><p>先确认版本实体可信，再判断当前 MOD 组合能否协同运行。</p></div>
                  <div className="analysis-responsibility-help">
                    <button className={`analysis-help-button ${showAnalysisResponsibilities ? 'active' : ''}`} onClick={() => setShowAnalysisResponsibilities((value) => !value)} aria-expanded={showAnalysisResponsibilities}><CircleAlert />职责说明</button>
                    {showAnalysisResponsibilities && <div className="analysis-help-popover" role="dialog" aria-label="完整性与兼容性职责说明"><button className="icon-button" onClick={() => setShowAnalysisResponsibilities(false)} aria-label="关闭职责说明"><X /></button><span className="eyebrow">ANALYSIS BOUNDARY</span><h3>两种分析回答不同问题</h3><div><ClipboardCheck /><p><b>完整性分析</b><span>文件是不是登记时的内容，基线、哈希、目录和快速版引用是否完整。</span></p></div><div><ShieldCheck /><p><b>兼容性分析</b><span>确定版本下，MOD 的版本变体、依赖、顺序和文件覆盖能否协同工作。</span></p></div><small>完整性通过不代表 MOD 兼容；兼容性通过也不能证明文件未损坏。</small></div>}
                  </div>
                </div>
                <section className="maintenance-grid analysis-selectors" role="tablist" aria-label="分析类型">
                  <article className={`tool-card analysis-selector ${analysisMode === 'integrity' ? 'selected featured' : ''}`} role="tab" tabIndex={0} aria-selected={analysisMode === 'integrity'} onClick={() => setAnalysisMode('integrity')} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setAnalysisMode('integrity') }}><div className="tool-card-head"><div className="tool-icon"><ClipboardCheck /></div><span>SHA-256 · 文件结构</span></div><h3>完整性校验</h3><p>核对游戏、MOD、冻结基线和快速版引用，回答“这个版本实体是否仍然完整”。</p><button className={`tool-action ${analysisMode === 'integrity' ? 'primary' : ''}`} disabled={integrityLoading || compatibilityLoading || (snapshot?.activeSource === 'Steam' ? !steam?.detected : !snapshot?.isHealthy)} onClick={(event) => { event.stopPropagation(); void runIntegrityAnalysis() }}>{integrityLoading ? <LoaderCircle className="spin" /> : <RefreshCw />}{integrityLoading ? '正在核对文件与引用' : '开始完整性分析'}</button></article>
                  <article className={`tool-card analysis-selector ${analysisMode === 'compatibility' ? 'selected featured' : ''}`} role="tab" tabIndex={0} aria-selected={analysisMode === 'compatibility'} onClick={() => setAnalysisMode('compatibility')} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setAnalysisMode('compatibility') }}><div className="tool-card-head"><div className="tool-icon blue"><ShieldCheck /></div><span>B42 · MOD 关系</span></div><h3>兼容性分析</h3><p>解析版本变体、依赖图、存档/服务器清单与语义覆盖，回答“当前组合能否协同运行”。</p><button className={`tool-action ${analysisMode === 'compatibility' ? 'primary' : ''}`} disabled={compatibilityLoading || integrityLoading || (snapshot?.activeSource === 'Steam' ? !steam?.detected : !snapshot?.isHealthy)} onClick={(event) => { event.stopPropagation(); void runCompatibilityAnalysis() }}>{compatibilityLoading ? <LoaderCircle className="spin" /> : <Wrench />}{compatibilityLoading ? '正在扫描 MOD 与依赖' : '开始兼容性分析'}</button></article>
                </section>
                <section className={`analysis-result-workspace ${analysisMode}`} role="tabpanel">
                  <div className="analysis-result-heading"><div className={`tool-icon ${analysisMode === 'compatibility' ? 'blue' : ''}`}>{analysisMode === 'integrity' ? <ClipboardCheck /> : <ShieldCheck />}</div><div><span>{analysisMode === 'integrity' ? 'INTEGRITY WORKSPACE' : 'COMPATIBILITY WORKSPACE'}</span><h3>{analysisMode === 'integrity' ? '完整性分析结果' : '兼容性分析结果'}</h3></div></div>
                  {analysisMode === 'compatibility' && !compatibilityLoading && (compatibilityReport || worldPath) && <section className="world-route">
                    <label htmlFor="world-review">分析和配置档案</label>
                    {compatibilityReport ? <select data-scope="analysis" id="world-review" value={compatibilityReport.analysisContext?.path ?? ''}
                      onChange={e => { selectWorld(e.target.value); void runCompatibilityAnalysis(e.target.value) }}>
                      {!compatibilityReport.analysisContext && <option disabled value="">选择清单</option>}
                      {[...(compatibilityReport.saveContexts ?? (compatibilityReport.activeContext ? [compatibilityReport.activeContext] : [])), ...compatibilityReport.serverContexts]
                        .map(item => <option value={item.path} key={item.path}>{contextLabel(item)}</option>)}
                    </select> : <code>{worldPath?.split(/[\\/]/).slice(-3).join(' / ')}</code>}
                    <button className="secondary-button" onClick={() => routeWorld('mods', worldPath)}>MOD 排序</button>
                    {!isSteamCurrent && worldPath && /[\\/]mods\.txt$/i.test(worldPath) &&
                      <button className="secondary-button" onClick={() => routeWorld('mod-repair', worldPath)}>MOD 修复</button>}
                    <button className="secondary-button" onClick={() => routeWorld('guard', worldPath)}>启动检查</button>
                    {!compatibilityReport && <button className="secondary-button" onClick={() => { selectWorld(undefined); void runCompatibilityAnalysis('') }}>重新发现清单</button>}
                  </section>}
                  {analysisMode === 'integrity' ? <>{integrityLoading ? <div className="compatibility-loading"><LoaderCircle className="spin" /><div><b>正在核对版本实体</b><span>读取基线清单、计算 SHA-256 并验证快速版引用</span></div></div> : integrityReport ? <IntegrityResults report={integrityReport} /> : <div className="analysis-empty"><ClipboardCheck /><b>尚未分析当前版本的完整性</b><span>运行后，这里只显示文件、基线、目录和引用关系的证据。</span><button className="secondary-button" disabled={snapshot?.activeSource === 'Steam' ? !steam?.detected : !snapshot?.isHealthy} onClick={() => void runIntegrityAnalysis()}><RefreshCw />开始完整性分析</button></div>}</> : <>{compatibilityLoading ? <div className="compatibility-loading"><LoaderCircle className="spin" /><div><b>正在建立 MOD 关系数据库</b><span>扫描版本变体、依赖、存档、服务器和有效文件层</span></div></div> : compatibilityReport ? <><CompatibilityResults report={compatibilityReport} /><ModProfilesWorkspace report={compatibilityReport} onContentChanged={runCompatibilityAnalysis} /></> : <div className="analysis-empty"><ShieldCheck /><b>尚未分析当前 MOD 组合</b><span>运行后，这里只显示版本规则、依赖、顺序、配置和文件覆盖结论。</span><button className="secondary-button" disabled={snapshot?.activeSource === 'Steam' ? !steam?.detected : !snapshot?.isHealthy} onClick={() => void runCompatibilityAnalysis()}><Wrench />开始兼容性分析</button></div>}</>}
                </section>
              </div> : <section className="share-import-panel enter delay-2">
                <div className="share-hero"><div className="share-icon"><PackageOpen /></div><div><span className="eyebrow">PZ SHARE PACKAGE · V1</span><h2>共享清单制作与接收</h2><p>共享的是可审计的版本身份、启用清单和内容指纹；游戏本体、普通 Workshop MOD、本地 MOD 与个人数据都不会进入文件。</p></div></div>
                <div className="share-principles"><div><CheckCircle2 /><span><b>允许进入 v1</b><small>AppID、游戏身份、Workshop ID、Mod ID、版本变体、加载顺序、依赖关系和 SHA-256 内容指纹</small></span></div><div><ShieldAlert /><span><b>明确排除</b><small>游戏文件、MOD 文件、Saves、数据库、账号信息、日志、cache、绝对路径和可执行脚本</small></span></div></div>
                <div className="share-actions-grid">
                  <article className="share-action-card"><div className="share-action-heading"><Archive /><div><span>CREATE</span><h3>制作共享清单</h3></div></div><p>以当前版本的唯一存档或服务器启用上下文为准。制作前自动执行完整性、兼容性和逐 MOD 内容指纹分析。</p><button className="secondary-button" disabled={shareBusy !== null || (snapshot?.activeSource === 'Steam' ? !steam?.detected : !snapshot?.isHealthy)} onClick={() => void createShareManifest()}>{shareBusy === 'create' ? <LoaderCircle className="spin" /> : <Archive />}{shareBusy === 'create' ? '正在分析并计算指纹' : '制作 .pzshare'}</button></article>
                  <article className="share-action-card"><div className="share-action-heading"><PackageOpen /><div><span>RECEIVE</span><h3>接收并隔离验证</h3></div></div><p>先验证格式与摘要，再对比本机游戏身份和每个 MOD 的实际字节；验证期间不会把文件写入版本库。</p><button className="secondary-button" disabled={shareBusy !== null} onClick={() => void inspectSharedManifest()}>{shareBusy === 'inspect' ? <LoaderCircle className="spin" /> : <PackageOpen />}{shareBusy === 'inspect' ? '正在隔离验证' : '选择共享包'}</button></article>
                </div>
                {shareInspection && <div className={`share-inspection ${shareInspection.canInstall ? 'ready' : 'blocked'}`}>
                  <div className="share-inspection-head"><div><span className="eyebrow">VALIDATION RESULT</span><h3>{shareInspection.title ?? '无法识别的共享包'}</h3><p>{shareInspection.message}</p></div><div className={`workflow-ready ${shareInspection.canInstall ? 'ready' : ''}`}><span />{shareInspection.canInstall ? '可以安装' : shareInspection.valid ? '条件不足' : '无效文件'}</div></div>
                  <div className="share-facts"><div><span>游戏版本</span><b>{shareInspection.gameVersion ?? '—'}</b></div><div><span>Build</span><b>{shareInspection.buildId ?? '—'}</b></div><div><span>启用 MOD</span><b>{shareInspection.modCount}</b></div><div><span>Workshop 项目</span><b>{shareInspection.workshopCount}</b></div><div><span>权利模式</span><b>{shareInspection.rights === 'reference-only' ? '零嵌入引用' : '未知'}</b></div><div><span>身份签名</span><b>{shareInspection.trust === 'unsigned' ? 'v1 未签名' : '无效'}</b></div></div>
                  {shareInspection.digest && <div className="share-digest"><span>包内容 SHA-256</span><code>{shareInspection.digest}</code></div>}
                  <div className="share-findings">{shareInspection.findings.map((finding, index) => <div className={finding.severity} key={`${finding.title}-${index}`}>{finding.severity === 'pass' ? <CheckCircle2 /> : <ShieldAlert />}<span><b>{finding.title}</b><small>{finding.detail}</small></span></div>)}</div>
                  <button className="migration-execute" disabled={!shareInspection.canInstall || !shareInspection.filePath || shareBusy !== null} onClick={() => void installSharedManifest()}>{shareBusy === 'install' ? <LoaderCircle className="spin" /> : <ArrowRight />}{shareBusy === 'install' ? '正在复制并执行安装后复核' : '安装为新的受管版本'}</button>
                </div>}
                <p className="share-footnote">v1 的“通过”表示当前机器找到了相同游戏身份和相同字节的 MOD；它不证明制作者身份，也不会把“免费订阅”误判成允许重新分发。</p>
              </section>}
            </>
          ) : activeView === 'help' ? (
            <>
              <section className="page-heading enter"><div><span className="eyebrow">SURVIVOR GUIDE</span><h1>帮助中心</h1><p>按任务查找配置、迁移、检查和恢复步骤。</p></div>
                <button className="secondary-button" data-welcome-reopen onClick={() => setShowWelcome(true)}><BookOpen/>首次使用引导</button></section>
              <section className="help-grid enter delay-1">
                {helpTutorials.map((topic, index) => <button className={`help-card ${index === 0 ? 'featured' : ''}`} key={topic.id} onClick={() => setActiveHelpTopic(topic.id)} aria-haspopup="dialog"><div className="help-number">{topic.number}</div><HelpTopicIcon id={topic.id} /><span className="help-card-eyebrow">{topic.eyebrow}</span><h2>{topic.title}</h2><p>{topic.summary}</p><span className="help-card-action">打开详细教程<ArrowRight /></span></button>)}
              </section>
              <section className="help-note enter delay-2"><CircleAlert /><div><h3>教程不会执行任何操作</h3><p>帮助弹窗只提供说明。切换版本、迁移、校验等操作仍需由你在对应页面明确点击执行。</p></div></section>
            </>
          ) : (
            <>
              <section className="page-heading enter"><div><span className="eyebrow">LAUNCHER PREFERENCES</span><h1>设置</h1><p>调整控制台显示内容和启动器使用偏好。</p></div></section>
              <AppearanceSettings {...appearance} />
              <LauncherTools target={workspaceTarget} label={currentDisplayName} updates={updates} quick={quickStart} overlay={overlay}
                openZombieBuddy={() => navigateTo('zombiebuddy')}
                secondary={secondary} toggleSecondary={() => { settingsStore.setItem('vault-overlay-secondary', String(!secondary)); setSecondary(!secondary) }}
                toggleQuick={() => { settingsStore.setItem('pz-quick-start', String(!quickStart)); setQuickStart(!quickStart) }}
                toggleOverlay={() => { settingsStore.setItem('vault-game-overlay', String(!overlay)); setOverlay(!overlay) }} />
              <section className="settings-panel enter delay-1"><div className="settings-heading"><div className="settings-icon"><SlidersHorizontal /></div><div><h2>界面模块</h2><p>界面、引导和快捷偏好仅保存在此设备。退出备份设置及版本登记由启动器单独保存，复制版本库不会迁移这些设置。</p></div></div><button className={`setting-row ${showVersionRadar ? 'enabled' : ''}`} role="switch" aria-checked={showVersionRadar} onClick={toggleVersionRadar}><div><b>版本管理使用雷达</b><span>开启时显示相对版本雷达；关闭后改用单列版本清单。</span></div><span className="toggle" aria-hidden="true"><i /></span></button><button className={`setting-row ${showTerminal ? 'enabled' : ''}`} role="switch" aria-checked={showTerminal} onClick={toggleTerminal}><div><b>启用“终端”抽屉</b><span>显示终端按钮，按需查看操作进度和输出。</span></div><span className="toggle" aria-hidden="true"><i /></span></button></section>
              <section className="settings-panel enter delay-2"><div className="settings-heading"><div className="settings-icon amber"><Archive /></div><div><h2>存档保护</h2><p>控制版本迁移前是否额外保存可恢复的安全快照。</p></div></div><button className={`setting-row ${saveProtection ? 'enabled' : ''}`} role="switch" aria-checked={saveProtection} onClick={() => updateSaveProtection(!saveProtection)}><div><b>迁移前创建存档安全快照</b><span>开启后，在复制或复用开始前备份 Saves、数据库与根配置。无论是否开启，可变数据都不会参与硬链接或共享。</span></div><span className="toggle" aria-hidden="true"><i /></span></button><div className="retention-note"><ShieldAlert /><span><b>快照不会自动清理</b><small>迁移前请确认版本库有足够空间。</small></span></div><ExitBackupSettings /></section>
              <section className="settings-panel compact enter delay-3"><div className="settings-heading"><div className="settings-icon"><ScrollText /></div><div><h2>操作日志</h2><p>查看创建、校验、启动和备份的历史日志文件。</p></div></div><button className="secondary-button" onClick={() => void window.vault.openLogs()}><FolderOpen />打开日志目录</button></section>
              <section className="settings-panel compact enter delay-3"><div className="settings-heading"><div className="settings-icon neutral"><ShieldCheck /></div><div><h2>版本管理目录</h2><p>当前目录：{snapshot?.managerRoot ?? '尚未配置'}</p></div></div><button className="secondary-button" disabled={choosingRoot || migrationBusy} onClick={() => void chooseRoot()}><FolderCog />重新选择管理器目录</button></section>
            </>
          )}
          </div>
        </main>
      </div>

      {selectedHelpTutorial && <div className="help-modal-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setActiveHelpTopic(null) }}>
        <section className="help-modal" ref={helpDialogRef} role="dialog" aria-modal="true" aria-labelledby="help-tutorial-title" tabIndex={-1}>
          <aside className="help-modal-nav">
            <div className="help-modal-brand"><BookOpen /><div><span>使用教程</span><b>生存者手册</b></div></div>
            <nav aria-label="教程主题">{helpTutorials.map((topic) => <button className={topic.id === selectedHelpTutorial.id ? 'active' : ''} key={topic.id} onClick={() => setActiveHelpTopic(topic.id)}><span>{topic.number}</span><div><b>{topic.title}</b><small>{topic.eyebrow}</small></div><ChevronRight /></button>)}</nav>
            <div className="help-modal-version"><span>当前教程版本</span><b>v{launcherVersion} · B42</b></div>
          </aside>
          <div className="help-modal-main">
            <header className="help-modal-header"><div><span className="eyebrow">{selectedHelpTutorial.eyebrow}</span><h2 id="help-tutorial-title">{selectedHelpTutorial.title}</h2><p>{selectedHelpTutorial.summary}</p></div><button className="icon-button" onClick={() => setActiveHelpTopic(null)} aria-label="关闭教程"><X /></button></header>
            <div className="help-modal-scroll" ref={helpScrollRef} tabIndex={0}>
              <section className="tutorial-prerequisites"><div className="tutorial-section-icon"><ClipboardCheck /></div><div><h3>开始之前</h3><ul>{selectedHelpTutorial.prerequisites.map((item) => <li key={item}><CheckCircle2 />{item}</li>)}</ul></div></section>
              {selectedHelpTutorial.sections.map((section, sectionIndex) => <section className="tutorial-section" key={section.title}><div className="tutorial-section-heading"><span>{String(sectionIndex + 1).padStart(2, '0')}</span><div><h3>{section.title}</h3><p>{section.intro}</p></div></div><ol>{section.steps.map((step, stepIndex) => <li key={step.title}><span>{stepIndex + 1}</span><div><b>{step.title}</b><p>{step.detail}</p></div></li>)}</ol></section>)}
              <section className="tutorial-result"><CheckCircle2 /><div><span>完成标准</span><p>{selectedHelpTutorial.result}</p></div></section>
              {selectedHelpTutorial.warning && <section className="tutorial-warning"><ShieldAlert /><div><span>重要提醒</span><p>{selectedHelpTutorial.warning}</p></div></section>}
            </div>
            <footer className="help-modal-footer"><span>{selectedHelpIndex + 1} / {helpTutorials.length}</span><div><button className="secondary-button" disabled={selectedHelpIndex <= 0} onClick={() => setActiveHelpTopic(helpTutorials[selectedHelpIndex - 1]?.id ?? null)}>上一主题</button>{selectedHelpIndex < helpTutorials.length - 1 ? <button className="primary-button" onClick={() => setActiveHelpTopic(helpTutorials[selectedHelpIndex + 1]?.id ?? null)}>下一主题<ArrowRight /></button> : <button className="primary-button" onClick={() => setActiveHelpTopic(null)}><CheckCircle2 />完成阅读</button>}</div></footer>
          </div>
        </section>
      </div>}

      {commandPaletteOpen && <div className="command-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) { setCommandPaletteOpen(false); setCommandQuery('') } }}>
        <section className="command-palette" ref={commandDialogRef} role="dialog" aria-modal="true" aria-label="快速导航" tabIndex={-1}>
          <header><Search /><input data-autofocus value={commandQuery} onKeyDown={e => {
            if (e.nativeEvent.isComposing || !filteredCommands.length) return
            if (e.key === 'Enter' && commandQuery.trim()) runCommand(filteredCommands[0])
            if (e.key === 'ArrowDown') { e.preventDefault(); commandDialogRef.current?.querySelector<HTMLButtonElement>('.command-results button')?.focus() }
          }} onChange={(event) => setCommandQuery(event.target.value)} placeholder="搜索页面或功能…" aria-label="搜索页面或功能" /><kbd>ESC</kbd></header>
          <div className="command-results"><span className="command-group-label">导航到</span>{filteredCommands.length ? filteredCommands.map((command) => { const Icon = command.icon
            const current = !command.personal && activeView === command.view && (!command.section || maintenanceSection === command.section)
            return <button key={command.section ?? (command.personal ? 'personal' : command.view)} className={current ? 'current' : ''} onClick={() => runCommand(command)}><span className="command-icon"><Icon /></span><span><b>{command.label}</b><small>{command.detail}</small></span>{current ? <i>当前</i> : <ArrowRight />}</button> }) : <div className="command-empty"><Search /><b>没有匹配的功能</b><span>试试“版本”“MOD”或“维护”。</span></div>}</div>
          <footer><span><kbd>Ctrl</kbd><kbd>K</kbd> 随时打开</span><small>所有导航都不会自动执行文件操作</small></footer>
        </section>
      </div>}

      <div className={`drawer-backdrop ${isDrawerOpen ? 'open' : ''}`} aria-hidden={!isDrawerOpen} inert={!isDrawerOpen} onMouseDown={(event) => { if (event.currentTarget === event.target) { setDrawerOpen(false); setDetailSelection(null) } }}>
        <aside className="environment-drawer" ref={detailDrawerRef} role="dialog" aria-modal={isDrawerOpen || undefined} aria-label="版本详情" tabIndex={-1}>
          <header className="drawer-header"><div><span className="eyebrow">VERSION DETAILS</span><h2>版本详情</h2></div><button className="icon-button" onClick={() => { setDrawerOpen(false); setDetailSelection(null) }} aria-label="关闭详情"><X /></button></header>
          {detailIsCurrent && detailHealthy && detailFrozen?.origin === 'Managed' && detailFrozen.storageMode !== 'ThinReference' &&
            <button className="secondary-button zb-drawer-link" data-zb="open" onClick={() => {
              setDrawerOpen(false)
              setDetailSelection(null)
              navigateTo('zombiebuddy')
            }}><Puzzle />管理本版 ZombieBuddy</button>}
          <div className="drawer-scroll"><div className={`drawer-health ${detailHealthy ? 'healthy' : 'warning'}`}><ShieldCheck /><div><b>{detailHealthTitle}</b><span>{detailHealthText}</span></div></div><div className="drawer-version"><div className={`drawer-monogram ${detailIsSteam ? 'steam' : ''}`}>{detailIsSteam ? 'ST' : 'PZ'}</div><div><span>{detailBuildKind}</span><h3>{detailName}</h3><small>版本 {detailTechnicalVersion ?? '未知'} · Build {detailBuildId ?? '—'}</small></div></div><section className="drawer-section"><h4>版本摘要</h4><dl><div><dt>{detailFrozen?.unresolvedModCount === undefined ? '登记模组' : '已识别 MOD ID'}</dt><dd>{detailIsSteam ? '由 Steam 管理' : detailFrozen?.effectiveModCount ?? '—'}</dd></div>{!!detailFrozen?.unresolvedModCount && <div><dt>待核对目录</dt><dd>{detailFrozen.unresolvedModCount}</dd></div>}<div><dt>Workshop 项目</dt><dd>{detailIsSteam ? steam?.workshopProjectCount ?? '—' : detailFrozen?.workshopProjectCount ?? '—'}</dd></div><div><dt>{detailIsSteam ? '清单更新' : '冻结时间'}</dt><dd>{formatDate(detailIsSteam ? steam?.installedAt : detailFrozen?.created)}</dd></div></dl></section><section className="drawer-section"><h4>文件位置</h4>{detailIsSteam ? <><div className="path-item"><span>Steam 游戏</span><code>{compactPath(steam?.gamePath)}</code></div><div className="path-item"><span>Workshop</span><code>{compactPath(steam?.workshopPath)}</code></div><div className="path-item"><span>用户数据</span><code>{compactPath(steam?.cachePath)}</code></div></> : <><div className="path-item"><span>版本目录</span><code>{compactPath(detailFrozen?.freezeRoot)}</code></div><div className="path-item"><span>{detailFrozen?.storageMode === 'ThinReference' ? '引用游戏' : '冻结游戏'}</span><code>{compactPath(detailFrozen?.gamePath)}</code></div><div className="path-item"><span>独立缓存</span><code>{compactPath(detailFrozen?.cachePath)}</code></div><div className="path-item"><span>备份目录</span><code>{compactPath(detailFrozen?.backupPath)}</code></div></>}</section></div>
          <footer className="drawer-footer"><button className="secondary-button" disabled={!detailHealthy} onClick={openCurrentVersionPath}><FolderOpen />打开版本目录</button><button className="launch-button compact" disabled={!detailHealthy || isBusy || switchingId !== null} onClick={() => { if (detailIsCurrent) openGuard(); else if (detailIsSteam) void activateSteam(); else if (detailFrozen) void activateVersion(detailFrozen.id) }}>{detailIsCurrent ? <Play fill="currentColor" /> : <RefreshCw />}{detailIsCurrent ? '启动当前版本' : '切换到此版本'}</button></footer>
        </aside>
      </div>
      <div className={`drawer-backdrop ${isModsDrawerOpen ? 'open' : ''}`} aria-hidden={!isModsDrawerOpen} inert={!isModsDrawerOpen} onMouseDown={(event) => { if (event.currentTarget === event.target) setModsDrawerOpen(false) }}>
        <aside className="environment-drawer mods-drawer" ref={modsDrawerRef} role="dialog" aria-modal={isModsDrawerOpen || undefined} aria-label="模组目录" tabIndex={-1}>
          <header className="drawer-header"><div><span className="eyebrow">ACTIVE MODS</span><h2>模组目录</h2><small>{currentDisplayName}</small></div><button className="icon-button" onClick={() => setModsDrawerOpen(false)} aria-label="关闭模组列表"><X /></button></header>
          <div className="drawer-scroll mods-drawer-scroll">
            <div className="mods-overview"><div className="drawer-monogram"><Boxes /></div><div><b>{modsLoading ? '正在识别模组…' : `${modTotals.identified} 个已识别 ID · ${modTotals.unresolved} 个目录待核对${modTotals.duplicate ? " · 重复来源 " + modTotals.duplicate : ""}`}</b><span>按 mod.info 的 ID 去重统计。没有 ID 的目录列在前面，安装状态与实际启用清单分开。</span></div></div>
            {modsLoading ? <div className="drawer-loading"><LoaderCircle className="spin" />正在读取模组名称</div> : currentMods.length ? <div className="mod-list">{currentMods.map((mod, index) => <article className="mod-list-item" key={mod.key}><div className="mod-index">{String(index + 1).padStart(2, '0')}</div><div className="mod-copy"><b>{mod.name}</b><span>{mod.modId ? `MOD ID · ${mod.modId}` : '待核对 · 未读取到 MOD ID'}</span></div><div className={`mod-source ${mod.source === 'Local' ? 'local' : ''}`}>{mod.workshopId ? `WS ${mod.workshopId}` : '本地'}</div></article>)}</div> : <div className="mods-empty"><Boxes /><b>没有识别到模组</b><span>当前版本的模组目录为空，或其中没有可读取的模组。</span></div>}
          </div>
          <footer className="drawer-footer mods-footer"><span>快速列表只显示名称与标识；完整关系请进入 MOD 中心。</span><button className="secondary-button" onClick={() => { setModsDrawerOpen(false); setActiveView('mods') }}><Database />MOD 中心</button><button className="secondary-button" onClick={() => void openMods()}><RefreshCw />重新扫描</button></footer>
        </aside>
      </div>
      {showTerminal && <><button className={`terminal-float-button ${isTerminalOpen ? 'open' : ''}`} aria-hidden={hasBlockingModal} inert={hasBlockingModal} aria-expanded={isTerminalOpen} aria-controls="operation-terminal" onClick={() => setTerminalOpen((value) => !value)} aria-label={isTerminalOpen ? '关闭终端' : '打开终端'}><SquareTerminal /><span>终端</span></button><aside id="operation-terminal" className={`terminal-drawer ${isTerminalOpen ? 'open' : ''}`} aria-hidden={!isTerminalOpen || hasBlockingModal} inert={!isTerminalOpen || hasBlockingModal} aria-label="操作终端"><header><div><span className="eyebrow">VAULT TERMINAL</span><h2>操作终端</h2></div><div className="terminal-header-actions"><button className="icon-button" onClick={() => setTerminalOpen(false)} aria-label="关闭终端"><X /></button></div></header><div className="terminal-body"><div className="terminal-status"><span className={`terminal-dot ${isBusy ? 'running' : lastResult?.ok === false ? 'error' : ''}`} /><div><b>{isBusy ? '正在执行' : lastResult ? '操作已结束' : '终端待命'}</b><small>{terminalAction ?? '等待选择操作'}</small></div></div><div className="terminal-screen"><div className="terminal-command"><span className="prompt">pz-vault&gt;</span> {terminalAction ? terminalAction.toLowerCase() : 'idle'}</div>{terminalAction ? <>{terminalPlan.map((step, index) => <div className="terminal-plan" key={step}><span>[PLAN {String(index + 1).padStart(2, '0')}]</span>{step}</div>)}{isBusy && <div className="terminal-running"><span>[RUNNING]</span>正在执行，请稍候……</div>}{lastResult && <><div className={lastResult.ok ? 'terminal-complete' : 'terminal-error'}><span>[{lastResult.ok ? 'DONE' : 'ERROR'}]</span>{lastResult.message} · {formatDate(lastResult.finishedAt)}</div><pre>{lastResult.output || '操作完成，没有额外输出。'}</pre></>}</> : <div className="terminal-idle">[IDLE] 请选择启动、校验或备份操作。</div>}</div></div><footer><button className="secondary-button" onClick={() => void refresh()}><RefreshCw />刷新环境</button><button className="secondary-button" onClick={() => setActiveView('settings')}><Settings2 />终端设置</button></footer></aside></>}
      {showWelcome && <WelcomeGuide dialogRef={onboardingDialogRef} snapshot={snapshot} steam={steam}
        registered={versions.filter(v => v.origin === 'Managed').length}
        initial={settingsStore.getItem('pz-vault-save-protection') === null ? true : saveProtection}
        locked={isBusy || !!activeJobs.length} failure={environmentError}
        refresh={async pick => {
          if (pick) setSnapshot(await window.vault.chooseManagerRoot())
          await refresh()
        }} finish={finishWelcome} />}
      {notice && <div className={`toast ${notice.kind}`}>{notice.kind === 'success' ? <CheckCircle2 /> : <CircleAlert />}<span>{notice.text}</span></div>}
    </div>
  )
}
