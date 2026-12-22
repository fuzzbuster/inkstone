import { WorkerEntrypoint } from 'cloudflare:workers'
import type { Env } from './env'
import { runAttachmentCleanup } from './attachments/cleanup'
import { backfillAttachmentReferences } from './attachments/references'
import { runScheduledBackups } from './backup/scheduler'
import { initializeDatabase } from './db/schema'
import { drainAllFtsQueues } from './db/fts'
import { maintainNoteBodies } from './db/note-bodies'
import { drainAiIndexQueue } from './mcp/ai-search'
import { providerForScheduled } from './mcp/oauth'
import { purgeRevokedMcpApiKeys } from './mcp/api-keys'
import { purgeExpiredMcpOperations } from './mcp/operations'
import { purgeExpiredOperationalData } from './lib/maintenance'

export class InkstoneMaintenance extends WorkerEntrypoint<Env> {
  async runAt(scheduledTime: number): Promise<boolean> {
    if (!Number.isSafeInteger(scheduledTime) || ![0, 15, 45].includes(new Date(scheduledTime).getUTCMinutes())) return false
    await runScheduledMaintenance(this.env)
    return true
  }
}

export async function runScheduledMaintenance(env: Env): Promise<void> {
  await initializeDatabase(env)
  await Promise.all([
    runScheduledBackups(env),
    runAttachmentCleanup(env),
    backfillAttachmentReferences(env.DB),
    purgeExpiredMcpOperations(env.DB),
    purgeExpiredOperationalData(env.DB),
    purgeRevokedMcpApiKeys(env.DB),
    providerForScheduled(env).purgeExpiredData(env, { batchSize: 100 }),
    drainAiIndexQueue(env, 300),
    drainAllFtsQueues(env),
    maintainNoteBodies(env),
  ])
}
