export const frozenLaunchArguments = (argumentsFromConfig: string[] | undefined, cachePath: string): string[] => {
  const result: string[] = []
  let hasCacheDirectory = false
  for (const rawArgument of argumentsFromConfig ?? []) {
    const argument = rawArgument.trim()
    if (!argument || argument.toLowerCase() === '-nosteam') continue
    if (argument.toLowerCase().startsWith('-cachedir=')) {
      if (!hasCacheDirectory) result.push(`-cachedir=${cachePath}`)
      hasCacheDirectory = true
      continue
    }
    result.push(argument)
  }
  if (!hasCacheDirectory) result.push(`-cachedir=${cachePath}`)
  return result
}

// Applied at dispatch time only. Never persist the override in a freeze,
// archive or Steam configuration. PZ consumes the folder list as a second
// argument. A later duplicate can silently restore Workshop precedence.
// A server INI can be selected automatically for analysis. It does not
// connect the client to that server, so it must not change search paths.
export function frozenModLaunch(args: readonly string[], cachePath: string) {
  const separator = args.indexOf('--')
  const app = args.slice(separator + 1)
  const network = app.some(arg => /^(?:[+-]connect|-coop(?:admin)?|-server(?:name)?|-join)(?:$|[=\s])/i.test(arg))
  if (network) return { args: [...args], localModsOnly: false }
  if (app.includes('--')) throw new Error('启动参数包含重复的 JVM 分隔符。')
  const kept: string[] = []
  const isSource = /^-modfolders(?:$|[=\s])/i
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (/^-cachedir=/i.test(arg)) continue
    if (!isSource.test(arg)) {
      kept.push(arg)
      continue
    }
    // A dangling option must not swallow --, -debug or another managed flag.
    if (/^-modfolders$/i.test(arg) && /^(?:workshop|steam|mods)(?:\s*,\s*(?:workshop|steam|mods))*$/i.test(args[i + 1] ?? '')) i++
  }
  // Keep the managed pair ahead of any legacy switch that consumes a value.
  kept.splice(kept.indexOf('--') + 1, 0, '-cachedir=' + cachePath, '-modfolders', 'mods')
  return { args: kept, localModsOnly: true }
}
