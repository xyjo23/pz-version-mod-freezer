import { promises as fs } from 'node:fs'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { fromBufferPromise } from 'yauzl'
import { checkedDirectory, inspectPath, sha } from './incremental-files'
import { zombieCatalog } from './zombiebuddy-catalog'

type Fingerprint = { bytes: number; hash: string }
type Release = typeof zombieCatalog[number]

// GitHub architecture: runtime files and the prebuilt DLL in the tag ZIP,
// JAR in the release. A changed source ZIP needs deliberate review, even if
// GitHub only recompressed it. Never accept the latest installer EXE here.
const tags: Record<Release['version'], Fingerprint & { signature?: Fingerprint }> = {
  '2.3.4': { bytes: 1_375_102, hash: '5EA9AD765DE824393079A9BB5B5E7DFCFE070B0DBCC9192E9698916DC8BB9624' },
  '2.3.3': {
    bytes: 1_375_113, hash: 'BDD3A9BA74696CEDE1AFBC444716AEF2371C59472C00E5A882EC296BC6680DE3',
    signature: { bytes: 171, hash: 'A5940FACCF25853256406B96089AD6BC284D33C60482624835BCA695ABCC2002' }
  }
}

const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
async function download(source: string, pin: Fingerprint): Promise<Buffer> {
  // Keep slow connections alive while payload bytes are arriving.
  const idle = new AbortController()
  const timer = setTimeout(() => idle.abort(), 60_000)
  try {
    return await transfer(source, pin, idle.signal, () => timer.refresh())
  } catch (error) {
    if (idle.signal.aborted) throw new Error('ZombieBuddy 下载已连续 60 秒未收到数据，请稍后重试。')
    throw error
  } finally { clearTimeout(timer) }
}

async function transfer(source: string, pin: Fingerprint, signal: AbortSignal, progress: () => void) {
  let url = new URL(source)
  for (let n = 0; n <= 3; n++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (n === 0 ? !['github.com', 'codeload.github.com'].includes(url.hostname) : !assetHosts.has(url.hostname))) {
      throw new Error('ZombieBuddy 下载被重定向到非官方地址。')
    }
    const response = await fetch(url.href, {
      signal, redirect: 'manual', credentials: 'omit',
      headers: { 'User-Agent': 'Project-Zomboid-Vault', 'Accept-Encoding': 'identity' }
    }).catch(() => { throw new Error('无法连接 GitHub 获取 ZombieBuddy，请重试或使用本机来源。') })
    if (response.status !== 200) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) throw new Error('ZombieBuddy 官方下载失败，HTTP ' + response.status)
      try { url = new URL(location, url) } catch { throw new Error('ZombieBuddy 下载重定向无效。') }
      continue
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('ZombieBuddy 下载结果为空。')
    try {
      const length = response.headers.get('content-length')
      if (length !== null && Number(length) !== pin.bytes) throw new Error('ZombieBuddy 下载长度与官方记录不符。')
      const bytes = Buffer.alloc(pin.bytes)
      let received = 0
      for (;;) {
        const { done, value } = await reader.read().catch(() => { throw new Error('ZombieBuddy 下载中断，请重试。') })
        if (done) break
        if (received + value.length > pin.bytes) throw new Error('ZombieBuddy 下载超过预期长度。')
        if (value.length) progress()
        bytes.set(value, received)
        received += value.length
      }
      if (received !== pin.bytes || sha(bytes) !== pin.hash) throw new Error('ZombieBuddy 下载内容与已核验的文件指纹不符。')
      return bytes
    } finally { await reader.cancel().catch(() => undefined) }
  }
  throw new Error('ZombieBuddy 下载重定向过多。')
}

