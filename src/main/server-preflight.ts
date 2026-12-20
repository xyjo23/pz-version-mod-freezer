import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ServerCheck, ServerPort, ServerSettings } from '../shared/server-management'

export type LocalNetwork = {
  UDP?: number[]
  TCP?: number[]
  profiles?: { name: string; enabled: string; inbound: string }[]
}

// Fixed local queries only. Never interpolate a configuration, bind a socket,
// request elevation, alter firewall state, or send packets to a host.
const query = String.raw`
$ErrorActionPreference = "Stop"
$result = @{}
try {
  $ip = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
  $result.UDP = @($ip.GetActiveUdpListeners() | ForEach-Object { $_.Port })
  $result.TCP = @($ip.GetActiveTcpListeners() | ForEach-Object { $_.Port })
} catch {}
try {
  $result.profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object {
    @{ name = [string]$_.Name; enabled = [string]$_.Enabled; inbound = [string]$_.DefaultInboundAction }
  })
} catch {}
ConvertTo-Json -InputObject $result -Depth 4 -Compress
`

export async function inspectLocalNetwork(): Promise<LocalNetwork> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return {}
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', query], {
    windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024
  })
  return JSON.parse(stdout)
}

export function preflightReport({ ini }: ServerSettings, evidence: LocalNetwork, warnings: string[]): ServerCheck {
  const ports: ServerPort[] = []
  const messages = [...warnings]
  const add = (key: string, protocol: ServerPort['protocol'], fallback: number) => {
    const configured = ini[key]
    const port = Number(configured ?? fallback)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      messages.push(key + ' 端口值无效，未检查。')
      return
    }
    if (configured === undefined) messages.push(key + ' 未指定，按 ' + port + ' 预检。')
    const listeners = evidence?.[protocol]
    const valid = Array.isArray(listeners) && listeners.every(p => Number.isInteger(p) && p >= 0 && p <= 65535)
    ports.push({ key, protocol, port, state: valid ? (listeners.includes(port) ? 'busy' : 'free') : 'unknown' })
  }
  add('DefaultPort', 'UDP', 16261)
  add('UDPPort', 'UDP', 16262)
  if (ini.RCONPort && ini.RCONPort !== '0') add('RCONPort', 'TCP', 0)
  const firewall = (['Domain', 'Private', 'Public'] as const).map((name, index) => {
    const profile = Array.isArray(evidence?.profiles) ? evidence.profiles.find(p => p?.name === name) : null
    const enabled = profile?.enabled === 'True' ? '已启用' : profile?.enabled === 'False' ? '未启用' : '状态未知'
    const inbound = profile?.inbound === 'Allow' ? '允许' : profile?.inbound === 'Block' ? '阻止' : '未知'
    return ['域', '专用', '公用'][index] + ' · ' + enabled + ' · 默认入站' + inbound
  })
  return { at: new Date().toISOString(), ports, firewall, warnings: messages }
}
