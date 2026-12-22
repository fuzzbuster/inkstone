import { LIMITS } from '@shared/constants'
import { splitFrontMatter, countText, deriveExcerpt, deriveTitle } from '@shared/markdown-utils'
import { truncateText, utf8ByteLength } from '@shared/text-utils'
import { indexNoteAttachments, indexVersionAttachments } from '../attachments/references'
import { persistAttachmentWithinQuota } from '../attachments/storage'
import { readNoteBody, storeNoteBody } from '../db/note-bodies'
import { buildNoteDerivedStatements } from '../db/writes'
import type { AppBindings } from '../env'
import { sha256Hex } from '../lib/encoding'
import { newId } from '../lib/id'
import {
  stripObsidianComments,
  collectObsidianReferences,
  findObsidianAsset,
  mimeForAttachmentName,
  rewriteObsidianReferences,
} from '../lib/obsidian-import'
import { assertContentSize } from '../lib/request'
import { enqueueNoteIndex } from '../mcp/ai-search'
import { ensureFolderPath } from './transfer-folders'
import { type ImportContext, type ExistingNoteIndex, addWarning, validTimestamp, finiteNumber } from './transfer-shared'

export async function loadExistingNoteIndex(
  db: D1Database,
  userId: string,
  id: string,
  ctx: ImportContext,
): Promise<ExistingNoteIndex | null> {
  if (ctx.byId?.has(id)) return ctx.byId.get(id) ?? null
  const row = await db.prepare(
    `SELECT n.id, n.title, n.rev, n.updated_at
       FROM notes n
      WHERE n.user_id = ?1
        AND (
          n.id = ?2 OR n.id = (
            SELECT target_id FROM import_mappings
             WHERE user_id = ?1 AND entity = 'note' AND source_id = ?2
          )
        )
      ORDER BY CASE WHEN n.id = (
        SELECT target_id FROM import_mappings
         WHERE user_id = ?1 AND entity = 'note' AND source_id = ?2
      ) THEN 0 ELSE 1 END
      LIMIT 1`,
  ).bind(userId, id).first<ExistingNoteIndex>()
  ctx.byId?.set(id, row ?? null)
  return row ?? null
}

export async function importMarkdown(
  c: { env: AppBindings['Bindings'] },
  userId: string,
  path: string,
  text: string,
  ctx: ImportContext,
): Promise<void> {
  assertContentSize(text)

  const { meta } = splitFrontMatter(text)
  const normalizedPath = path.replace(/\\/g, '/')
  const dir = normalizedPath.split('/').slice(0, -1).filter(Boolean)
  if (dir[0]?.toLowerCase() === 'notes') dir.shift()
  const folderId = dir.length ? await ensureFolderPath(c.env.DB, userId, dir.join('/'), ctx) : null

  const filename = normalizedPath.split('/').pop() ?? path
  let content = stripObsidianComments(text)
  if (ctx.assets) {
    const assetDir = normalizedPath.split('/').slice(0, -1).join('/')
    const references = collectObsidianReferences(content)
    const replacements = new Map<string, string>()
    for (const reference of references) {
      if (replacements.has(reference)) continue
      const asset = findObsidianAsset(ctx.assets.index, reference, assetDir)
      if (!asset) continue
      const imported = ctx.assets.restored.get(asset.path)
      if (imported !== undefined) {
        if (imported) replacements.set(reference, imported)
        continue
      }
      try {
        const persisted = await persistAttachmentWithinQuota(c.env, {
          id: newId(),
          userId,
          noteId: null,
          filename: asset.name,
          reportedMime: mimeForAttachmentName(asset.name),
          bytes: await asset.read(LIMITS.attachmentMaxBytes),
          createdAt: Date.now(),
        })
        const url = `/api/files/${persisted.id}`
        ctx.assets.restored.set(asset.path, url)
        replacements.set(reference, url)
        ctx.result.createdAttachments++
      } catch {
        ctx.assets.restored.set(asset.path, null)
        addWarning(ctx.result, `${asset.name}: a referenced file could not be imported`)
      }
    }
    if (replacements.size) {
      content = rewriteObsidianReferences(content, (reference) => replacements.get(reference) ?? null)
    }
  }
  const title = importedMarkdownTitle(meta, content, filename.replace(/\.(md|markdown|txt)$/i, ''))

  await insertNote(
    c,
    userId,
    {
      content,
      title,
      folderId,
      isStarred: meta.starred === 'true',
      isPinned: meta.pinned === 'true',
      isArchived: meta.archived === 'true',
      createdAt: parseDate(meta.created),
      updatedAt: parseDate(meta.updated),
    },
    ctx,
  )
  ctx.result.createdNotes++
}

