import { extractAttachmentIds } from '@shared/markdown-utils'
import { noteBodyAttachmentIds, type StoredNoteBody } from '../db/note-bodies'
import { ATTACHMENT_REFERENCE_SOURCES, pendingReferenceIndex, unindexedReferences, type AttachmentReferenceSource } from './reference-schema'

const REFERENCE_SCAN_PAGE_SIZE = 10
const BACKFILL_PAGES = 10

export function indexNoteAttachments(
  db: D1Database, noteId: string, userId: string, hash: string, body: StoredNoteBody,
): D1PreparedStatement[] {
  return indexReferences(db, 'notes', noteId, userId, noteBodyAttachmentIds(body), hash)
}

export function indexVersionAttachments(
  db: D1Database, versionId: string, userId: string, content: string,
): D1PreparedStatement[] {
  const ids = content.includes('/api/files/') ? extractAttachmentIds(content) : []
  return indexReferences(db, 'note_versions', versionId, userId, ids)
}

function indexReferences(
  db: D1Database, source: AttachmentReferenceSource, id: string, userId: string,
  attachments: string[], hash?: string,
): D1PreparedStatement[] {
  const values = hash === undefined ? [id, userId] : [id, userId, hash]
  const guard = `id = ?1 AND user_id = ?2 AND ${unindexedReferences(source)}` +
    (hash === undefined ? '' : ' AND content_hash = ?3')
  const markIndexed = db.prepare(`UPDATE ${source} SET
    ${source === 'notes' ? 'attachment_refs_hash = ?3' : 'attachment_refs_ready = 1'} WHERE ${guard}`).bind(...values)
  if (attachments.length === 0) return [markIndexed]
  return [
    db.prepare(
      `INSERT OR IGNORE INTO attachment_references (user_id, attachment_id, source_table, source_id)
       SELECT ?2, value, '${source}', ?1 FROM json_each(?${values.length + 1})
        WHERE EXISTS (SELECT 1 FROM ${source} WHERE ${guard})`,
    ).bind(...values, JSON.stringify(attachments)),
    markIndexed,
  ]
}

export async function backfillAttachmentReferences(db: D1Database): Promise<void> {
  for (const source of ATTACHMENT_REFERENCE_SOURCES) {
    for (let page = 0; page < BACKFILL_PAGES; page++) {
      const columns = source === 'notes' ? ', content_key, content_hash' : ''
      const { results } = await db.prepare(
        `SELECT id, user_id, content${columns} FROM ${source} INDEXED BY ${pendingReferenceIndex(source)}
          WHERE ${unindexedReferences(source)} ORDER BY user_id, id LIMIT ?1`,
      ).bind(REFERENCE_SCAN_PAGE_SIZE).all<StoredNoteBody & { id: string; user_id: string; content_hash: string }>()
      if (!results.length) break
      await db.batch(results.flatMap((row) => source === 'notes'
        ? indexNoteAttachments(db, row.id, row.user_id, row.content_hash, row)
        : indexVersionAttachments(db, row.id, row.user_id, row.content)))
      if (results.length < REFERENCE_SCAN_PAGE_SIZE) break
    }
  }
}

export async function collectAttachmentReferences(
  db: D1Database,
  userId: string,
  wantedIds?: ReadonlySet<string>,
): Promise<Map<string, number>> {
  if (wantedIds?.size === 0) return new Map()
  const filter = wantedIds
    ? ' AND attachment_id IN (SELECT value FROM json_each(?2))'
    : ''
  const [state, counts] = await db.batch([
    db.prepare(`SELECT ${ATTACHMENT_REFERENCE_SOURCES.map((source) =>
      `EXISTS (SELECT 1 FROM ${source} INDEXED BY ${pendingReferenceIndex(source)}
        WHERE user_id = ?1 AND ${unindexedReferences(source)})`,
    ).join(' OR ')} AS pending`).bind(userId),
    db.prepare(
      `SELECT attachment_id, COUNT(*) AS count FROM attachment_references
        WHERE user_id = ?1${filter} GROUP BY attachment_id`,
    ).bind(...(wantedIds ? [userId, JSON.stringify([...wantedIds])] : [userId])),
  ])
  if ((state.results[0] as { pending: number }).pending) return scanReferences(db, userId, wantedIds)
  return new Map((counts.results as { attachment_id: string; count: number }[])
    .map(({ attachment_id, count }) => [attachment_id, count]))
}

async function scanReferences(
  db: D1Database, userId: string, wantedIds?: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const references = new Map<string, number>()

  for (const table of ATTACHMENT_REFERENCE_SOURCES) {
    const pointer = table === 'notes' ? ', content_key' : ''
    let afterId = ''
    while (true) {
      const { results } = await db.prepare(
        `SELECT id, content${pointer} FROM ${table}
          WHERE user_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT ?3`,
      ).bind(userId, afterId, REFERENCE_SCAN_PAGE_SIZE).all<StoredNoteBody & { id: string }>()
      if (!results.length) break

      for (const note of results) {
        for (const id of noteBodyAttachmentIds(note)) {
          if (wantedIds && !wantedIds.has(id)) continue
          references.set(id, (references.get(id) ?? 0) + 1)
        }
      }
      afterId = results[results.length - 1]!.id
      if (results.length < REFERENCE_SCAN_PAGE_SIZE) break
    }
  }
  return references
}
