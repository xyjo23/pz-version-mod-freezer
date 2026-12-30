import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { MigrationPreview, MigrationRequest, SteamInstallation } from '../shared/types'
import { directory, identity, same, stamp } from './dedup-files'
import { readRegularFile, sha } from './incremental-files'

export type ConfirmedMigration = MigrationRequest & { confirmationToken: string }
export type Inspection = MigrationPreview & { steam?: SteamInstallation }

type Ticket = {
  created: number
  request: string
  managerRoot: string
  destination: string
  source: string
  plan: string
}
const tickets = new Map<string, Ticket>()
const lifetime = 600_000
const changed = () => new Error('迁移来源、参数或版本管理目录在预览后发生变化，请重新预检并确认目标。')
const requestStamp = (r: MigrationRequest) => stamp([r.sourceType, r.sourceId, r.label, r.mode, r.protectSaves])
const planStamp = (p: MigrationPreview) => stamp([p.sourceLabel, p.sourcePath, p.targetPath, p.warnings, p.analysis, p.space?.requiredBytes])
const expired = (ticket: Ticket) => Date.now() < ticket.created || Date.now() - ticket.created >= lifetime

async function folder(dir: string | null, optional = false) {
  if (!dir || !await directory(dir, optional)) return null
  return identity(await fs.lstat(dir, { bigint: true }))
}

async function destinationStamp(managerRoot: string) {
  return stamp([await folder(managerRoot), await folder(path.join(managerRoot, 'frozen'), true)])
}

async function sourceStamp(p: Inspection) {
  const root = p.sourcePath!
  const steam = p.steam
  if (steam) return stamp([
    steam.gamePath, steam.cachePath, steam.workshopPath, steam.manifestPath, steam.buildId, steam.revision, steam.gameJarSha256,
    await folder(root), await folder(steam.cachePath, true), await folder(steam.workshopPath, true)
  ])
  return stamp([await folder(root), await folder(path.join(root, 'game')), await folder(path.join(root, 'cache')),
    sha(await readRegularFile(path.join(root, 'metadata', 'freeze.json')))])
}

// Tickets never enter task history. Multiple windows can inspect at once,
// but each execution consumes exactly one preview, including failed attempts.
export const invalidateMigrationPreviews = () => tickets.clear()

export async function issueConfirmation(request: MigrationRequest, preview: Inspection) {
  if (!preview.canRun || !preview.targetPath || !preview.sourcePath) return undefined
  const managerRoot = path.dirname(path.dirname(preview.targetPath))
  const destination = await destinationStamp(managerRoot)
  const source = await sourceStamp(preview)
  for (const [id, ticket] of tickets) if (expired(ticket)) tickets.delete(id)
  if (tickets.size >= 64) tickets.delete(tickets.keys().next().value!)
  const token = randomUUID()
  tickets.set(token, { created: Date.now(), request: requestStamp(request), managerRoot, destination, source, plan: planStamp(preview) })
  return token
}

export function consumeConfirmation(request: ConfirmedMigration) {
  const token = request.confirmationToken
  const ticket = tickets.get(token)
  tickets.delete(token)
  if (!ticket || expired(ticket)) throw new Error('迁移预览已过期或已使用，请重新预检并确认目标。')
  if (ticket.request !== requestStamp(request)) throw changed()
  return ticket
}

export async function checkDestination(ticket: Ticket, managerRoot: string) {
  if (!same(ticket.managerRoot, managerRoot) || ticket.destination !== await destinationStamp(managerRoot)) throw changed()
}

export async function checkConfirmation(ticket: Ticket, preview: Inspection, managerRoot: string) {
  if (!preview.sourcePath || !preview.targetPath || ticket.plan !== planStamp(preview) || ticket.source !== await sourceStamp(preview)) throw changed()
  await checkDestination(ticket, managerRoot)
}
