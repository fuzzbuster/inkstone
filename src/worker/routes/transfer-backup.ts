import {
  type MarkdownBackupManifest,
  isSafeBackupPath,
  type MarkdownBackupAttachmentEntry,
  type MarkdownBackupNoteEntry,
  backupSnapshotDir,
  MARKDOWN_BACKUP_FORMAT,
  parseMarkdownBackupManifest,
  backupManifestPath,
  backupCompletePath,
  completeManifestHash,
} from '@shared/backup-format'
import { LIMITS } from '@shared/constants'
import { parseImportJson } from '@shared/import-json'
import type { ZipEntryReader } from '@shared/zip'
import { selectAttachmentStorage } from '../attachments/backend'
import { persistAttachmentWithinQuota, rollbackPersistedAttachments } from '../attachments/storage'
import type { AppBindings } from '../env'
import { sha256Hex } from '../lib/encoding'
import { newId } from '../lib/id'
import { assertContentSize } from '../lib/request'
import {
  loadExistingAttachments,
  existingAttachmentMatches,
  type ExistingAttachmentRow,
} from './transfer-attachments'
import { ensureFolderPath } from './transfer-folders'
import { bundleDirectory, readZipJson } from './transfer-import-request'
import { type InsertInput, loadExistingNoteIndex, insertNote, updateImportedNote } from './transfer-notes'
import {
  type ImportContext,
  formatBytes,
  upsertImportMappings,
  validTimestamp,
  addWarning,
  isRecord,
  verifyBackupEntry,
} from './transfer-shared'

export async function importBackupFileBatch(
  c: { env: AppBindings['Bindings'] },
  userId: string,
  selected: readonly ZipEntryReader[],
  manifest: MarkdownBackupManifest,
  ctx: ImportContext,
): Promise<void> {
  const noteByPath = new Map(manifest.notes.map((entry) => [entry.path.toLowerCase(), entry]))
  const attachmentByPath = new Map(
    manifest.attachments.map((entry) => [entry.path.toLowerCase(), entry]),
  )
  const seen = new Set<string>()
  const planned = selected.map((file) => {
    const { path } = file
    if (!isSafeBackupPath(path)) throw new Error(`Invalid backup path: ${path}`)
    const key = path.toLowerCase()
    if (seen.has(key)) throw new Error(`The selected backup contains a duplicate path: ${path}`)
    seen.add(key)
    const note = noteByPath.get(key)
    const attachment = attachmentByPath.get(key)
    if (!note && !attachment) throw new Error(`The file is not listed in the backup manifest: ${path}`)
    if (file.byteLength !== (note ? note.bytes : attachment!.size)) {
      throw new Error(`Backup file length verification failed: ${path}`)
    }
    return { file, note, attachment }
  })
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

  for (const item of planned) {
    const entry = item.note ?? item.attachment!
    const bytes = await item.file.read(item.file.byteLength)
    await verifyBackupEntry(
      bytes,
      item.note ? item.note.bytes : item.attachment!.size,
      entry.sha256,
      entry.path,
    )
    if (item.note) {
      try {
        decoder.decode(bytes)
      } catch {
        throw new Error(`The Markdown file is not valid UTF-8: ${item.note.path}`)
      }
    }
  }

  for (const item of planned.filter((entry) => entry.attachment)) {
    const entry = item.attachment!
    await importBackupAttachment(c.env, userId, entry, item.file, ctx)
  }
  for (const item of planned.filter((entry) => entry.note)) {
    const entry = item.note!
    const bytes = await item.file.read(item.file.byteLength)
    let text: string
    try {
      text = decoder.decode(bytes)
    } catch {
      throw new Error(`The Markdown file is not valid UTF-8: ${entry.path}`)
    }
    await importBackupMarkdown(c, userId, entry, text, manifest, ctx)
  }
}

