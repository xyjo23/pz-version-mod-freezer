import type { DownloadTask, NexusPackageReport } from '../../shared/mod-download'
import type { ManagedMod, PackagePlan } from '../../shared/mod-package'
import { newerModVersion } from '../../shared/mod-download-plan'

export function NexusPackageReview({ report, task, canInstall, preview, dismiss, busy }: {
  report: NexusPackageReport; task: DownloadTask; canInstall: boolean; busy: boolean
  preview(): void; dismiss(): void
}) {
  const eligible = report.candidates.filter(item => !item.issue).length
  return <article className="la-card dl-plan" data-download="nexus-report">
    <div className="la-split"><h2>标准包检查</h2>
      <button className="la-link" disabled={busy} onClick={dismiss}>关闭</button></div>
    <p><b>{task.name}</b> · Nexus 项目 {task.repositoryId} · 文件 {task.assetId} · 版本 {task.version}</p>
    <p>{report.roots} 个 MOD 目录 · {report.luaFiles} 个 Lua 文件
      {report.gameVersion ? ' · 游戏 ' + report.gameVersion + ' 可识别 ' + eligible + ' 项' : ' · 请切换到受管游戏版本以匹配版本层'}</p>
    {!!report.candidates.length && <div className="dl-scroll">
      {report.candidates.map((item, index) => <div className="dl-item" key={index}>
        <div><b>{item.modId ?? '未识别 ID'}</b>{item.layer && <small>清单目录 · {item.layer}</small>}</div>
        <span className={item.issue ? 'caution' : 'ok'}>{item.issue || '已识别清单'}</span>
      </div>)}
    </div>}
    <details><summary>本地 SHA-256 复核一致</summary><code>{report.sha256}</code></details>
    <p>本次只解包清单，未运行代码。摘要用于核对本地缓存。安装预览会完整解包并检查依赖、目标和冲突。</p>
    {canInstall && <button className="la-main" disabled={busy} data-download="nexus-preview"
      onClick={preview}>进入安装预览</button>}
  </article>
}

export function NexusUpgradeReview({ plan }: { plan: PackagePlan }) {
  const task = plan.task
  if (task.source !== 'Nexus') return null
  return <section className="dl-missing" data-download="nexus-origin">
    <b>Nexus 项目 {task.repositoryId} · 文件 {task.assetId} · 版本 {task.version}</b>
    <p>已核对本地 ZIP 摘要。Nexus 未提供独立的 SHA-256，请核对作者与文件用途。</p>
    {plan.items.map(({ id, modId, update, blocker }) => {
      if (!update || blocker) return null
      const old = update.task
      const higher = old.assetId !== task.assetId && newerModVersion(old.version, task.version)
      return <details key={id}>
        <summary>{modId} · 文件 {old.assetId} → {task.assetId} · {higher ? '版本号较高' : old.assetId === task.assetId
          ? '同号文件内容有变化，请核对来源' : '未确认是更高版本，请核对变体和降级风险'}</summary>
        <p>当前 {old.version} · 本地 SHA-256</p><code>{old.sha256}</code>
        <p>待装 {task.version} · 本地 SHA-256</p><code>{task.sha256}</code>
        <p>确认替换后会保留当前版本，之后可从受管安装回滚。</p>
      </details>
    })}
  </section>
}

export function NexusRollbackReview({ mod }: { mod: ManagedMod }) {
  const before = mod.previous?.nexus
  if (!before || mod.task.source !== 'Nexus') return null
  return <section className="dl-missing" data-download="nexus-rollback">
    <b>{mod.modId} · Nexus 项目 {before.project} · 文件 {mod.task.assetId} → {before.file}</b>
    <p>当前 {mod.task.version} · 恢复 {mod.previous?.version}。使用受管备份，确认时将重新核对原目录和备份。</p>
    <details><summary>核对两份原始 ZIP 的本地 SHA-256</summary>
      <p>当前</p><code>{mod.task.sha256}</code>
      <p>恢复后</p><code>{before.sha256}</code>
    </details>
  </section>
}
