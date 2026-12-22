import { truncateText } from '@shared/text-utils'
import type { ImportResult } from '@shared/types'
import type { ZipEntryReader } from '@shared/zip'
import { runBatched } from '../db/writes'
import type { ObsidianAssetIndex } from '../lib/obsidian-import'
import { sha256Hex } from '../lib/encoding'

export type ImportConflict = 'skip' | 'newer' | 'duplicate'

const MAX_IMPORT_WARNINGS = 100

export interface ImportContext {
  conflict?: ImportConflict
  byId?: Map<string, ExistingNoteIndex | null>
  folderCache: Map<string, string>
  result: ImportResult
  ftsEnabled: boolean
  attachmentEntry?: (path: string) => ZipEntryReader | undefined
  assets?: { index: ObsidianAssetIndex; restored: Map<string, string | null> }
}

export async function upsertImportMappings(
  db: D1Database,
  userId: string,
  entity: 'note' | 'attachment',
  mappings: readonly { sourceId: string; targetId: string }[],
): Promise<void> {
  const now = Date.now()
  await runBatched(
    db,
    mappings.map(({ sourceId, targetId }) =>
      db.prepare(
        `INSERT INTO import_mappings (user_id, entity, source_id, target_id, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(user_id, entity, source_id) DO UPDATE SET
           target_id = excluded.target_id,
           updated_at = excluded.updated_at`,
      ).bind(userId, entity, sourceId, targetId, now),
    ),
  )
}

export function validTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), Date.now() + 5 * 60 * 1000)
    : 0
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000_000_000
    ? value
    : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function sourceKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim()
  return key && key.length <= 128 ? key : undefined
}

export function addWarning(result: ImportResult, message: string): void {
  if (result.warnings.length < MAX_IMPORT_WARNINGS - 1) {
    result.warnings.push(truncateText(message, 600))
  } else if (result.warnings.length === MAX_IMPORT_WARNINGS - 1) {
    result.warnings.push('Additional import warnings were omitted')
  }
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.ceil(bytes / (1024 * 1024))} MB`
    : `${Math.ceil(bytes / 1024)} KB`
}

export interface ExistingNoteIndex {
  id: string
  title: string
  rev: number
  updated_at: number
}

export async function verifyBackupEntry(
  bytes: Uint8Array,
  expectedBytes: number,
  expectedHash: string,
  path: string,
): Promise<void> {
  if (bytes.byteLength !== expectedBytes) throw new Error(`Backup file length verification failed: ${path}`)
  if ((await sha256Hex(bytes)) !== expectedHash) throw new Error(`Backup file SHA-256 verification failed: ${path}`)
}