export interface InsertInput {
  id?: string
  content: string
  title: string
  folderId: string | null
  isStarred?: boolean
  isPinned?: boolean
  isArchived?: boolean
  position?: number
  createdAt?: number
  updatedAt?: number
  deletedAt?: number
}

export async function updateImportedNote(
  c: { env: AppBindings['Bindings'] },
  userId: string,
  existing: ExistingNoteIndex,
  input: InsertInput,
  importedUpdatedAt: number,
  ctx: ImportContext,
): Promise<'updated' | 'skipped' | 'conflict' | 'missing'> {
  const current = await c.env.DB.prepare(
    `SELECT id, title, content, content_key, rev, position, is_pinned, is_starred, is_archived,
            created_at, updated_at, deleted_at
       FROM notes WHERE id = ?1 AND user_id = ?2`,
  ).bind(existing.id, userId).first<{
    id: string
    title: string
    content: string
    content_key: string | null
    rev: number
    position: number
    is_pinned: number
    is_starred: number
    is_archived: number
    created_at: number
    updated_at: number
    deleted_at: number | null
  }>()
  if (!current) return 'missing'
  if (!importedUpdatedAt || current.updated_at >= importedUpdatedAt) return 'skipped'

  const title = truncateText(input.title.trim(), LIMITS.titleMaxLength)
  const { words, chars } = countText(input.content)
  const hash = await sha256Hex(input.content)
  const previousContent = await readNoteBody(c.env, current)
  const body = await storeNoteBody(c.env, input.content)
  const nextRev = current.rev + 1
  const updatedAt = validTimestamp(input.updatedAt) || importedUpdatedAt
  const createdAt = Math.min(validTimestamp(input.createdAt) || current.created_at, updatedAt)
  const deletedAt = validTimestamp(input.deletedAt) || null
  const position = finiteNumber(input.position) ?? current.position
  const mutationGuard = `EXISTS (SELECT 1 FROM notes
    WHERE id = ?1 AND user_id = ?2 AND rev = ?3
      AND content_hash = ?4 AND title = ?5 AND updated_at = ?6)`
  const mutationValues = [current.id, userId, nextRev, hash, title, updatedAt] as const
  const update = c.env.DB.prepare(
    `UPDATE notes SET title = ?1, content = ?2, content_key = ?3, excerpt = ?4,
       word_count = ?5, char_count = ?6, content_hash = ?7, folder_id = ?8,
       is_pinned = ?9, is_starred = ?10, is_archived = ?11, position = ?12,
       created_at = ?13, updated_at = ?14, rev = ?15, deleted_at = ?16
      WHERE id = ?17 AND user_id = ?18 AND rev = ?19`,
  ).bind(
    title,
    body.content,
    body.content_key,
    deriveExcerpt(input.content),
    words,
    chars,
    hash,
    input.folderId,
    input.isPinned === undefined ? current.is_pinned : input.isPinned ? 1 : 0,
    input.isStarred === undefined ? current.is_starred : input.isStarred ? 1 : 0,
    input.isArchived === undefined ? current.is_archived : input.isArchived ? 1 : 0,
    position,
    createdAt,
    updatedAt,
    nextRev,
    deletedAt,
    current.id,
    userId,
    current.rev,
  )

  const statements = [update, ...indexNoteAttachments(c.env.DB, current.id, userId, hash, body)]
  if (previousContent !== input.content || current.title !== title) {
    const snapshotAt = Date.now()
    const snapshotId = newId()
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO note_versions (id, note_id, user_id, title, content, size, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
          WHERE ${shiftSqlPlaceholders(mutationGuard, 7)}`,
      ).bind(
        snapshotId,
        current.id,
        userId,
        current.title,
        previousContent,
        utf8ByteLength(previousContent),
        snapshotAt,
        ...mutationValues,
      ),
      ...indexVersionAttachments(c.env.DB, snapshotId, userId, previousContent),
      c.env.DB.prepare(
        `DELETE FROM note_versions WHERE note_id = ?1
           AND ${shiftSqlPlaceholders(mutationGuard, 1)}
           AND id IN (
             SELECT id FROM note_versions WHERE note_id = ?1 ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?8)`,
      ).bind(current.id, ...mutationValues, LIMITS.versionsPerNote),
    )
  }
  const derived = buildNoteDerivedStatements({
    db: c.env.DB,
    userId,
    noteId: current.id,
    title,
    content: input.content,
    ftsEnabled: ctx.ftsEnabled,
    previousTitle: current.title,
    expectedRev: nextRev,
    expectedContentHash: hash,
    expectedTitle: title,
    expectedUpdatedAt: updatedAt,
    deleted: Boolean(deletedAt),
  }).statements
  statements.push(
    ...derived,
    c.env.DB.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?1, 'note', ?2, 'upsert', ?3
        WHERE ${shiftSqlPlaceholders(mutationGuard, 3)}`,
    ).bind(userId, current.id, Date.now(), ...mutationValues),
  )

  const [result] = await c.env.DB.batch(statements)
  if (!result?.meta.changes) return 'conflict'
  existing.title = title
  existing.rev = nextRev
  existing.updated_at = updatedAt
  await enqueueNoteIndex(c.env.DB, userId, current.id, 'embed')
  return 'updated'
}