async function importBackupAttachment(
  env: AppBindings['Bindings'],
  userId: string,
  entry: MarkdownBackupAttachmentEntry,
  file: ZipEntryReader,
  ctx: ImportContext,
): Promise<void> {
  if (entry.size > LIMITS.attachmentMaxBytes) {
    throw new Error(`${entry.filename}: the attachment exceeds ${formatBytes(LIMITS.attachmentMaxBytes)}`)
  }
  if (!selectAttachmentStorage(env)) {
    throw new Error('This instance has no R2 or Workers KV attachment binding and cannot restore attachments')
  }

  const existing = (await loadExistingAttachments(env.DB, userId, [entry.sha256])).get(entry.sha256)
  if (existing?.user_id === userId && await existingAttachmentMatches(env, existing, entry)) {
    ctx.result.skippedAttachments++
    return
  }

  const sameContent = await env.DB.prepare(
    `SELECT id, user_id, filename, mime, size, sha256, storage
       FROM attachments
      WHERE user_id = ?1 AND sha256 = ?2
      ORDER BY created_at ASC, id ASC LIMIT 1`,
  ).bind(userId, entry.sha256).first<ExistingAttachmentRow>()
  if (sameContent && await existingAttachmentMatches(env, sameContent, entry)) {
    await upsertImportMappings(env.DB, userId, 'attachment', [
      { sourceId: entry.sha256, targetId: sameContent.id },
    ])
    ctx.result.skippedAttachments++
    return
  }

  const persisted = await persistAttachmentWithinQuota(env, {
    id: newId(),
    userId,
    noteId: null,
    filename: entry.filename,
    reportedMime: entry.mime,
    bytes: await file.read(LIMITS.attachmentMaxBytes),
    createdAt: validTimestamp(entry.createdAt) || Date.now(),
  })
  try {
    await upsertImportMappings(env.DB, userId, 'attachment', [
      { sourceId: entry.sha256, targetId: persisted.id },
    ])
  } catch (error) {
    await rollbackPersistedAttachments(env, [persisted]).catch(() => {})
    throw error
  }
  ctx.result.createdAttachments++
}

