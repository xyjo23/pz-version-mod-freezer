import { normalizeModId } from './mod-resolver'

export const impactId = (value: string) => normalizeModId(value.trim().replace(/^['"]|['"]$/g, ''))
export const impactKey = (value: string) => impactId(value).toLowerCase()
export const validImpactKey = (key: string) => !!key && key.length <= 512 && !/[,;=:/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(key)
const displayId = (value: string) => /^[\p{L}\p{N}_ .()+-]{1,64}$/u.test(value) ? value.slice(0, 26) : '（ID 已省略）'

// Only the aliases of the selected workshop item may cross versions. A
// dependency found in one cache cannot establish a chain in a different one.
export class WorkshopDeclarations {
  private readonly names = new Map<string, string>()
  private readonly owners = new Map<string, string>()
  private readonly projects = new Map<string, Set<string>>()
  private readonly reverse = new Map<string, Set<string>>()
  private readonly references: { reason: string; workshop: boolean; keys: string[] }[] = []
  private ambiguous = false

  add(owner: string, project: string | undefined, raw: string, required: string[]) {
    const key = impactKey(raw)
    if (this.owners.has(key) && this.owners.get(key) !== owner) this.ambiguous = true
    this.owners.set(key, owner)
    this.names.set(key, displayId(impactId(raw)))
    if (project) {
      const aliases = this.projects.get(project) ?? new Set<string>()
      aliases.add(key)
      this.projects.set(project, aliases)
    }
    for (const dep of required) {
      const users = this.reverse.get(dep) ?? new Set<string>()
      users.add(key)
      this.reverse.set(dep, users)
    }
  }

  reference(reason: string, workshop: boolean, keys: string[]) {
    this.references.push({ reason, workshop, keys })
  }

  assess(project: string, aliases: ReadonlyMap<string, string>) {
    // Reverse BFS gives one shortest example per dependent and terminates on
    // cycles. Store a next pointer rather than copying long chains per node.
    const toward = new Map<string, string>()
    const queue = [...aliases.keys()]
    for (let i = 0; i < queue.length; i++) {
      for (const next of this.reverse.get(queue[i]) ?? []) {
        if (aliases.has(next) || toward.has(next)) continue
        toward.set(next, queue[i])
        queue.push(next)
      }
    }
    let unresolved = this.ambiguous
    const uncertainAlias = [...aliases.keys()].some(key => this.owners.has(key) && !this.projects.get(project)?.has(key))
    if (uncertainAlias) unresolved = true
    for (const key of this.reverse.keys()) {
      if (!this.owners.has(key) && !aliases.has(key)) unresolved = true
    }
    const direct = new Set<string>(), indirect = new Set<string>()
    const relatedProjects = new Map<string, string>()
    for (const [projectId, declared] of this.projects) {
      for (const key of declared) {
        if (projectId !== project && aliases.has(key)) unresolved = true
        if (toward.has(key)) relatedProjects.set(projectId, key)
      }
    }
    let example: string | undefined
    for (const { reason, workshop, keys } of this.references) {
      for (const value of keys) {
        if (workshop ? value === project : aliases.has(value)) { direct.add(reason); continue }
        const key = workshop ? relatedProjects.get(value) : value
        if (key && toward.has(key)) { indirect.add(reason); example ??= key }
        else if (workshop ? !this.projects.has(value) : !this.owners.has(value)) unresolved = true
      }
    }
    const start = example ?? toward.keys().next().value
    const chain: string[] = []
    if (start) {
      let at: string | undefined = start
      while (at && chain.length < 4) {
        chain.push(this.names.get(at) ?? displayId(aliases.get(at) ?? at))
        at = toward.get(at)
      }
      if (at) chain.push('…')
    }
    return { direct, indirect, unresolved, uncertainAlias, chain: chain.join(' → ') }
  }
}