// Only explicit runtime paths from the pinned tags can become files.
// Exclude the 41 symlink, build scripts, source code and other tools.
const runtimePaths = [
  'LICENSE.txt', 'authors.json', '42/icon_128.png', '42/icon_256.png', '42/mod.info',
  '42/media/lua/client/ZombieBuddy.lua', '42/media/lua/client/ZombieBuddy_Options.lua',
  'common/media/lua/shared/Translate/EN/UI.json', 'common/media/lua/shared/Translate/EN/UI_EN.txt',
  ...['osx', 'osx_2x', 'win', 'win_2x'].map(id => 'common/media/ui/zb_steam_options_' + id + '.png')
]
async function runtimeFiles(release: Release, source: Buffer) {
  const prefix = 'ZombieBuddy-' + release.version + '/'
  const allowed = new Map(runtimePaths.map(name => [prefix + name, name]))
  allowed.set(prefix + 'java/build/libs/zbNative.dll', 'libs/zbNative.dll')
  const files = new Map<string, Buffer>()
  const zip = await fromBufferPromise(source, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount > 1024) throw new Error('ZombieBuddy 官方包条目过多。')
    for await (const entry of zip.eachEntry()) {
      const name = allowed.get(entry.fileName)
      if (!name) continue
      const kind = (entry.externalFileAttributes >>> 16) & 0xf000
      if (files.has(name) || (kind && kind !== 0x8000) || (entry.externalFileAttributes & 0x410) || entry.isEncrypted() ||
          ![0, 8].includes(entry.compressionMethod) || entry.uncompressedSize > 256 * 1024) {
        throw new Error('ZombieBuddy 官方包运行文件异常。')
      }
      const data = Buffer.alloc(entry.uncompressedSize)
      let offset = 0
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        if (offset + chunk.length > data.length) throw new Error('ZombieBuddy 解包超出预期长度。')
        data.set(chunk, offset)
        offset += chunk.length
      }
      if (offset !== data.length || crc32(data) !== entry.crc32) throw new Error('ZombieBuddy 解包校验失败。')
      files.set(name, data)
    }
  } finally { zip.close() }
  const dll = files.get('libs/zbNative.dll')
  if (files.size !== allowed.size || dll?.length !== release.dllBytes || sha(dll) !== release.dll) {
    throw new Error('ZombieBuddy 官方包缺少运行文件或原生加载器不匹配。')
  }
  return files
}

// parent is an existing private staging directory chosen by the main process.
// Return the MOD directory for normal import and verification, never execute it.
export async function stageOfficialZombieBuddy(version: string, parent: string): Promise<string> {
  const release = zombieCatalog.find(item => item.version === version)
  if (!release) throw new Error('不支持的 ZombieBuddy 版本。')
  await checkedDirectory(parent)
  const root = path.join(parent, 'WS3619862853__ZombieBuddy')
  if (await inspectPath(root)) throw new Error('ZombieBuddy 暂存目录已存在，不会覆盖。')
  const tag = tags[release.version]
  const prefix = 'https://github.com/zed-0xff/ZombieBuddy/releases/download/v' + release.version + '/'
  const source = await download('https://codeload.github.com/zed-0xff/ZombieBuddy/zip/refs/tags/v' + release.version, tag)
  const files = await runtimeFiles(release, source)
  files.set('libs/ZombieBuddy.jar', await download(prefix + 'ZombieBuddy.jar', { bytes: release.jarBytes, hash: release.jar }))
  if (tag.signature) files.set('libs/ZombieBuddy.jar.zbs', await download(prefix + 'ZombieBuddy.jar.zbs', tag.signature))

  await checkedDirectory(parent)
  await fs.mkdir(root, { mode: 0o700 })
  const created = await inspectPath(root)
  if (!created?.isDirectory()) throw new Error('ZombieBuddy 暂存目录不可用。')
  try {
    for (const [name, data] of files) {
      const file = path.join(root, name)
      const folder = path.dirname(file)
      await checkedDirectory(folder, true)
      await fs.mkdir(folder, { recursive: true })
      await checkedDirectory(folder)
      await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 })
    }
    return root
  } catch (error) {
    await checkedDirectory(parent)
    const current = await inspectPath(root)
    if (current?.isDirectory() && current.dev === created.dev && current.ino === created.ino) {
      await fs.rm(root, { recursive: true, force: true })
    }
    throw error
  }
}