export async function insertNote(
  c: { env: AppBindings['Bindings'] },
  userId: string,
  input: InsertInput,
  ctx: ImportContext,
): Promise<string> {
  assertContentSize(input.content)

  let id = input.id ?? newId()
  const now = Date.now()
  const created = validTimestamp(input.createdAt) || now
  const updated = Math.max(validTimestamp(input.updatedAt) || created, created)
  const deleted = validTimestamp(input.deletedAt) || null
  const position = finiteNumber(input.position) ?? created
  const { words, chars } = countText(input.content)
  const title = truncateText(input.title.trim(), LIMITS.titleMaxLength)

  const hash = await sha256Hex(input.content)
  const body = await storeNoteBody(c.env, input.content)
  let inserted = false
  for (let attempt = 0; attempt < 2; attempt++) {
    const insert = c.env.DB.prepare(
      `INSERT INTO notes (id, user_id, folder_id, title, content, content_key, excerpt, rev, word_count, char_count,
         is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
       ON CONFLICT(id) DO NOTHING`,
    )
      .bind(
        id,
        userId,
        input.folderId,
        title,
        body.content,
        body.content_key,
        deriveExcerpt(input.content),
        words,
        chars,
        input.isPinned === true ? 1 : 0,
        input.isStarred === true ? 1 : 0,
        input.isArchived === true ? 1 : 0,
        position,
        hash,
        created,
        updated,
        deleted,
      )
    const derived = buildNoteDerivedStatements({
      db: c.env.DB,
      userId,
      noteId: id,
      title,
      content: input.content,
      ftsEnabled: ctx.ftsEnabled,
      expectedRev: 1,
      expectedContentHash: hash,
      expectedTitle: title,
      expectedUpdatedAt: updated,
      deleted: Boolean(deleted),
    }).statements
    const change = c.env.DB.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?1, 'note', ?2, 'upsert', ?3
        WHERE EXISTS (SELECT 1 FROM notes
          WHERE id = ?2 AND user_id = ?1 AND rev = 1 AND content_hash = ?4 AND updated_at = ?5)`,
    ).bind(userId, id, Date.now(), hash, updated)
    const mapping = input.id
      ? c.env.DB.prepare(
          `INSERT INTO import_mappings (user_id, entity, source_id, target_id, updated_at)
           SELECT ?1, 'note', ?2, ?3, ?4
            WHERE EXISTS (SELECT 1 FROM notes
              WHERE id = ?3 AND user_id = ?1 AND rev = 1
                AND content_hash = ?5 AND updated_at = ?6)
           ON CONFLICT(user_id, entity, source_id) DO UPDATE SET
             target_id = excluded.target_id,
             updated_at = excluded.updated_at`,
        ).bind(userId, input.id, id, Date.now(), hash, updated)
      : null
    const [result] = await c.env.DB.batch([
      insert,
      ...indexNoteAttachments(c.env.DB, id, userId, hash, body),
      ...derived,
      change,
      ...(mapping ? [mapping] : []),
    ])
    if (result?.meta.changes) {
      inserted = true
      break
    }
    id = newId()
  }
  if (!inserted) throw new Error('Could not generate a unique note ID')

  if (!deleted) await enqueueNoteIndex(c.env.DB, userId, id, 'embed')
  return id
}

function parseDate(value: string | undefined): number {
  if (!value) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

function importedMarkdownTitle(
  meta: Record<string, string>,
  content: string,
  filenameFallback: string,
): string {
  return Object.prototype.hasOwnProperty.call(meta, 'title')
    ? truncateText(meta.title!.trim(), LIMITS.titleMaxLength)
    : deriveTitle(content, filenameFallback)
}

function shiftSqlPlaceholders(sql: string, offset: number): string {
  return sql.replace(/\?(\d+)/g, (_match, value: string) => `?${Number(value) + offset}`)
}
