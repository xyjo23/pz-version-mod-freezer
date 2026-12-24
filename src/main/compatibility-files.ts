import { existsSync } from 'node:fs'
import path from 'node:path'

import type { ModCatalogEntry } from '../shared/types'
import { collectLayerFiles, type ResolvedMod } from './mod-resolver'

type EffectiveFile = { relativePath: string; sourcePath?: string; sha256?: string }

// Use only the current in-memory catalog, matched by exact root and selected
// layers. The same ID can belong to multiple independent installations.
export async function compatibilityFiles(mod: ResolvedMod, entry?: ModCatalogEntry): Promise<EffectiveFile[]> {
  if (entry && entry.rootPath === mod.record.rootPath && !entry.content.unreadable.length &&
      entry.version.layers.length === mod.layers.length && entry.version.layers.every((layer, i) => layer === mod.layers[i])) {
    return entry.content.files.filter(file => file.relativePath.toLowerCase() !== 'mod.info')
  }

  // Retain overlap warnings for files whose contents could not be hashed.
  // Do not follow a layer the catalog explicitly skipped as a link.
  const layers = mod.layers.filter(layer => !entry?.content.skippedLinks.includes(layer))
  const files = await collectLayerFiles(layers)
  const descending = [...layers].reverse()
  return [...files.values()].map(relativePath => ({
    relativePath,
    sourcePath: descending.map(layer => path.join(layer, relativePath)).find(file => existsSync(file))
  }))
}
