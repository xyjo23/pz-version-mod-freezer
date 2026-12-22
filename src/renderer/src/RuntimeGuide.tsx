import { Activity, ArrowRight, BookOpen, Boxes, ChevronDown, CircleCheck, Database, FolderCog, HardDrive, Layers, MemoryStick, Puzzle, ShieldCheck, Wrench } from 'lucide-react'
import { useState } from 'react'
import type { FreezeVersionSummary, LauncherSnapshot, SteamInstallation } from '../../shared/types'
import './RuntimeGuide.css'

export type GuideAction = 'choose' | 'setup' | 'guard' | 'settings' | 'versions' | 'version-control'
  | 'saves' | 'targeted' | 'integrity' | 'compatibility' | 'repair' | 'mod-repair' | 'thin' | 'dedup'
  | 'memory' | 'mods' | 'zombiebuddy' | 'sessions' | 'downloads'

type Navigation = { open(action: GuideAction): void }
type GuideProps = Navigation & {
  snapshot: LauncherSnapshot
  versions: FreezeVersionSummary[]
  steam: SteamInstallation | null
  saveProtection: boolean
}
type Route = [action: GuideAction, label: string]

function Actions({ links, open }: Navigation & { links: Route[] }) {
  return <div className="rg-links">{links.map(([action, label]) =>
    <button key={action} data-guide-action={action} onClick={() => open(action)}>{label}<ArrowRight /></button>
  )}</div>
}

export function RuntimeGuide({ snapshot, versions, steam, saveProtection, open }: GuideProps) {
  const library = !!snapshot.managerRoot
  const registered = versions.some(version => version.isHealthy && version.shareInstallStatus !== 'Quarantined')
  const current = snapshot.activeSource === 'Frozen' && snapshot.isHealthy && !!snapshot.config
  const ready = current || (snapshot.activeSource === 'Steam' && !!steam?.detected)
  const [expanded, setExpanded] = useState(!library && !registered)
  const next = !library ? '先选择版本管理目录' : !registered ? '创建或导入第一个冻结版'
    : !current ? '切换到可用的冻结版' : '备份存档、核对 MOD 与启动检查'
  const steps: { title: string; detail: string; done?: boolean; links: Route[] }[] = [
    {
      title: '准备版本库', done: library,
      detail: snapshot.managerRoot ?? '选择独立目录存放游戏副本和备份，避开 Steam 安装目录。',
      links: library ? [['setup', '首次配置说明']] : [['choose', '选择管理目录'], ['setup', '配置说明']]
    },
    {
      title: '创建或切换版本', done: current,
      detail: current ? '当前是冻结版，游戏更新前可在此保留独立副本。'
        : steam?.detected ? '从 Steam 创建副本，或在版本管理中导入已有冻结版。' : '可导入已有冻结版。若从 Steam 创建，请先检查安装位置。',
      links: registered || !steam?.detected || !library
        ? [['versions', '版本管理'], ['version-control', '创建副本']]
        : [['version-control', '创建副本'], ['versions', '导入已有版本']]
    },
    {
      title: '保护存档',
      detail: '迁移前额外快照' + (saveProtection ? '已开启' : '未开启') + '。修改 MOD 前，可为要玩的世界单独备份。',
      links: ready && library ? [['saves', '存档中心'], ['settings', '快照设置']] : [['settings', '快照设置']]
    },
    {
      title: '检查后启动',
      detail: '在 MOD 中心选择世界，核对依赖和顺序。启动守卫会先列出需要处理的问题。',
      links: ready ? [['mods', 'MOD 中心'], ['guard', '启动检查']] : [['targeted', '排查环境问题']]
    }
  ]
  return <section className="runtime-guide enter" data-workspace="runtime-guide">
    <div className="rg-bar">
      <button data-guide="toggle" aria-expanded={expanded} aria-controls="runtime-guide-steps" onClick={() => setExpanded(!expanded)}>
        <BookOpen /><b>新手引导</b><span>{next}</span><ChevronDown />
      </button>
      <button data-guide="maintenance" onClick={() => open('targeted')}><Wrench />定向维护</button>
    </div>
    <ol id="runtime-guide-steps" hidden={!expanded}>
      {steps.map(({ title, detail, done, links }, index) => <li key={title}>
        <h3>{done ? <CircleCheck aria-label="已就绪" /> : <span>{index + 1}</span>}{title}</h3>
        <p>{detail}</p>
        <Actions links={links} open={open} />
      </li>)}
    </ol>
  </section>
}

