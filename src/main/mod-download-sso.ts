import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { DownloadError } from './mod-download-error'

// https://github.com/Nexus-Mods/sso-integration-demo (protocol 2).
// The application reference must be issued to this app by Nexus. The renderer
// supplies neither an application name nor an endpoint or connection ID.
export const hasNexusApplication = (slug: unknown): slug is string =>
  typeof slug === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug)

export type SocketFactory = (url: string) => Pick<WebSocket, 'on' | 'send' | 'ping' | 'terminate'>
const connect: SocketFactory = url => new WebSocket(url, {
  followRedirects: false, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 16_384
})

export function authorizeNexus(slug: string, openExternal: (url: string) => Promise<void>,
  signal: AbortSignal, socketFor: SocketFactory = connect): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!hasNexusApplication(slug)) return reject(new DownloadError('此版本未配置 Nexus 官方应用标识。'))
    const cancelled = '本次 Nexus 登录已取消。'
    if (signal.aborted) return reject(new DownloadError(cancelled))
    const id = randomUUID()
    let socket: ReturnType<SocketFactory>
    try { socket = socketFor('wss://sso.nexusmods.com') }
    catch { return reject(new DownloadError('无法建立安全的 Nexus 授权连接。')) }

    // Only a fresh handshake may precede a key. Reconnection deliberately
    // starts a new request. No connection token or SSO URL is persisted.
    let state: 'connecting' | 'hello' | 'waiting' | 'closed' = 'connecting'
    const abort = () => finish(cancelled)
    const failed = () => finish('Nexus 登录连接已断开，请重新登录。')
    const invalid = () => finish('Nexus 未接受本次授权或返回的数据无效。')
    const deadline = setTimeout(() => finish('Nexus 登录超时，请重试。'), 180_000)
    const keepAlive = setInterval(() => {
      if (state === 'waiting') try { socket.ping() } catch { failed() }
    }, 30_000)
    function finish(message: string, key?: string) {
      if (state === 'closed') return
      state = 'closed'
      clearTimeout(deadline)
      clearInterval(keepAlive)
      signal.removeEventListener('abort', abort)
      try { socket.terminate() } catch { /* Transport may already be gone. */ }
      if (key) resolve(key)
      else reject(new DownloadError(message))
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.on('error', failed)
    socket.on('close', failed)
    socket.on('open', () => {
      if (state !== 'connecting') return
      state = 'hello'
      try { socket.send(JSON.stringify({ id, token: null, protocol: 2 })) } catch { failed() }
    })
    socket.on('message', (bytes, binary) => {
      if (state === 'closed') return
      if (binary || !Buffer.isBuffer(bytes) || bytes.length > 16_384) return invalid()
      try {
        const { success, data, error } = JSON.parse(bytes.toString('utf8'))
        if (success !== true || error != null || !data) return invalid()
        if (state === 'hello' && typeof data.connection_token === 'string' &&
            /^[!-~]{1,2048}$/.test(data.connection_token) && !('api_key' in data)) {
          state = 'waiting'
          const query = new URLSearchParams({ id, application: slug })
          void openExternal('https://www.nexusmods.com/sso?' + query).catch(() => finish('无法打开 Nexus 官方授权页。'))
        } else if (state === 'waiting' && !('connection_token' in data) &&
            typeof data.api_key === 'string' && /^[!-~]{12,1024}$/.test(data.api_key)) finish('', data.api_key)
        else invalid()
      } catch { invalid() }
    })
  })
}
