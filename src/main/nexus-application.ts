// The only publishable Nexus setting is the application reference issued to
// this launcher. Do not read environment variables in the installed program.
export const hasNexusApplication = (slug: unknown): slug is string =>
  typeof slug === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug)

export function nexusApplicationForBuild(manifest: unknown, env: NodeJS.ProcessEnv): string | null {
  const supplied = env.PZ_VAULT_NEXUS_APPLICATION
  const required = env.PZ_VAULT_REQUIRE_NEXUS_SSO
  if (required !== undefined && required !== '0' && required !== '1') {
    throw new Error('PZ_VAULT_REQUIRE_NEXUS_SSO 仅接受 0 或 1。')
  }
  if (manifest != null && supplied !== undefined && manifest !== supplied) {
    throw new Error('Nexus 构建标识与项目清单不一致，请核对获批标识。')
  }
  const slug = supplied ?? manifest
  if (slug == null && required !== '1') return null
  if (!hasNexusApplication(slug)) throw new Error('缺少或无法识别 Nexus 应用标识。仅填写获批的公开标识。')
  return slug
}