type MaintenanceProps = Navigation & {
  snapshot: LauncherSnapshot | null
  active?: FreezeVersionSummary
  label: string
}

function fileRoute(snapshot: LauncherSnapshot | null, active?: FreezeVersionSummary): { detail: string; link: Route } {
  if (snapshot?.activeSource === 'Steam') return {
    detail: 'Steam 管理原版文件。先查看完整性检查范围，再决定是否通过 Steam 验证。',
    link: ['integrity', '完整性分析']
  }
  if (active?.origin !== 'Managed' || active.shareInstallStatus === 'Quarantined') return {
    detail: '请先确认副本的登记、路径和隔离状态。外部副本不能直接补缺。',
    link: ['versions', '版本管理']
  }
  if (active.storageMode === 'ThinReference') return {
    detail: '薄版依赖基础版文件，先核对引用，再预览重新绑定或生成独立副本。',
    link: ['thin', '薄版维护']
  }
  if (active.storageMode === 'Deduplicated') return {
    detail: '本版使用共享资源。先核对去重仓库，补缺前须还原为独立副本。',
    link: ['dedup', '去重仓库']
  }
  return {
    detail: '从本地同版来源预览缺失文件。补缺保留现有文件，已改动的文件需另行核对。',
    link: ['repair', '游戏补缺']
  }
}

export function RuntimeMaintenance({ snapshot, active, label, open }: MaintenanceProps) {
  const files = fileRoute(snapshot, active)
  const frozen = snapshot?.activeSource === 'Frozen' && !!snapshot.config
  const routes: { title: string; Icon: typeof Activity; detail: string; links: Route[] }[] = [
    { title: '游戏文件缺失或引用失效', Icon: HardDrive, detail: files.detail,
      links: files.link[0] === 'integrity' ? [files.link] : [files.link, ['integrity', '完整性分析']] },
    { title: 'MOD 缺失、冲突或顺序异常', Icon: Layers, detail: '先查看当前世界的依赖与来源，再补齐缺项或调整顺序。',
      links: [['mod-repair', 'MOD 修复'], ['compatibility', '兼容性分析'], ['mods', 'MOD 中心'], ['downloads', '查找 MOD']] },
    { title: '存档打不开或需要回退', Icon: Database, detail: '在存档中心核对世界与备份时间。恢复前请先保护当前进度。',
      links: snapshot?.managerRoot ? [['saves', '存档中心']] : [['choose', '选择管理目录']] },
    { title: '启动闪退或卡在加载页', Icon: Activity, detail: '查看本次会话的异常与上次正常启动的差异，再重新检查启动条件。',
      links: [['sessions', '会话诊断'], ['guard', '启动检查']] },
    { title: '内存不足或频繁卡顿', Icon: MemoryStick, detail: frozen ? '先核对内存相关错误，再调整本版的初始堆与最大堆。' : 'Steam 原版使用自身的启动设置。切换到冻结版后可独立调整堆内存。',
      links: frozen ? [['memory', 'Java 内存'], ['sessions', '会话诊断']] : [['sessions', '会话诊断'], ['versions', '版本管理']] },
    { title: 'ZombieBuddy 或 Java 扩展异常', Icon: Puzzle, detail: '检查安装、启用和文件复核状态。可在组件管理中预览修复或停用插件。',
      links: [['zombiebuddy', '组件管理']] }
  ]
  return <section className="runtime-targeted enter" data-workspace="runtime-targeted">
    <header><div><h2>按问题选择工具</h2><p>{label} · 打开工具后再检查或确认修改。</p></div>
      <button className="secondary-button" onClick={() => open('versions')}><Boxes />版本管理</button>
    </header>
    {snapshot?.issue && frozen && <p className="rg-caution"><ShieldCheck />{snapshot.issue}</p>}
    {!snapshot?.managerRoot && <button className="secondary-button" onClick={() => open('choose')}><FolderCog />选择管理目录</button>}
    <div className="rg-routes">{routes.map(({ title, Icon, detail, links }) => <article key={title}>
      <h3><Icon />{title}</h3><p>{detail}</p><Actions links={links} open={open} />
    </article>)}</div>
  </section>
}