const BACKUP_ATTACHMENT_URL_RE =
  /(?:\.\.\/)+attachments\/([0-9a-f]{64})--[^\s<>"')\]?#]+/g

async function importBackupMarkdown(
  c: { env: AppBindings['Bindings'] },
  userId: string,
  entry: MarkdownBackupNoteEntry,
  backupContent: string,
  manifest: MarkdownBackupManifest,
  ctx: ImportContext,
): Promise<void> {
  const hashes = entry.attachmentHashes
  const expectedHashes = new Set(hashes)
  const attachmentIds = await loadBackupAttachmentTargets(c.env.DB, userId, hashes)
  for (const hash of hashes) {
    if (!attachmentIds.has(hash)) throw new Error(`Restore the referenced attachment before this note: ${entry.path}`)
  }
  const content = backupContent.replace(
    BACKUP_ATTACHMENT_URL_RE,
    (match, hash: string) => expectedHashes.has(hash)
      ? `/api/files/${attachmentIds.get(hash)}`
      : match,
  )
  assertContentSize(content)

  const statePrefix = manifest.version === 2
    ? `${backupSnapshotDir(manifest.snapshot)}/${entry.state}/`
    : `${entry.state}/`
  if (!entry.path.startsWith(statePrefix)) throw new Error(`Invalid backup note path: ${entry.path}`)
  const folderId = entry.folder.length
    ? await ensureFolderPath(c.env.DB, userId, entry.folder.join('/'), ctx)
    : null
  const sourceId = entry.id
  const importedUpdatedAt = validTimestamp(entry.updatedAt)
  const importedCreatedAt = validTimestamp(entry.createdAt)
  const deletedAt = entry.state === 'trash'
    ? validTimestamp(entry.deletedAt) || importedUpdatedAt || Date.now()
    : undefined
  const effectiveUpdatedAt = Math.max(importedUpdatedAt || importedCreatedAt, deletedAt ?? 0)
  const input: InsertInput = {
    id: sourceId,
    content,
    title: entry.title,
    folderId,
    isArchived: entry.archived,
    createdAt: importedCreatedAt,
    updatedAt: effectiveUpdatedAt,
    deletedAt,
  }
  const existing = await loadExistingNoteIndex(c.env.DB, userId, sourceId, ctx)
  if (existing) {
    if (ctx.conflict === 'skip') {
      ctx.result.skippedNotes++
      return
    }
    if (ctx.conflict === 'duplicate') {
      await insertNote(c, userId, { ...input, id: undefined, title: `${entry.title} (imported)` }, ctx)
      ctx.result.createdNotes++
      return
    }
    const outcome = await updateImportedNote(
      c,
      userId,
      existing,
      input,
      effectiveUpdatedAt,
      ctx,
    )
    if (outcome === 'updated') ctx.result.updatedNotes++
    else {
      ctx.result.skippedNotes++
      if (outcome === 'conflict') addWarning(ctx.result, `${entry.title}: the current note changed during restore and was kept`)
    }
    return
  }

  const insertedId = await insertNote(c, userId, input, ctx)
  ctx.byId?.set(sourceId, {
    id: insertedId,
    title: entry.title,
    rev: 1,
    updated_at: effectiveUpdatedAt,
  })
  ctx.result.createdNotes++
}

async function loadBackupAttachmentTargets(
  db: D1Database,
  userId: string,
  hashes: readonly string[],
): Promise<Map<string, string>> {
  const targets = new Map<string, string>()
  for (let offset = 0; offset < hashes.length; offset += 80) {
    const chunk = hashes.slice(offset, offset + 80)
    const placeholders = chunk.map((_, index) => `?${index + 2}`).join(', ')
    const { results } = await db.prepare(
      `SELECT m.source_id, m.target_id FROM import_mappings m
        JOIN attachments a ON a.id = m.target_id AND a.user_id = m.user_id
       WHERE m.user_id = ?1 AND m.entity = 'attachment'
         AND m.source_id IN (${placeholders})`,
    ).bind(userId, ...chunk).all<{ source_id: string; target_id: string }>()
    for (const row of results) targets.set(row.source_id, row.target_id)
  }
  return targets
}

function isManifestPath(path: string): boolean {
  return /(?:^|\/)manifest\.json$/i.test(path)
}

export function isLegacyBackupPath(path: string): boolean {
  return /(?:^|\/)snapshots\/\d{8}-\d{6}-\d{3}\/(?:manifest\.json|complete|readme\.txt)$/i.test(path)
}

export async function selectCompleteZipBackup(
  entries: readonly ZipEntryReader[],
  byPath: ReadonlyMap<string, ZipEntryReader>,
  markBackupSeen: () => void,
): Promise<{
  manifest: MarkdownBackupManifest
  rootPrefix: string
  warning: string | null
} | null> {
  let candidate: {
    entry: ZipEntryReader
    complete: ZipEntryReader
    snapshot: string
    rootPrefix: string
  } | undefined
  let newestIncomplete = ''

  for (const entry of entries) {
    if (!isManifestPath(entry.path)) continue
    const lower = entry.path.toLowerCase()
    const siblingComplete = byPath.get(`${bundleDirectory(lower)}complete`)
    let raw: unknown
    try {
      raw = await readZipJson(entry)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      if (siblingComplete) throw new Error(`The completed backup has an invalid manifest: ${entry.path}`)
      continue
    }
    const declaresInkstone = isRecord(raw) && raw.format === MARKDOWN_BACKUP_FORMAT
    if (declaresInkstone) markBackupSeen()
    const manifest = parseMarkdownBackupManifest(raw)
    if (!manifest) {
      if (siblingComplete && declaresInkstone) {
        throw new Error(`The completed backup has an invalid or unsupported manifest: ${entry.path}`)
      }
      continue
    }
    const suffix = backupManifestPath(manifest.snapshot, manifest.version)
    if (!lower.endsWith(suffix.toLowerCase())) {
      if (siblingComplete) throw new Error(`The backup manifest is in an invalid path: ${entry.path}`)
      continue
    }
    const rootPrefix = entry.path.slice(0, entry.path.length - suffix.length)
    const complete = byPath.get(
      `${rootPrefix}${backupCompletePath(manifest.snapshot, manifest.version)}`.toLowerCase(),
    )
    if (!complete) {
      if (manifest.snapshot > newestIncomplete) newestIncomplete = manifest.snapshot
    } else if (!candidate || manifest.snapshot > candidate.snapshot) {
      candidate = { entry, complete, snapshot: manifest.snapshot, rootPrefix }
    }
  }

  if (!candidate) return null
  const decoder = new TextDecoder()
  const declaredHash = completeManifestHash(decoder.decode(await candidate.complete.read(1024)))
  const manifestData = await candidate.entry.read(LIMITS.importBundleMaxBytes)
  const actualHash = await sha256Hex(manifestData)
  if (!declaredHash || declaredHash !== actualHash) {
    throw new Error(`The COMPLETE marker does not match ${candidate.entry.path}`)
  }
  const manifest = parseMarkdownBackupManifest(parseImportJson(decoder.decode(manifestData)))!
  return {
    manifest,
    rootPrefix: candidate.rootPrefix,
    warning: newestIncomplete > candidate.snapshot
      ? `A newer snapshot (${newestIncomplete}) was incomplete, so the newest complete snapshot was restored instead`
      : null,
  }
}
