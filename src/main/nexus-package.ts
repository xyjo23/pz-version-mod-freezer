import { promises as fs } from 'node:fs'
import type { DownloadTask, NexusPackageReport } from '../shared/mod-download'
import { withPackage } from './mod-package-archive'
import { discoverLocalMods } from './mod-resolver'
import { DownloadError } from './mod-download-error'

// This check can run without a selected game. Reuse the installer's exact
// archive validation and both hash checks, extracting only manifests into
// disposable storage. The result grants no installation permissions.
export async function reviewNexusPackage(base: string, archive: string, task: DownloadTask, version?: string): Promise<NexusPackageReport> {
  const { source, status, sha256, repository, repositoryId, assetId } = task
  if (source !== 'Nexus' || status !== 'completed' || repository !== 'projectzomboid' ||
      !repositoryId || !assetId || ![repositoryId, assetId].every(id => /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id))) ||
      !sha256 || !/^[A-F0-9]{64}$/.test(sha256)) {
    throw new DownloadError('请选择已下载并校验的 Nexus ZIP。')
  }
  if (version !== undefined && (typeof version !== 'string' || !/^\d{2}(?:\.\d{1,3}){0,2}$/.test(version))) {
    throw new DownloadError('无法核对目标版本。')
  }
  try {
    return await withPackage(base, archive, sha256, async (dir, luaFiles) => {
      const roots = (await fs.readdir(dir, { withFileTypes: true })).filter(item => item.isDirectory()).length
      const mods = version ? await discoverLocalMods(dir, version, true) : []
      const candidates = mods.map(({ record, metadataPath }) => {
        const { sourceIssue, sourceUncertainty, modId } = record
        const issue = sourceIssue ? '此版本无法加载该目录的 mod.info。'
          : sourceUncertainty ? '游戏版本范围或版本层无法确认。'
          : !modId || /[;,\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(modId) ? '未找到可核对的 Mod ID。'
          : mods.filter(mod => mod.record.modId === modId && !mod.record.sourceIssue).length > 1 ? '同包内的 Mod ID 重复。'
          : null
        const layer = metadataPath?.split(/[\\/]/).at(-2)
        return {
          modId: modId && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(modId) ? modId.slice(0, 200) : null,
          layer: layer && /^(?:common|\d{2}(?:\.\d+){0,2})$/i.test(layer) ? layer : null,
          issue
        }
      })
      return { taskId: task.id, sha256, gameVersion: version ?? null, roots, luaFiles, candidates }
    }, 'metadata')
  } catch (error) {
    // Do not forward raw library exceptions, ZIP filenames or local paths.
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('压缩包含可执行内容')) {
      throw new DownloadError('此 ZIP 含不受支持的文件名、可执行内容或嵌套压缩包。Java 类、JAR 和 DLL 无法通过标准 MOD 安装。请选择作者提供的标准 MOD ZIP。')
    }
    if (message.startsWith('未找到 mod.info')) {
      throw new DownloadError('未发现 mod.info 或包内超过 100 个 MOD。请在 Nexus 文件页核对是否选中了完整 MOD 包。')
    }
    if (message.startsWith('下载包不存在') || message.startsWith('解压期间')) {
      throw new DownloadError('本地 ZIP 缺失或内容已变化。请重新核对文件并下载。')
    }
    throw new DownloadError('无法核对 Nexus 包。请检查 ZIP 结构、文件完整性和临时空间。')
  }
}
