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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { LauncherTools, useUpdates } from './LauncherTools'
import { RuntimeComponents, RuntimeMemory } from './RuntimeWorkspace'
import { GraphicsSettings } from './GraphicsSettings'
import { LauncherRendering } from './LauncherRendering'
import { RuntimeGuide, RuntimeMaintenance, type GuideAction } from './RuntimeGuide'
import { TaskCenter, JobMeter, useTaskFeed } from './TaskCenter'
import { AppearanceSettings, useAppearance } from './Appearance'
import type { VaultJob } from '../../shared/task-center'
import { isOngoing } from '../../shared/task-center'
import { version as launcherVersion } from '../../../package.json'
import type { ActionResult, AnalysisConfidence, CompatibilityContext, CompatibilityReport, CompatibilitySeverity, FileOverlapClassification, FreezeVersionSummary, IntegrityReport, LauncherAction, LauncherSnapshot, MigrationMode, MigrationPreview, MigrationSourceType, ModCenterEntry, ModCenterSnapshot, ModProfile, ModProfileComparison, ModProfileListResult, ModSummary, SharePackageInspection, SteamInstallation } from '../../shared/types'
import { IncrementWorkspace, SaveWorkspace } from './Preservation'
import { ServerWorkspace } from './ServerWorkspace'
import { ShareV2Workspace } from './ShareV2Workspace'
import { GameRepairWorkspace } from './GameRepairWorkspace'
import { ModRepairWorkspace } from './ModRepairWorkspace'
import { ThinMaintenanceWorkspace } from './ThinMaintenanceWorkspace'
import { contextLabel } from './WorldOrder'
import { WorldLibrary } from './WorldLibrary'
import { chooseContext, type ChosenWorld, type WorldAction } from './world-home'
import type { WorldRef, WorldRow } from '../../shared/world-library'
import { ModWorkbench, hasModDraft } from './ModWorkbench'
import { DedupWorkspace } from './DedupWorkspace'
import './library-tools.css'
import { DownloadWorkspace } from './DownloadWorkspace'
import { GuardWorkspace, SessionWorkspace } from './LaunchWorkspace'
import { VaultMark } from './VaultMark'
import { layoutRadarItems } from './radar-layout'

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
    summary: '从识别 Steam 到选定版本库，完成第一次可启动配置。',
    prerequisites: ['Steam 已安装 Project Zomboid', '游戏至少通过 Steam 正常启动过一次', '准备一个空间充足的 NTFS 目录作为版本库'],
    sections: [
      { title: '确认 Steam 原版', intro: '启动器会读取 Steam 库、AppID 108600 清单和游戏二进制身份。', steps: [
        { title: '打开控制台', detail: '看到“Steam 原版”、版本号与 Build 编号，说明游戏目录已被识别。' },
        { title: '处理未识别状态', detail: '先退出并重启 Steam，再回到控制台点击“重新检测”；不要手工伪造 Build 编号。' }
      ] },
      { title: '建立版本库', intro: '版本库保存冻结游戏、独立配置、存档与校验数据。', steps: [
        { title: '进入维护工具', detail: '点击“选择管理目录”，建议使用固定盘符下的独立文件夹，不要选择 Steam 游戏目录本身。' },
        { title: '开启存档保护', detail: '在设置中启用迁移前安全快照，创建版本前会额外备份 Saves、数据库和根配置。' }
      ] }
    ],
    result: '控制台能显示 Steam 版本身份，维护工具能预览目标路径，即完成首次配置。',
    warning: '移动或重命名版本库后，先重新选择管理目录；不要直接修改 current-freeze.json。'
  },
  {
    id: 'console', number: '02', eyebrow: 'PLAY & SWITCH', title: '启动与切换',
    summary: '在 Steam 原版和冻结版之间安全切换，并确认实际启动身份。',
    prerequisites: ['Steam 客户端处于登录状态', '目标版本显示“检查通过”', '联机双方使用相同游戏 Build 与相同 MOD 集合'],
    sections: [
      { title: '选择当前版本', intro: '“当前版本”决定控制台后续的启动、模组扫描、备份和校验目标。', steps: [
        { title: '进入版本管理', detail: '在列表中点击目标版本查看详情；雷达模式下双击光点可切换。' },
        { title: '执行切换', detail: '点击“切换”，等待版本标记变为“当前”。切换只更新指向，不会删除或移动版本文件。' }
      ] },
      { title: '启动并验证', intro: '冻结版仍通过 Steam 身份启动，但游戏文件、缓存和存档来自隔离目录。', steps: [
        { title: '返回控制台启动', detail: '确认名称、版本和 Build 后点击“启动当前版本”，不要同时启动另一个 Project Zomboid 实例。冻结版需要 Steam 身份；若 Steam 未运行，启动器会先打开客户端并等待进入已登录状态。' },
        { title: '核对启动守卫', detail: '选择要核对的存档或服务器清单。阻断项须先解决，警告和待验证项需确认后复检。可用的修复会先展示清单差异，确认后才备份和写入。选择范围不会自动读档或进服。' },
        { title: '阅读启动观察结果', detail: 'Steam 原版会等待进程出现，冷启动时请在 Steam 的“选择启动选项”窗口确认默认模式；检测到进程后继续观察 12 秒。显示“持续存活”只表示没有立即闪退；若未检测到或提前退出，终端会给出启动报告路径和本次新增的严重日志证据。' },
        { title: '检查游戏主菜单', detail: '进入游戏后核对右下角版本号，并在 MOD 页面确认启用列表与目标冻结版一致。' }
      ] }
    ],
    result: '控制台显示目标版本，游戏主菜单版本一致，且独立存档目录可见，说明切换生效。',
    warning: 'Steam 登录必须由你自己完成，启动器不会填写账号或密码。同一 Steam 账号通常不能同时运行两份受 Steam 管理的游戏；联机还受服务器 Build、MOD ID 和加载顺序约束。'
  },
  {
    id: 'versions', number: '03', eyebrow: 'VERSION LIBRARY', title: '版本管理',
    summary: '使用全局登记册管理 Steam 原版、管理器制作版本和外部冻结版本。',
    prerequisites: ['Steam 原版会自动登记', '管理器制作的版本会随管理目录自动登记', '外部版本目录需要包含 metadata\\freeze.json'],
    sections: [
      { title: '识别三种状态', intro: '版本卡以可启动性为核心，不只依赖文件夹名称。', steps: [
        { title: 'Steam 原版', detail: '由 Steam 更新，Build 可能变化；适合作为新冻结版来源。' },
        { title: '完整冻结版', detail: '游戏、MOD 和可变数据均独立，占用更大但便于整体归档或移动。' },
        { title: '快速薄版本', detail: '直接引用完整冻结版的游戏核心，并以同卷 NTFS 硬链接复用启用 MOD；存档和运行时配置仍保持独立。' }
      ] },
      { title: '登记与日常管理', intro: '版本集合不受当前迁移目标目录限制，登记后会持续显示。', steps: [
        { title: '自动登记', detail: 'Steam 原版和所有已记录管理器目录中的冻结版本会自动进入集合。切换迁移目标目录不会隐藏旧版本。' },
        { title: '导入外部版本', detail: '点击“导入外部版本”，可选择单个冻结版本目录，也可选择包含 frozen 子目录的管理器目录。导入只登记位置，不复制游戏文件。' },
        { title: '查看版本详情', detail: '点击版本卡，核对来源、有效模组、登记时间以及实际文件位置。' },
        { title: '发现不可用版本', detail: '登记项会继续保留并显示不可用；先确认版本目录、game、cache 等核心路径没有被移动或删除。' }
      ] }
    ],
    result: '健康版本可切换、可打开目录且能读取版本和模组摘要；异常版本会被阻止启动。',
    warning: '薄版本依赖同卷 NTFS 文件关系。不要用会破坏硬链接语义的网盘同步或不明清理工具处理版本库。'
  },
  {
    id: 'migration', number: '04', eyebrow: 'MIGRATION & BACKUP', title: '迁移、备份与恢复',
    summary: '创建版本、保护单个世界，或向现有完整冻结版补充 MOD。',
    prerequisites: ['来源版本健康且游戏已退出', 'Steam 支持完整复制和去重，薄版本需要已有的独立游戏目录', '快速模式的 MOD 硬链接要求来源与目标位于同一个 NTFS 卷', '版本名称必填且目标磁盘空间满足预览要求'],
    sections: [
      { title: '配置迁移任务', intro: '维护工具会在执行前展示来源、目标和预计空间变化。', steps: [
        { title: '选择来源', detail: '从实时 Steam 原版可创建完整或去重冻结版。快速迁移必须选择一个非薄版本的完整冻结版。' },
        { title: '选择模式', detail: '需要完全独立或跨盘移动时选“安全完整复制”；同盘快速建版选“快速薄版本”。' },
        { title: '命名并检查预览', detail: '核对计划目标、预计写入、安全余量、当前可用空间、引用游戏核心和挂接 MOD，确认没有阻断警告。' }
      ] },
      { title: '服务器与多人配置', intro: '仅在本库受管完整或去重版本中操作。', steps: [
        { title: '服务器管理', detail: '选择本地配置或新建，编辑后运行本机预检。核对逐项差异后写入，可撤销最近一次更改。' },
        { title: '配置共享 v2', detail: '选择服务器或 MOD 档案导出签名清单。收到文件后先通过其他渠道核对制作者公钥指纹，检查版本、MOD 和地图顺序，再创建档案副本或同步配置。' },
        { title: '去重仓库', detail: '先检查再转换。请勿手改共享文件。修改或移动版本前请解除去重，审计可查看受损对象影响的版本并回收无引用文件。' }
      ] },
      { title: '备份与恢复', intro: '退出游戏后打开维护工具中的存档中心。', steps: [
        { title: '备份世界', detail: '按模式和名称选择存档。单档备份保存至管理目录的 save-backups，校验完成后可在历史中查看。旧版 ZIP 可从目录中查看。' },
        { title: '先恢复副本', detail: '在受管冻结版中选一条历史，预览恢复目标并确认。新世界的名称会加上 _restored 后缀。请核对游戏版本、地图和 MOD。' },
        { title: '整档替换', detail: '只有来源和版本一致的原存档才可替换。核对变化和移除项，勾选确认后执行。恢复前的原件会保留在历史中。' }
      ] },
      { title: '给已有版本添加 MOD', intro: '增量迁移只使用本机已安装的文件。', steps: [
        { title: '迁入', detail: '切换到完整受管冻结版，打开维护工具中的增量迁移。选择本机工坊或另一个完整冻结版，扫描并勾选 MOD 和所需依赖。迁入后可在 MOD 中心单独启用。' },
        { title: '撤销', detail: '回到增量迁移，预览最近一次记录并确认。新增内容若被修改、启用或有薄版依赖，系统会阻止撤销。成功时文件保留在该版本 reports/incremental 下。' }
      ] },
      { title: '执行后验收', intro: '迁移完成不等于立即删除来源，必须先验证新版本。', steps: [
        { title: '等待原子提交', detail: '启动器先在隐藏暂存区完成复制与配置，全部成功后才一次性提交到 frozen；终端显示完成后才会登记并切换。' },
        { title: '处理中断记录', detail: '如果进程在提交前中断，半成品不会出现在版本列表；下次同名迁移会把旧暂存移入 incomplete 诊断目录后重新开始。' },
        { title: '连续验证', detail: '先执行完整性校验，再启动到主菜单并打开一个测试存档；确认退出正常后再用于长期游玩。' }
      ] }
    ],
    result: '新版本出现在版本管理中、状态健康、可启动，存档与配置位于自己的 cache 目录。',
    warning: '快速薄版本依赖其基础完整冻结版：基础版不可移动或删除。Saves、数据库、options.ini、日志与运行时 cache 会保持独立，不参与引用或硬链接。不要把 incomplete 目录中的内容当成可启动版本。'
  },
  {
    id: 'compatibility', number: '05', eyebrow: 'B42 MOD ANALYSIS', title: 'MOD 兼容性分析',
    summary: '读取 B42 版本变体、依赖和文件覆盖证据，判断当前集合是否可用。',
    prerequisites: ['已切换到要检查的版本', 'Workshop 与本地 MOD 文件可访问', '如需对照存档或服务器，相关配置必须位于当前版本缓存中'],
    sections: [
      { title: '找回缺失 MOD', intro: '在 MOD 下载页核对项目、作者、游戏版本和必要依赖。', steps: [
        { title: '选择来源', detail: 'GitHub 支持公开 Release ZIP。工坊可查本机项目和公开详情，订阅由 Steam 确认。Nexus 可查项目和文件，授权下载符合条件的 ZIP，或在官网获取后导入。' },
        { title: '安装与回滚', detail: '切换到受管完整冻结版，退出游戏后预览安装。含 Lua 时先确认可信来源。安装后单独启用。可在受管安装中检查新版、回滚或卸载，若有引用或文件被改动，请先核对。' }
      ] },
      { title: '运行分析', intro: '分析器按游戏实际目录规则选择 MOD 版本，不会只看 Workshop 标题。', steps: [
        { title: '先查看 MOD 中心', detail: '搜索 Mod ID，核对 B42 生效层、依赖、被依赖关系、文件类型和内容摘要。浏览与重建数据库都是只读操作，不会执行 MOD。' },
        { title: '按需规划启用清单', detail: '选择一个明确的存档或服务器，编辑目标 Mod ID 后先生成安全预览。只有阻断项为零并再次确认，才会备份并原子更新该上下文；不会删除或改写 MOD 文件。' },
        { title: '检查代码型 MOD', detail: '带 JAR 的 MOD 会显示 Class 数量、Java 字节码范围、PZ API 引用、Mixin/native 痕迹和跨 MOD 同名类证据。静态证据不会执行代码，也不能替代实际启动日志。' },
        { title: '进入完整性与兼容性', detail: '先确认页面对应当前版本，再点击“开始兼容性分析”，查看整个启用组合的结论。' },
        { title: '理解身份关系', detail: 'Workshop ID 是发布项目，Mod ID 是游戏加载身份；同一 Workshop 可包含多个 Mod ID 和版本变体。' }
      ] },
      { title: '处理报告', intro: '按严重程度从上到下处理，并保留报告中的路径与 ID 证据。', steps: [
        { title: '阻断', detail: '优先修复缺失依赖、循环依赖、重复 Mod ID、明确互斥和不满足的版本条件。' },
        { title: '警告与待验证', detail: '检查加载顺序、存档或服务器清单差异，以及无法仅靠静态文件确认的脚本行为。' },
        { title: '文件重叠', detail: '配置叠加、资源覆盖和代码同路径含义不同。Lua 会解析 require、事件与注册键；PZ 脚本会解析 module 以及 item、recipe、vehicle、model 等定义。相同文件名本身不会被直接判成冲突。' }
      ] }
    ],
    result: 'MOD 中心中的缺失依赖、重复 ID 等明确问题已处理，兼容性报告阻断项归零，并确认所有警告理由后，再复制存档进行实际进服或开档验证。',
    warning: '“通过”代表静态证据未发现已知问题，不保证所有 MOD 在运行时绝对兼容。更新 MOD 后应重新分析。'
  },
  {
    id: 'troubleshooting', number: '06', eyebrow: 'RECOVERY', title: '故障排查',
    summary: '针对闪退、版本不符、MOD 缺失和迁移失败进行有证据的排查。',
    prerequisites: ['暂时不要删除来源版本和备份', '记录复现步骤与当前版本名称', '通过设置页面打开日志目录'],
    sections: [
      { title: '启动或闪退', intro: '先区分启动器未拉起游戏、游戏启动后退出、进入存档后崩溃。', steps: [
        { title: '核对版本身份', detail: '查看控制台 Build、游戏主菜单版本以及目标服务器版本，三者必须匹配。' },
        { title: '读取启动报告', detail: '启动后在终端复制“启动报告”路径。报告记录来源、预期版本、PID、观察结论和对应 console.txt；它不会把历史错误自动归因于本次启动。' },
        { title: '会话诊断', detail: '请保持启动器运行。会话页会标出主菜单和进入世界的日志证据、退出码、本次新增异常，以及与同范围上次正常会话的清单差异。关联项目只供排查，不能证明闪退责任。' },
        { title: '查看原始日志', detail: '再检查当前版本 cache 下的 console.txt。报告只摘录本次观察窗口内新增的高严重度行，普通警告和进入存档后的问题仍需结合原始日志。' },
        { title: '最小化验证', detail: '保留原版本不动，在副本或新测试版本中停用可疑 MOD，逐批恢复以定位问题。' }
      ] },
      { title: '迁移或 MOD 异常', intro: '不要用覆盖复制修补未知状态，先确定缺失的是文件、身份还是依赖。', steps: [
        { title: '运行完整性校验', detail: '确认游戏与本地 MOD 是否偏离创建时 SHA-256 基线。' },
        { title: '运行兼容性分析', detail: '保存缺失依赖、重复 ID、清单差异和覆盖路径，按报告证据修复。' },
        { title: '回退到健康版本', detail: '直接切换回此前健康冻结版；切换操作不会删除故障版本，便于继续取证。' }
      ] }
    ],
    result: '能稳定复现、找到对应启动报告与日志证据，并在健康版本或最小 MOD 集合中恢复启动，才算完成定位。',
    warning: '“进程持续存活 12 秒”不等于已经进入主菜单，也不等于可以正常加载存档或联机。不要在没有备份时删除 Saves、Workshop 内容或整个版本目录。需要反馈时请附版本名、Build、操作时间、启动报告和日志末段。'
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
            aria-disabled={!item.healthy}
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
        <div className="radar-inspector-head"><div><span className="eyebrow">RADAR INSPECTOR</span><h2>版本定位</h2></div><div className="radar-count"><b>{items.length}</b><span>已登记</span></div></div>
        <p className="radar-guide">横向表示登记时间，纵向表示游戏版本。位置只用于快速区分，不代表兼容性结论。</p>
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

const ConsoleVersionRadar = ({ versions, steam, activeSource, onFrozenActivate, onSteamActivate }: VersionRadarProps): React.JSX.Element => {
  const items = useMemo(() => {
    const frozen = versions.map((version) => ({ id: version.id, kind: 'Frozen' as const, name: version.name, version: version.version, created: version.created, current: version.isActive, healthy: version.isHealthy }))
    return steam?.detected
      ? [{ id: 'steam-original', kind: 'Steam' as const, name: 'Steam 原版', version: steam.version, created: steam.installedAt ?? undefined, current: activeSource === 'Steam', healthy: true }, ...frozen]
      : frozen
  }, [activeSource, steam, versions])
  const positions = useMemo(() => layoutRadarItems(items.map((item) => ({ key: `${item.kind}-${item.id}`, version: item.version, created: item.created, current: item.current }))), [items])
  return <div className="console-radar-visual"><div className="console-radar-top"><span>VERSION RADAR</span><b>{items.length} 个版本</b></div><div className="console-radar"><div className="radar-grid-ring ring-a" /><div className="radar-grid-ring ring-b" /><div className="radar-axis horizontal"><i /></div><div className="radar-axis vertical"><i /></div><div className="radar-sweep" />{items.map((item, index) => {
    const position = positions[index] ?? { left: 50, top: 50 }
    return <button key={`${item.kind}-${item.id}`} className={`radar-blip ${item.current ? 'current' : ''} ${item.kind === 'Steam' ? 'steam' : ''} ${item.healthy ? '' : 'unhealthy'}`} style={{ left: `${position.left}%`, top: `${position.top}%`, animationDelay: `${index * 180}ms` }} aria-disabled={!item.healthy} onDoubleClick={() => { if (item.healthy) item.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(item.id) }} onKeyDown={(event) => { if (event.key === 'Enter' && item.healthy) item.kind === 'Steam' ? onSteamActivate() : onFrozenActivate(item.id) }} aria-label={`${item.name}，${item.healthy ? '双击或按 Enter 切换' : '当前版本不可切换'}`}><span className="radar-dot" /><span className="radar-tooltip"><b>{item.name}</b><small>版本 {item.version}</small><em>{item.current ? '当前中心' : item.healthy ? formatDate(item.created) : '不可切换'}</em></span></button>
  })}</div><small className="console-radar-hint">悬停识别 · 双击或按 Enter 切换</small></div>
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
          ] as Array<[ModCenterFilter, string]>).map(([id, label]) => <button className={filter === id ? 'active' : ''} key={id} onClick={() => setFilter(id)}><span>{label}</span><b>{filterCounts[id]}</b></button>)}</div></div>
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
  const appearance = useAppearance()
  const { motionEnabled } = appearance
  const tasks = useTaskFeed(activeView === 'tasks')
  const activeJobs = tasks.jobs.filter(isOngoing)
  const currentMigration = activeJobs.find(job => job.kind === 'migration')
  const [quickStart, setQuickStart] = useState(() => window.localStorage.getItem('pz-quick-start') === 'true')
  const [quickRequested, requestQuick] = useState(false)
  const updates = useUpdates()
  const [overlay, setOverlay] = useState(() => localStorage.getItem('vault-game-overlay') === 'true')
  const [secondary, setSecondary] = useState(() => localStorage.getItem('vault-overlay-secondary') === 'true')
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
  const [modsLoading, setModsLoading] = useState(false)
  const [analysisMode, setAnalysisMode] = useState<'integrity' | 'compatibility'>('integrity')
  const [integrityReport, setIntegrityReport] = useState<IntegrityReport | null>(null)
  const [integrityLoading, setIntegrityLoading] = useState(false)
  const [compatibilityReport, setCompatibilityReport] = useState<CompatibilityReport | null>(null)
  const [compatibilityLoading, setCompatibilityLoading] = useState(false)
  const [showAnalysisResponsibilities, setShowAnalysisResponsibilities] = useState(false)
  const [isTerminalOpen, setTerminalOpen] = useState(previewMode?.get('terminal') === 'open')
  const [showTerminal, setShowTerminal] = useState(() => previewMode?.get('terminal') === 'open' || window.localStorage.getItem('pz-vault-show-terminal') === 'true' || window.localStorage.getItem('pz-vault-show-recent-activity') === 'true')
  const [showVersionRadar, setShowVersionRadar] = useState(() => previewMode?.get('versionView') === 'radar' || window.localStorage.getItem('pz-vault-version-registry-view') === 'radar')
  const [steam, setSteam] = useState<SteamInstallation | null>(null)
  const [maintenanceSection, setMaintenanceSection] = useState<'version-control' | 'integrity' | 'share' | 'saves' | 'increment' | 'servers' | 'shareV2' | 'dedup' | 'thin' | 'repair' | 'mod-repair' | 'memory' | 'targeted'>('version-control')
  const [shareSource, setShareSource] = useState<{ target: string; server?: string }>()
  const [migrationMode, setMigrationMode] = useState<MigrationMode>('SafeCopy')
  const [migrationSourceType, setMigrationSourceType] = useState<MigrationSourceType>('Steam')
  const [migrationSourceId, setMigrationSourceId] = useState('')
  const [migrationLabel, setMigrationLabel] = useState('')
  const [migrationPreview, setMigrationPreview] = useState<MigrationPreview | null>(null)
  const [migrationBusy, setMigrationBusy] = useState(false)
  const [versionImportBusy, setVersionImportBusy] = useState(false)
  const [shareBusy, setShareBusy] = useState<'create' | 'inspect' | 'install' | null>(null)
  const [shareInspection, setShareInspection] = useState<SharePackageInspection | null>(null)
  const [saveProtection, setSaveProtection] = useState(() => window.localStorage.getItem('pz-vault-save-protection') === 'true')
  const [showSaveOnboarding, setShowSaveOnboarding] = useState(() => previewMode?.get('onboarding') === 'open' || (!import.meta.env.DEV && window.localStorage.getItem('pz-vault-save-onboarding-seen') !== 'true'))
  const isHelpOpen = Boolean(activeHelpTopic)
  const hasBlockingModal = showSaveOnboarding || isHelpOpen || isModsDrawerOpen || isDrawerOpen || commandPaletteOpen

  const refresh = useCallback(async () => {
    const [nextSnapshot, nextVersions, nextSteam] = await Promise.all([window.vault.getSnapshot(), window.vault.listVersions(), window.vault.detectSteam()])
    setSnapshot(nextSnapshot)
    setVersions(nextVersions)
    setSteam(nextSteam)
  }, [])

  useEffect(() => { void refresh() }, [refresh])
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
    const modal = showSaveOnboarding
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
  }, [showSaveOnboarding, isHelpOpen, isModsDrawerOpen, isDrawerOpen, commandPaletteOpen])
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (document.querySelector('.command-palette')) {
          setCommandPaletteOpen(false)
          setCommandQuery('')
          return
        }
        if (document.querySelector('[aria-modal="true"]')) return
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
  }, [])
  useEffect(() => {
    if (!snapshot?.managerRoot) {
      setMigrationPreview(null)
      return
    }
    const request = { sourceType: migrationSourceType, sourceId: migrationSourceType === 'Frozen' ? migrationSourceId : undefined, mode: migrationMode, label: migrationLabel || undefined, protectSaves: saveProtection }
    let active = true
    setMigrationPreview(null)
    void window.vault.previewMigration(request).then((preview) => { if (active) setMigrationPreview(preview) }).catch(error => {
      if (active) setMigrationPreview({ mode: migrationMode, canRun: false, sourceLabel: '', sourcePath: null, targetPath: null, warnings: [String(error)], steps: [] })
    })
    return () => { active = false }
  }, [snapshot?.managerRoot, migrationSourceType, migrationSourceId, migrationMode, migrationLabel, saveProtection, versions])

  const chooseRoot = async (): Promise<void> => {
    const next = await window.vault.chooseManagerRoot()
    setSnapshot(next)
    setVersions(await window.vault.listVersions())
    if (next.isHealthy) {
      setNotice({ kind: 'success', text: '冻结环境已连接' })
      setDrawerOpen(true)
    } else if (next.managerRoot) {
      setNotice({ kind: 'success', text: '版本库目录已就绪，可以从 Steam 原版创建首个受管版本' })
    }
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
    window.localStorage.setItem('pz-vault-show-terminal', String(next))
  }

  const toggleVersionRadar = (): void => {
    const next = !showVersionRadar
    setShowVersionRadar(next)
    window.localStorage.setItem('pz-vault-version-registry-view', next ? 'radar' : 'list')
  }

  const updateSaveProtection = (enabled: boolean): void => {
    setSaveProtection(enabled)
    window.localStorage.setItem('pz-vault-save-protection', String(enabled))
    window.localStorage.setItem('pz-vault-save-onboarding-seen', 'true')
    setShowSaveOnboarding(false)
  }

  const migrateVersion = async (): Promise<void> => {
    const action: LauncherAction = migrationMode === 'Deduplicate' ? 'MigrateDedup' : migrationMode === 'SafeCopy' ? 'MigrateSafe' : 'MigrateFast'
    setMigrationBusy(true)
    setBusyAction(action)
    setLastResult(null)
    setTerminalOpen(false)
    setActiveView('tasks')
    try {
      const result = await window.vault.executeMigration({ sourceType: migrationSourceType, sourceId: migrationSourceType === 'Frozen' ? migrationSourceId : undefined, mode: migrationMode, label: migrationLabel || undefined, protectSaves: saveProtection })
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
      setCurrentMods(await window.vault.listCurrentMods())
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
  const consoleVersionTools = <section className="console-version-tools single enter delay-3"><button onClick={openSaveCenter}><div className="console-tool-icon blue"><Database /></div><span><b>存档中心</b><small>选择世界、备份与恢复</small></span><ChevronRight /></button></section>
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
  const navigationCommands = [
    { view: 'console' as const, label: '控制台', detail: '当前版本、启动与环境状态', icon: LayoutDashboard },
    { view: 'mods' as const, label: 'MOD 中心', detail: '浏览证据、依赖与启用清单', icon: Database },
    { view: 'versions' as const, label: '版本集合', detail: '切换、导入与检查登记版本', icon: Boxes },
    { view: 'zombiebuddy' as const, label: '组件管理', detail: 'ZombieBuddy、Java 扩展和内存设置', icon: Puzzle },
    { view: 'tasks' as const, label: '任务中心', detail: '后台进度、暂停、恢复与历史记录', icon: ListChecks },
    { view: 'downloads' as const, label: 'MOD 下载', detail: '查找来源、导入 ZIP 和管理安装', icon: Download },
    { view: 'sessions' as const, label: '会话诊断', detail: '启动记录、退出状态和闪退证据', icon: Activity },
    { view: 'maintenance' as const, label: '维护工具', detail: '迁移、完整性、兼容性与共享包', icon: Wrench },
    { view: 'help' as const, label: '帮助中心', detail: '查看完整操作教程', icon: BookOpen },
    { view: 'settings' as const, label: '设置', detail: '界面、存档保护与日志', icon: Settings2 }
  ]
  const normalizedCommandQuery = commandQuery.trim().toLocaleLowerCase('zh-CN')
  const filteredCommands = normalizedCommandQuery
    ? navigationCommands.filter((command) => `${command.label} ${command.detail} ${command.view}`.toLocaleLowerCase('zh-CN').includes(normalizedCommandQuery))
    : navigationCommands
  const navigateTo = (view: AppView, query = ''): void => {
    setWorkshopId(undefined)
    setMissingMod(query)
    setActiveView(view)
    setCommandPaletteOpen(false)
    setCommandQuery('')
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
  const migrationCanRun = Boolean(migrationPreview?.canRun)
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
            <button className={`nav-item ${activeView === 'help' ? 'active' : ''}`} aria-current={activeView === 'help' ? 'page' : undefined} onClick={() => navigateTo('help')}><BookOpen /><span>帮助</span><i /></button>
            <button className="nav-item" onClick={openEnvironment}><FolderCog /><span>版本详情</span></button>
          </nav>
          <div className="sidebar-foot">
            <div className="engine-chip"><span className="pulse-dot" /><div><b>ENGINE ONLINE</b><span>{snapshot?.enginePath ? 'PowerShell + Native' : 'Native Vault Core'}</span></div></div>
            <button className={`icon-button ${activeView === 'settings' ? 'active' : ''}`} aria-label="设置" onClick={() => navigateTo('settings')}><Settings2 /></button>
          </div>
        </aside>

        <main className="main-content" ref={mainContentRef}>
          <div className="view-stage" key={activeView}>
          {activeView === 'console' ? (
            <>
              <section className="page-heading console-heading enter"><div><span className="eyebrow">PROJECT ZOMBOID / BUILD VAULT</span><h1>幸存者控制台</h1></div>{environmentButton}</section>
              {snapshot && <WorldLibrary key={workspaceTarget} target={workspaceTarget} preferredPath={worldPath} preferredSaveId={activeWorld?.saveId}
                quickStart={quickStart} onOpen={openWorld} changed={refreshPreservation} />}
              {snapshot && <RuntimeGuide snapshot={snapshot} versions={versions} steam={steam} saveProtection={saveProtection} open={guideAction} />}
              {!snapshot ? (
                <div className="loading-state"><LoaderCircle className="spin" />正在读取环境</div>
              ) : snapshot.activeSource === 'Steam' ? steam?.detected ? (
                <><section className="hero-panel enter delay-1"><div className="hero-glow" /><div className="hero-content"><div className="status-pill success"><span />当前版本 · STEAM</div><h2>Steam 原版</h2><div className="build-line"><span>版本 {steam.version}</span><i /><span>Build {steam.buildId}</span></div><p className="hero-description">用 Steam 原版进入游戏，在游戏内新建或选择世界。</p><div className="hero-actions"><button className="launch-button" disabled={isBusy} onClick={() => openGuard()}>{busyAction === 'Launch' ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}<span><b>启动当前版本</b><small>STEAM MANAGED</small></span></button><button className="secondary-button" onClick={() => setDrawerOpen(true)}><PanelRightOpen />版本详情</button></div></div><ConsoleVersionRadar versions={versions} steam={steam} activeSource={snapshot.activeSource} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} /></section>{steamMetricGrid}{consoleVersionTools}</>
              ) : (
                <section className="empty-state enter delay-1"><div className="radar"><span /><span /><span /><ShieldAlert /></div><span className="eyebrow">STEAM NOT DETECTED</span><h2>没有找到 Project Zomboid 原版</h2><p>{steam?.issue ?? '正在检测 Steam 与 AppID 108600。'}</p><button className="primary-button" onClick={() => void refresh()}><RefreshCw />重新检测</button></section>
              ) : (
                <>
                  <section className="hero-panel enter delay-1">
                    <div className="hero-glow" /><div className="hero-content"><div className={`status-pill ${status.tone}`}><span />{status.text}</div><VersionName name={currentDisplayName} variant="hero" /><div className="build-line"><span>版本 {snapshot.config?.Version ?? '未知'}</span><i /><span>Build {snapshot.config?.BuildID ?? '—'}</span></div><p className="hero-description">启动此版本，在游戏内新建或手动选择世界。</p>{snapshot.issue && <div className="issue-line"><CircleAlert />{snapshot.issue}</div>}<div className="hero-actions"><button className="launch-button" disabled={!snapshot.isHealthy || isBusy} onClick={() => openGuard()}>{busyAction === 'Launch' ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}<span><b>启动当前版本</b><small>ISOLATED MODE</small></span></button><button className="secondary-button" onClick={() => setDrawerOpen(true)}><PanelRightOpen />版本详情</button></div></div>
                    <ConsoleVersionRadar versions={versions} steam={steam} activeSource={snapshot.activeSource} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} />
                  </section>
                  <section className="metric-grid enter delay-2">
                    <article className="metric-card"><div className="metric-icon safe"><ShieldCheck /></div><div><span>环境状态</span><strong>{snapshot.isHealthy ? '安全隔离' : '配置异常'}</strong><small>{snapshot.isHealthy ? '核心路径检查通过' : '需要重新定位环境'}</small></div><CheckCircle2 className={snapshot.isHealthy ? 'ok' : 'muted'} /></article>
                    <button className="metric-card interactive" onClick={() => void openMods()}><div className="metric-icon"><Database /></div><div><span>有效模组</span><strong>{snapshot.config?.EffectiveModCount ?? '—'}</strong><small>点击查看模组名称与标识</small></div><Gamepad2 className="muted" /></button>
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
              <section className="page-heading enter"><div><span className="eyebrow">GLOBAL VERSION REGISTRY</span><h1>版本集合</h1><p>集中登记 Steam 原版、所有管理器制作版本和外部导入版本；迁移目标目录不再限制这里的可见范围。</p></div><div className="page-heading-actions"><button className="secondary-button" disabled={versionImportBusy} onClick={() => void importExternalVersion()}>{versionImportBusy ? <LoaderCircle className="spin" /> : <PackageOpen />}导入外部版本</button><button className="secondary-button" onClick={() => void chooseRoot()}><FolderCog />设置迁移目标目录</button></div></section>
              {showVersionRadar ? <VersionRadar versions={versions} steam={steam} activeSource={snapshot?.activeSource ?? 'Steam'} onFrozenActivate={(id) => void activateVersion(id)} onSteamActivate={() => void activateSteam()} /> : <section className="version-grid enter delay-1">
                <article className={`version-card version-list-card ${steam?.detected ? '' : 'unavailable'} ${snapshot?.activeSource === 'Steam' ? 'active' : ''}`} role={steam?.detected ? 'button' : undefined} tabIndex={steam?.detected ? 0 : -1} aria-disabled={!steam?.detected} onClick={steam?.detected ? () => openVersionDetails({ kind: 'Steam' }) : undefined} onKeyDown={steam?.detected ? (event) => { if (event.key === 'Enter') openVersionDetails({ kind: 'Steam' }) } : undefined}><div className="version-list-main"><div className="version-badge">ST</div><div className="version-identity"><VersionName name="Steam 原版" /><div className="version-build">版本 {steam?.version ?? '未知'} · Build {steam?.buildId ?? '—'}</div></div><div className="version-hover-details"><span>来源 <b>Steam 自动登记</b></span><span>Workshop <b>{steam?.workshopProjectCount ?? '—'}</b></span><span>更新时间 <b>{formatDate(steam?.installedAt)}</b></span></div><button className={`tool-action ${snapshot?.activeSource === 'Steam' ? '' : 'primary'}`} disabled={!steam?.detected || snapshot?.activeSource === 'Steam' || switchingId !== null} onClick={(event) => { event.stopPropagation(); void activateSteam() }}>{switchingId === 'steam-original' ? <LoaderCircle className="spin" /> : snapshot?.activeSource === 'Steam' ? <CheckCircle2 /> : <RefreshCw />}{snapshot?.activeSource === 'Steam' ? '当前' : '切换'}</button><ChevronRight className="version-open-icon" /></div></article>
                {versions.map((version) => <article className={`version-card version-list-card ${version.isActive ? 'active' : ''} ${version.isHealthy ? '' : 'unavailable'} ${version.shareInstallStatus === 'Quarantined' ? 'quarantined' : ''}`} key={version.id} role="button" tabIndex={0} onClick={() => openVersionDetails({ kind: 'Frozen', id: version.id })} onKeyDown={(event) => { if (event.key === 'Enter') openVersionDetails({ kind: 'Frozen', id: version.id }) }}><div className="version-list-main"><div className="version-badge">PZ</div><div className="version-identity"><VersionName name={version.name} /><div className="version-build">版本 {version.version} · Build {version.buildId ?? '—'}</div></div><div className="version-hover-details"><span>来源 <b>{version.shareInstallStatus === 'Verified' ? '共享包验证安装' : version.shareInstallStatus === 'Quarantined' ? '共享包隔离' : version.origin === 'External' ? '外部导入' : '管理器制作'}</b></span><span>有效模组 <b>{version.effectiveModCount ?? '—'}</b></span><span>登记时间 <b>{formatDate(version.registeredAt ?? version.created)}</b></span></div><button className={`tool-action ${version.isActive ? '' : 'primary'}`} disabled={version.isActive || !version.isHealthy || switchingId !== null} onClick={(event) => { event.stopPropagation(); void activateVersion(version.id) }}>{switchingId === version.id ? <LoaderCircle className="spin" /> : version.isActive ? <CheckCircle2 /> : <RefreshCw />}{version.shareInstallStatus === 'Quarantined' ? '已隔离' : version.isActive ? '当前' : '切换'}</button><ChevronRight className="version-open-icon" /></div></article>)}
                {!versions.length && <div className="version-empty compact"><Boxes /><h2>还没有登记冻结版本</h2><p>可以从 Steam 创建第一个版本，或导入包含 metadata\\freeze.json 的外部冻结版本目录。</p><div className="version-empty-actions"><button className="primary-button" onClick={() => { setMaintenanceSection('version-control'); setActiveView('maintenance') }}><ArrowRight />开始版本控制</button><button className="secondary-button" onClick={() => void importExternalVersion()}><PackageOpen />导入外部版本</button></div></div>}
              </section>}
            </>
          ) : activeView === 'maintenance' ? (
            <>
              <section className="page-heading enter"><div><span className="eyebrow">VAULT OPERATIONS</span><h1>维护工具</h1><p>管理版本、保护存档、检查 MOD 组合与共享清单。</p></div><button className="secondary-button" onClick={() => void chooseRoot()}><FolderCog />{snapshot?.managerRoot ? '更换管理目录' : '选择管理目录'}</button></section>
              <div className="maintenance-mode-tabs p1-tabs enter delay-1"><button className={maintenanceSection === 'version-control' ? 'active' : ''} onClick={() => setMaintenanceSection('version-control')}><Boxes />版本控制</button><button className={maintenanceSection === 'integrity' ? 'active' : ''} onClick={() => setMaintenanceSection('integrity')}><ClipboardCheck />完整性与兼容性</button><button className={maintenanceSection === 'share' ? 'active' : ''} onClick={() => setMaintenanceSection('share')}><PackageOpen />共享包 v1</button>
                <button data-utility="saves" className={maintenanceSection === 'saves' ? 'active' : ''} onClick={() => setMaintenanceSection('saves')}><Archive />存档中心</button>
                <button data-utility="increment" className={maintenanceSection === 'increment' ? 'active' : ''} onClick={() => setMaintenanceSection('increment')}><GitBranch />增量迁移</button>
                <button data-utility="servers" className={maintenanceSection === 'servers' ? 'active' : ''} onClick={() => setMaintenanceSection('servers')}><Server />服务器管理</button>
                <button data-utility="shareV2" className={maintenanceSection === 'shareV2' ? 'active' : ''} onClick={() => { setShareSource(undefined); setMaintenanceSection('shareV2') }}><ShieldCheck />配置共享 v2</button>
                <button data-utility="dedup" className={maintenanceSection === 'dedup' ? 'active' : ''} onClick={() => setMaintenanceSection('dedup')}><Database />去重仓库</button>
                <button data-utility="thin" className={maintenanceSection === 'thin' ? 'active' : ''} onClick={() => setMaintenanceSection('thin')}><Boxes />薄版维护</button>
                <button data-utility="repair" className={maintenanceSection === 'repair' ? 'active' : ''} onClick={() => setMaintenanceSection('repair')}><Wrench />游戏补缺</button>
                <button data-utility="mod-repair" className={maintenanceSection === 'mod-repair' ? 'active' : ''} onClick={() => setMaintenanceSection('mod-repair')}><Wrench />MOD 修复</button>
                <button data-utility="memory" className={maintenanceSection === 'memory' ? 'active' : ''} onClick={() => setMaintenanceSection('memory')}><MemoryStick />内存与显存</button>
                <button data-utility="targeted" className={maintenanceSection === 'targeted' ? 'active' : ''} onClick={() => setMaintenanceSection('targeted')}><Activity />定向维护</button>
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
              ) : maintenanceSection === 'saves' ? (
                <SaveWorkspace scope={worldPath} initialSaveId={activeWorld?.saveId} select={selectWorld} route={routeWorld} key={workspaceTarget} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} cache={isSteamCurrent ? steam?.cachePath ?? undefined : snapshot?.config?.CachePath} legacy={snapshot?.config?.BackupPath} />
              ) : maintenanceSection === 'increment' ? (
                <IncrementWorkspace workshopId={workshopId} key={workspaceTarget + (workshopId ?? '')} target={workspaceTarget} label={currentDisplayName} changed={refreshPreservation} versions={versions} workshop={!!steam?.workshopPath} />
              ) : maintenanceSection === 'version-control' ? <section className="migration-workflow enter delay-2">
                <div className="workflow-header"><div><span className="eyebrow">NEW MANAGED VERSION</span><h2>创建受管版本</h2><p>明确选择来源、迁移模式和目标库。每次执行都会创建新的版本目录，不要求目标中预先存在文件。</p></div><div className={`workflow-ready ${migrationPreview?.canRun ? 'ready' : ''}`}><span />{migrationPreview?.canRun ? '可以执行' : '等待配置'}</div></div>
                {currentMigration && <section className="tc-current"><JobMeter job={currentMigration} /><button className="secondary-button" onClick={() => navigateTo('tasks')}>在任务中心管理</button></section>}
                <div className="workflow-progress" aria-label="迁移配置进度"><div className={migrationStepClass(1)}><span>{migrationSourceReady ? <CheckCircle2 /> : '1'}</span><p><b>选择来源</b><small>{migrationSourceReady ? '来源已识别' : '等待选择'}</small></p></div><i /><div className={migrationStepClass(2)}><span>{migrationSourceReady ? <CheckCircle2 /> : '2'}</span><p><b>选择模式</b><small>{migrationMode === 'SafeCopy' ? '完整复制' : migrationMode === 'Deduplicate' ? '去重冻结版' : '快速薄版本'}</small></p></div><i /><div className={migrationStepClass(3)}><span>{migrationCanRun ? <CheckCircle2 /> : '3'}</span><p><b>确认执行</b><small>{migrationCanRun ? '预检已通过' : migrationDestinationReady ? '检查迁移条件' : '填写名称与目录'}</small></p></div></div>
                <div className={`workflow-step ${migrationStepClass(1)}`}><div className="step-index">{migrationSourceReady ? <CheckCircle2 /> : '1'}</div><div className="step-body"><h3>选择迁移来源</h3><p>来源可以是实时 Steam 原版，也可以是健康的完整或去重冻结版。</p><div className="choice-grid source-choices"><button className={migrationSourceType === 'Steam' ? 'selected' : ''} onClick={() => { setMigrationSourceType('Steam'); setMigrationSourceId('') }}><div className="choice-icon steam"><span>ST</span></div><div><b>Steam 原版</b><small>{steam?.detected ? `${steam.version} · Build ${steam.buildId}` : steam?.issue ?? '正在检测'}</small></div>{migrationSourceType === 'Steam' && <CheckCircle2 />}</button><button className={migrationSourceType === 'Frozen' ? 'selected' : ''} disabled={!migrationSources.length} onClick={() => { setMigrationSourceType('Frozen'); setMigrationSourceId((current) => migrationSources.some(v => v.id === current) ? current : migrationSources[0]?.id || '') }}><div className="choice-icon"><Boxes /></div><div><b>已有冻结版本</b><small>{migrationSources.length ? `${migrationSources.length} 个版本可选` : '暂无可用来源'}</small></div>{migrationSourceType === 'Frozen' && <CheckCircle2 />}</button></div>{migrationSourceType === 'Frozen' && <label className="field-label">具体来源<select value={migrationSourceId} onChange={(event) => setMigrationSourceId(event.target.value)}><option value="">请选择冻结版本</option>{migrationSources.map((version) => <option value={version.id} key={version.id}>{version.name} · {version.version} · Build {version.buildId ?? '—'}{version.isActive ? '（当前）' : ''}</option>)}</select></label>}</div></div>
                <div className={`workflow-step ${migrationStepClass(2)}`}><div className="step-index">{migrationSourceReady ? <CheckCircle2 /> : '2'}</div><div className="step-body"><h3>选择迁移模式</h3><p>薄版本依赖基础版本。去重版在同一库中共享只读游戏资源，可恢复为独立副本。</p><div className="choice-grid mode-choices"><button className={migrationMode === 'SafeCopy' ? 'selected' : ''} onClick={() => setMigrationMode('SafeCopy')}><div className="choice-icon"><Copy /></div><div><b>安全完整复制</b><small>游戏、MOD、配置和存档全部独立</small><em>可独立归档</em></div>{migrationMode === 'SafeCopy' && <CheckCircle2 />}</button><button className={migrationMode === 'FastLink' ? 'selected risk' : 'risk'} onClick={() => setMigrationMode('FastLink')}><div className="choice-icon amber"><Zap /></div><div><b>快速薄版本</b><small>引用游戏核心与启用 MOD，仅复制存档和配置</small><em>低空间占用</em></div>{migrationMode === 'FastLink' && <CheckCircle2 />}</button>
                  <button data-migration="dedup" className={migrationMode === 'Deduplicate' ? 'selected' : ''} onClick={() => setMigrationMode('Deduplicate')}><div className="choice-icon"><Database /></div><div><b>去重冻结版</b><small>共享相同游戏文件，MOD 和存档独立</small><em>多版本节省空间</em></div>{migrationMode === 'Deduplicate' && <CheckCircle2 />}</button></div></div></div>
                <div className={`workflow-step ${migrationStepClass(3)}`}><div className="step-index">{migrationCanRun ? <CheckCircle2 /> : '3'}</div><div className="step-body"><h3>命名并确认迁移位置</h3><p>名称是所有页面显示的主标题；游戏版本号和 Build 只作为技术信息。完成后会自动登记并切换到新版本。</p><div className="destination-row"><div><span>版本管理目录</span><code>{snapshot?.managerRoot ?? '尚未选择'}</code></div><button className="secondary-button" onClick={() => void chooseRoot()}><FolderCog />更换</button></div><label className="field-label">版本名称（必填）<input value={migrationLabel} onChange={(event) => setMigrationLabel(event.target.value)} placeholder="例如：长期生存主档、怀旧模组服" required /></label>{migrationPreview && <div className={`migration-preview ${migrationPreview.canRun ? 'ready' : 'blocked'}`}><div className="migration-preview-heading"><div><span>{migrationPreview.canRun ? <CheckCircle2 /> : <ShieldAlert />}</span><p><b>{migrationPreview.canRun ? '执行前检查已经通过' : '还有条件需要处理'}</b><small>{migrationPreview.canRun ? '以下内容是本次操作将实际执行的范围。' : '阅读黄色提示，修正后系统会自动重新预检。'}</small></p></div><em>{migrationMode === 'SafeCopy' ? '完整复制' : migrationMode === 'Deduplicate' ? '去重冻结版' : '快速薄版本'}</em></div><div className="preview-path"><span>计划目标</span><code>{migrationPreview.targetPath ?? '尚未生成'}</code></div>{migrationPreview.analysis && <div className="migration-storage-analysis"><div><span>预计新增</span><b>{formatBytes(migrationPreview.analysis.estimatedWriteBytes)}</b><small>{migrationPreview.analysis.copiedMutableFiles} 个独立文件</small></div><div><span>引用游戏核心</span><b>{formatBytes(migrationPreview.analysis.sourceGameBytes)}</b><small>{migrationPreview.analysis.sourceGameFiles} 个文件</small></div><div><span>挂接启用 MOD</span><b>{formatBytes(migrationPreview.analysis.referencedModBytes)}</b><small>{migrationPreview.analysis.referencedModRoots} 个根目录</small></div><div className="saved"><span>预计节省</span><b>{formatBytes(migrationPreview.analysis.estimatedSavedBytes)}</b><small>相对完整复制</small></div></div>}{migrationPreview.space && <div className={`migration-space-check ${migrationPreview.space.sufficient ? 'sufficient' : 'insufficient'}`}><HardDrive /><div><b>{migrationPreview.space.sufficient ? '磁盘空间满足要求' : '磁盘空间不足，已阻止执行'}</b><span>预计写入 {formatBytes(migrationPreview.space.requiredBytes)} · 安全余量 {formatBytes(migrationPreview.space.reserveBytes)} · 当前可用 {formatBytes(migrationPreview.space.availableBytes)}</span></div></div>}<div className="preview-plan"><span>执行顺序</span>{migrationPreview.steps.map((step, index) => <div className="preview-step" key={step}><span>{index + 1}</span>{step}</div>)}</div>{migrationPreview.warnings.map((warning) => <div className="preview-warning" key={warning}><ShieldAlert />{warning}</div>)}</div>}<button className={`migration-execute ${migrationPreview?.canRun ? 'ready' : ''}`} disabled={!migrationPreview?.canRun || migrationBusy} onClick={() => void migrateVersion()}>{migrationBusy ? <LoaderCircle className="spin" /> : migrationPreview?.canRun ? <Play /> : <ArrowRight />}{migrationBusy ? '正在创建版本，请勿关闭启动器' : migrationPreview?.canRun ? '确认并创建受管版本' : '完成上方配置后即可执行'}</button></div></div>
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
              <section className="page-heading enter"><div><span className="eyebrow">SURVIVOR GUIDE</span><h1>帮助中心</h1><p>选择一个主题打开完整教程，按步骤完成配置、迁移、检查或故障恢复。</p></div></section>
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
                secondary={secondary} toggleSecondary={() => { localStorage.setItem('vault-overlay-secondary', String(!secondary)); setSecondary(!secondary) }}
                toggleQuick={() => { localStorage.setItem('pz-quick-start', String(!quickStart)); setQuickStart(!quickStart) }}
                toggleOverlay={() => { localStorage.setItem('vault-game-overlay', String(!overlay)); setOverlay(!overlay) }} />
              <section className="settings-panel enter delay-1"><div className="settings-heading"><div className="settings-icon"><SlidersHorizontal /></div><div><h2>界面模块</h2><p>选择启动器中需要显示的附加信息。</p></div></div><button className={`setting-row ${showVersionRadar ? 'enabled' : ''}`} role="switch" aria-checked={showVersionRadar} onClick={toggleVersionRadar}><div><b>版本管理使用雷达</b><span>开启时显示相对版本雷达；关闭后改用单列版本清单。</span></div><span className="toggle" aria-hidden="true"><i /></span></button><button className={`setting-row ${showTerminal ? 'enabled' : ''}`} role="switch" aria-checked={showTerminal} onClick={toggleTerminal}><div><b>启用“终端”抽屉</b><span>开启后，左侧会出现终端入口；点击入口打开或关闭，不会因鼠标经过而弹出。</span></div><span className="toggle" aria-hidden="true"><i /></span></button></section>
              <section className="settings-panel enter delay-2"><div className="settings-heading"><div className="settings-icon amber"><Archive /></div><div><h2>存档保护</h2><p>控制版本迁移前是否额外保存可恢复的安全快照。</p></div></div><button className={`setting-row ${saveProtection ? 'enabled' : ''}`} role="switch" aria-checked={saveProtection} onClick={() => updateSaveProtection(!saveProtection)}><div><b>迁移前创建存档安全快照</b><span>开启后，在复制或复用开始前备份 Saves、数据库与根配置。无论是否开启，可变数据都不会参与硬链接或共享。</span></div><span className="toggle" aria-hidden="true"><i /></span></button><div className="retention-note"><ShieldAlert /><span><b>不会在第三次启动后自动删除</b><small>“启动三次即删除”无法证明三次游戏均正常退出。当前版本保留快照，后续加入明确确认后再清理。</small></span></div></section>
              <section className="settings-panel compact enter delay-3"><div className="settings-heading"><div className="settings-icon"><ScrollText /></div><div><h2>操作日志</h2><p>查看创建、校验、启动和备份的历史日志文件。</p></div></div><button className="secondary-button" onClick={() => void window.vault.openLogs()}><FolderOpen />打开日志目录</button></section>
              <section className="settings-panel compact enter delay-3"><div className="settings-heading"><div className="settings-icon neutral"><ShieldCheck /></div><div><h2>版本管理目录</h2><p>当前目录：{snapshot?.managerRoot ?? '尚未配置'}</p></div></div><button className="secondary-button" onClick={() => void chooseRoot()}><FolderCog />重新选择管理器目录</button></section>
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
          <header><Search /><input data-autofocus value={commandQuery} onChange={(event) => setCommandQuery(event.target.value)} placeholder="搜索页面或功能…" aria-label="搜索页面或功能" /><kbd>ESC</kbd></header>
          <div className="command-results"><span className="command-group-label">导航到</span>{filteredCommands.length ? filteredCommands.map((command) => { const Icon = command.icon; return <button key={command.view} className={activeView === command.view ? 'current' : ''} onClick={() => navigateTo(command.view)}><span className="command-icon"><Icon /></span><span><b>{command.label}</b><small>{command.detail}</small></span>{activeView === command.view ? <i>当前</i> : <ArrowRight />}</button> }) : <div className="command-empty"><Search /><b>没有匹配的功能</b><span>试试“版本”“MOD”或“维护”。</span></div>}</div>
          <footer><span><kbd>Ctrl</kbd><kbd>K</kbd> 随时打开</span><small>所有导航都不会自动执行文件操作</small></footer>
        </section>
      </div>}

      <div className={`drawer-backdrop ${isDrawerOpen ? 'open' : ''}`} aria-hidden={!isDrawerOpen} inert={!isDrawerOpen} onMouseDown={(event) => { if (event.currentTarget === event.target) { setDrawerOpen(false); setDetailSelection(null) } }}>
        <aside className="environment-drawer" ref={detailDrawerRef} role="dialog" aria-modal="true" aria-label="版本详情" tabIndex={-1}>
          <header className="drawer-header"><div><span className="eyebrow">VERSION DETAILS</span><h2>版本详情</h2></div><button className="icon-button" onClick={() => { setDrawerOpen(false); setDetailSelection(null) }} aria-label="关闭详情"><X /></button></header>
          {detailIsCurrent && detailHealthy && detailFrozen?.origin === 'Managed' && detailFrozen.storageMode !== 'ThinReference' &&
            <button className="secondary-button zb-drawer-link" data-zb="open" onClick={() => {
              setDrawerOpen(false)
              setDetailSelection(null)
              navigateTo('zombiebuddy')
            }}><Puzzle />管理本版 ZombieBuddy</button>}
          <div className="drawer-scroll"><div className={`drawer-health ${detailHealthy ? 'healthy' : 'warning'}`}><ShieldCheck /><div><b>{detailHealthTitle}</b><span>{detailHealthText}</span></div></div><div className="drawer-version"><div className={`drawer-monogram ${detailIsSteam ? 'steam' : ''}`}>{detailIsSteam ? 'ST' : 'PZ'}</div><div><span>{detailBuildKind}</span><h3>{detailName}</h3><small>版本 {detailTechnicalVersion ?? '未知'} · Build {detailBuildId ?? '—'}</small></div></div><section className="drawer-section"><h4>版本摘要</h4><dl><div><dt>有效模组</dt><dd>{detailIsSteam ? '由 Steam 管理' : detailFrozen?.effectiveModCount ?? '—'}</dd></div><div><dt>Workshop 项目</dt><dd>{detailIsSteam ? steam?.workshopProjectCount ?? '—' : detailFrozen?.workshopProjectCount ?? '—'}</dd></div><div><dt>{detailIsSteam ? '清单更新' : '冻结时间'}</dt><dd>{formatDate(detailIsSteam ? steam?.installedAt : detailFrozen?.created)}</dd></div></dl></section><section className="drawer-section"><h4>文件位置</h4>{detailIsSteam ? <><div className="path-item"><span>Steam 游戏</span><code>{compactPath(steam?.gamePath)}</code></div><div className="path-item"><span>Workshop</span><code>{compactPath(steam?.workshopPath)}</code></div><div className="path-item"><span>用户数据</span><code>{compactPath(steam?.cachePath)}</code></div></> : <><div className="path-item"><span>版本目录</span><code>{compactPath(detailFrozen?.freezeRoot)}</code></div><div className="path-item"><span>{detailFrozen?.storageMode === 'ThinReference' ? '引用游戏' : '冻结游戏'}</span><code>{compactPath(detailFrozen?.gamePath)}</code></div><div className="path-item"><span>独立缓存</span><code>{compactPath(detailFrozen?.cachePath)}</code></div><div className="path-item"><span>备份目录</span><code>{compactPath(detailFrozen?.backupPath)}</code></div></>}</section></div>
          <footer className="drawer-footer"><button className="secondary-button" disabled={!detailHealthy} onClick={openCurrentVersionPath}><FolderOpen />打开版本目录</button><button className="launch-button compact" disabled={!detailHealthy || isBusy || switchingId !== null} onClick={() => { if (detailIsCurrent) openGuard(); else if (detailIsSteam) void activateSteam(); else if (detailFrozen) void activateVersion(detailFrozen.id) }}>{detailIsCurrent ? <Play fill="currentColor" /> : <RefreshCw />}{detailIsCurrent ? '启动当前版本' : '切换到此版本'}</button></footer>
        </aside>
      </div>
      <div className={`drawer-backdrop ${isModsDrawerOpen ? 'open' : ''}`} aria-hidden={!isModsDrawerOpen} inert={!isModsDrawerOpen} onMouseDown={(event) => { if (event.currentTarget === event.target) setModsDrawerOpen(false) }}>
        <aside className="environment-drawer mods-drawer" ref={modsDrawerRef} role="dialog" aria-modal="true" aria-label="有效模组" tabIndex={-1}>
          <header className="drawer-header"><div><span className="eyebrow">ACTIVE MODS</span><h2>有效模组</h2><small>{currentDisplayName}</small></div><button className="icon-button" onClick={() => setModsDrawerOpen(false)} aria-label="关闭模组列表"><X /></button></header>
          <div className="drawer-scroll mods-drawer-scroll">
            <div className="mods-overview"><div className="drawer-monogram"><Boxes /></div><div><b>{modsLoading ? '正在识别模组…' : `${currentMods.length} 个模组`}</b><span>名称来自模组自身的 mod.info；Workshop 编号仅作为辅助标识。</span></div></div>
            {modsLoading ? <div className="drawer-loading"><LoaderCircle className="spin" />正在读取模组名称</div> : currentMods.length ? <div className="mod-list">{currentMods.map((mod, index) => <article className="mod-list-item" key={mod.key}><div className="mod-index">{String(index + 1).padStart(2, '0')}</div><div className="mod-copy"><b>{mod.name}</b><span>{mod.modId ? `MOD ID · ${mod.modId}` : '未声明 MOD ID'}</span></div><div className={`mod-source ${mod.source === 'Local' ? 'local' : ''}`}>{mod.workshopId ? `WS ${mod.workshopId}` : '本地'}</div></article>)}</div> : <div className="mods-empty"><Boxes /><b>没有识别到模组</b><span>当前版本的模组目录为空，或其中没有可读取的模组。</span></div>}
          </div>
          <footer className="drawer-footer mods-footer"><span>快速列表只显示名称与标识；完整关系请进入 MOD 中心。</span><button className="secondary-button" onClick={() => { setModsDrawerOpen(false); setActiveView('mods') }}><Database />MOD 中心</button><button className="secondary-button" onClick={() => void openMods()}><RefreshCw />重新扫描</button></footer>
        </aside>
      </div>
      {showTerminal && <><button className={`terminal-float-button ${isTerminalOpen ? 'open' : ''}`} aria-hidden={hasBlockingModal} inert={hasBlockingModal} aria-expanded={isTerminalOpen} aria-controls="operation-terminal" onClick={() => setTerminalOpen((value) => !value)} aria-label={isTerminalOpen ? '关闭终端' : '打开终端'}><SquareTerminal /><span>终端</span></button><aside id="operation-terminal" className={`terminal-drawer ${isTerminalOpen ? 'open' : ''}`} aria-hidden={!isTerminalOpen || hasBlockingModal} inert={!isTerminalOpen || hasBlockingModal} aria-label="操作终端"><header><div><span className="eyebrow">VAULT TERMINAL</span><h2>操作终端</h2></div><div className="terminal-header-actions"><button className="icon-button" onClick={() => setTerminalOpen(false)} aria-label="关闭终端"><X /></button></div></header><div className="terminal-body"><div className="terminal-status"><span className={`terminal-dot ${isBusy ? 'running' : lastResult?.ok === false ? 'error' : ''}`} /><div><b>{isBusy ? '正在执行' : lastResult ? '操作已结束' : '终端待命'}</b><small>{terminalAction ?? '等待选择操作'}</small></div></div><div className="terminal-screen"><div className="terminal-command"><span className="prompt">pz-vault&gt;</span> {terminalAction ? terminalAction.toLowerCase() : 'idle'}</div>{terminalAction ? <>{terminalPlan.map((step, index) => <div className="terminal-plan" key={step}><span>[PLAN {String(index + 1).padStart(2, '0')}]</span>{step}</div>)}{isBusy && <div className="terminal-running"><span>[RUNNING]</span>PowerShell 引擎正在执行，请等待返回结果……</div>}{lastResult && <><div className={lastResult.ok ? 'terminal-complete' : 'terminal-error'}><span>[{lastResult.ok ? 'DONE' : 'ERROR'}]</span>{lastResult.message} · {formatDate(lastResult.finishedAt)}</div><pre>{lastResult.output || '操作完成，没有额外输出。'}</pre></>}</> : <div className="terminal-idle">[IDLE] 请选择启动、校验或备份操作。</div>}</div></div><footer><button className="secondary-button" onClick={() => void refresh()}><RefreshCw />刷新环境</button><button className="secondary-button" onClick={() => setActiveView('settings')}><Settings2 />终端设置</button></footer></aside></>}
      {showSaveOnboarding && <div className="onboarding-backdrop"><section className="save-onboarding" ref={onboardingDialogRef} role="dialog" aria-modal="true" aria-label="存档保护设置" tabIndex={-1}><div className="onboarding-icon"><ShieldAlert /></div><span className="eyebrow">FIRST START / SAVE SAFETY</span><h2>迁移前是否创建存档安全快照？</h2><p>启用后，每次创建受管版本前，启动器会先备份来源的 <code>Saves</code>、数据库与根配置，再开始复制或快速复用。</p><div className="onboarding-warning"><CircleAlert /><span><b>存档属于不可共享的可变数据</b><small>无论是否启用额外快照，存档和运行时缓存都会保持独立，绝不参与硬链接或共享。</small></span></div><p className="onboarding-footnote">建议开启。启动器不会因为“成功启动三次”就自动删除旧文件；在无法确认游戏正常退出前，自动删除不是安全实践。</p><div className="onboarding-actions"><button className="secondary-button" onClick={() => updateSaveProtection(false)}>暂不开启</button><button className="primary-button" onClick={() => updateSaveProtection(true)}><ShieldCheck />开启安全快照</button></div></section></div>}
      {notice && <div className={`toast ${notice.kind}`}>{notice.kind === 'success' ? <CheckCircle2 /> : <CircleAlert />}<span>{notice.text}</span></div>}
    </div>
  )
}
