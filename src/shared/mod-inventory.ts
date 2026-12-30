/** A readable mod.info ID is evidence of an installed MOD, never proof of activation. */
export function countModInventory(items: readonly { modId?: string | null }[]) {
  const ids = new Set<string>()
  let unresolved = 0
  for (const item of items) {
    const id = item.modId?.trim()
    if (!id) unresolved++
    else ids.add(id)
  }
  return { identified: ids.size, unresolved, duplicate: items.length - unresolved - ids.size }
}
