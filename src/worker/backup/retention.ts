import { backupArchivePeriodStart } from '@shared/backup-schedule'
import type { BackupSettings } from '@shared/types'
import { backupArchivePath } from './archive'
import type { TargetRow } from './engine'
import type { Snapshot } from './snapshot'

const DIGIT = '[0-9]'
const ARCHIVE_PREFIX = 'backups/inkstone-backup-'
const ARCHIVE_PATH_GLOB = `${ARCHIVE_PREFIX}????????-??????-???.zip`
const DATE_START = ARCHIVE_PREFIX.length + 1
const TIME_START = DATE_START + 9
const MILLIS_START = TIME_START + 7
const TRACKED_ARCHIVES = `FROM backup_archives
   WHERE user_id = ?1 AND target_id = ?2 AND destination = ?3 AND archive_path GLOB ?4
     AND substr(archive_path, ${DATE_START}, 8) GLOB '${DIGIT.repeat(8)}'
     AND substr(archive_path, ${TIME_START}, 6) GLOB '${DIGIT.repeat(6)}'
     AND substr(archive_path, ${MILLIS_START}, 3) GLOB '${DIGIT.repeat(3)}'`
const NEWEST_FIRST = 'ORDER BY created_at DESC, archive_path DESC'
const CLEANUP_LIMIT = 50

export async function retainSuccessfulBackup(
  db: D1Database,
  target: TargetRow,
  snapshot: Pick<Snapshot, 'stamp' | 'createdAt'>,
  { retentionCount, archivePeriods }: Pick<BackupSettings, 'retentionCount' | 'archivePeriods'>,
  remove: (path: string) => Promise<void>,
): Promise<void> {
  if (retentionCount === 0) return
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${target.type}:${target.config}`))
  const destination = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  const archivePath = backupArchivePath(snapshot)
  const current = await db.prepare(
    `SELECT config FROM backup_targets WHERE user_id = ?1 AND id = ?2 AND enabled = 1`,
  ).bind(target.user_id, target.id).first<{ config: string }>()
  if (!current || current.config !== target.config) return
  await db.prepare(
    `INSERT OR IGNORE INTO backup_archives (user_id, target_id, destination, archive_path, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5)`,
  ).bind(target.user_id, target.id, destination, archivePath, snapshot.createdAt.getTime()).run()

  const scope = [target.user_id, target.id, destination, ARCHIVE_PATH_GLOB]
  const periodCopies = await Promise.all(archivePeriods.map(period =>
    db.prepare(`SELECT archive_path ${TRACKED_ARCHIVES} AND created_at < ?5 ${NEWEST_FIRST} LIMIT 1`)
      .bind(...scope, backupArchivePeriodStart(period, snapshot.createdAt))
      .first<{ archive_path: string }>(),
  ))
  const protectedPaths = new Set([archivePath, ...periodCopies.flatMap(row => row ? [row.archive_path] : [])])
  const { results } = await db.prepare(
    `SELECT archive_path ${TRACKED_ARCHIVES} ${NEWEST_FIRST} LIMIT ?5 OFFSET ?6`,
  ).bind(...scope, CLEANUP_LIMIT + protectedPaths.size + 1, retentionCount).all<{ archive_path: string }>()
  const excessPaths = results.map(row => row.archive_path).filter(path => !protectedPaths.has(path))
  for (const path of excessPaths.slice(0, CLEANUP_LIMIT)) {
    await remove(path)
    await db.prepare(
      `DELETE FROM backup_archives WHERE user_id = ?1 AND target_id = ?2 AND destination = ?3 AND archive_path = ?4`,
    ).bind(target.user_id, target.id, destination, path).run()
  }
  if (excessPaths.length > CLEANUP_LIMIT) throw new Error('Old backup cleanup will continue after the next successful backup')
}
