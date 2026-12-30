import assert from 'node:assert/strict'
import { executeMigration, previewMigration, type MigrationControl } from '../src/main/migration-service'
import type { MigrationRequest } from '../src/shared/types'

export async function migrateFixture(request: MigrationRequest, control?: MigrationControl) {
  const preview = await previewMigration(request)
  assert(preview.canRun && preview.confirmationToken, preview.warnings.join(' | '))
  return executeMigration({ ...request, confirmationToken: preview.confirmationToken }, control)
}
