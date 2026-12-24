// Preserve common MOD names, including "[B42] Writer's Pack (items)+", but
// never persist a path, URL or account ID extracted from untrusted log text.
export const safeSessionModId = (id: string): boolean => typeof id === 'string' && id.length <= 160 && id.trim() === id &&
  /^[\p{L}\p{N}_. '\[\]()+-]+$/u.test(id) && /[\p{L}\p{N}]/u.test(id) &&
  !/\d{16,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(id)

export function sessionModIndex(installed: string[], selected: Iterable<string> = []) {
  const inventory = new Map<string, string | null>()
  // A repeated ID across sources is still one ID. Case variants are
  // ambiguous, even if the log spelling matches one of the two variants.
  for (const id of installed) {
    if (!safeSessionModId(id)) continue
    const key = id.toLowerCase()
    const previous = inventory.get(key)
    inventory.set(key, previous === undefined || previous === id ? id : null)
  }
  for (const id of selected) {
    const key = id.toLowerCase()
    if (inventory.has(key) && inventory.get(key) !== id) inventory.set(key, null)
  }
  return inventory
}
