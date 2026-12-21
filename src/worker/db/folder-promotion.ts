import { ApiError } from '../lib/errors'

interface FolderOrderRow {
  id: string
  position: number
  created_at: number
}

interface PromotionRow extends FolderOrderRow {
  parent_id: string | null
  updated_at: number
}

const PROMOTION_CONFLICTS = `SELECT child.id, child.name FROM folders child
  JOIN folders sibling
    ON sibling.user_id = child.user_id
   AND sibling.parent_id IS (SELECT parent_id FROM folders WHERE id = ?1 AND user_id = ?2)
   AND lower(sibling.name) = lower(child.name)
   AND sibling.deleted_at IS NULL
   AND sibling.id != ?1
   AND sibling.id != child.id
  WHERE child.parent_id = ?1 AND child.user_id = ?2 AND child.deleted_at IS NULL`

export async function folderPromotionConflicts(db: D1Database, userId: string, id: string) {
  const { results } = await db.prepare(PROMOTION_CONFLICTS).bind(id, userId).all<{ id: string; name: string }>()
  return results
}

export async function promoteFolderContents(
  db: D1Database,
  userId: string,
  folder: { id: string; parent_id: string | null; updated_at: number },
  now: number,
): Promise<boolean> {
  const { folders, positions } = await planFolderPromotion(db, userId, folder)
  const scope = [folder.id, userId, folder.updated_at, now] as const
  const promotionJson = JSON.stringify(positions)
  const marked = `EXISTS (SELECT 1 FROM folders
    WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at = ?4)`

  const results = await db.batch([
    db.prepare(
      `WITH current_folders AS (
        SELECT id, parent_id, position, created_at, updated_at FROM folders
         WHERE user_id = ?2 AND deleted_at IS NULL AND (parent_id IS ?5 OR parent_id = ?1)
      ), planned_folders AS (
        SELECT json_extract(value, '$.id'), json_extract(value, '$.parent_id'),
               json_extract(value, '$.position'), json_extract(value, '$.created_at'),
               json_extract(value, '$.updated_at')
          FROM json_each(?6)
      )
      UPDATE folders SET deleted_at = ?4
       WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at IS NULL
         AND NOT EXISTS (${PROMOTION_CONFLICTS})
         AND (SELECT count(*) FROM current_folders) = json_array_length(?6)
         AND NOT EXISTS (SELECT * FROM current_folders EXCEPT SELECT * FROM planned_folders)`,
    ).bind(...scope, folder.parent_id, JSON.stringify(folders)),
    db.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?2, 'folder', json_extract(item.value, '$.id'), 'upsert', ?4
         FROM json_each(?5) item WHERE ${marked}`,
    ).bind(...scope, promotionJson),
    db.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?2, 'note', id, 'upsert', ?4 FROM notes
        WHERE folder_id = ?1 AND user_id = ?2 AND ${marked}`,
    ).bind(...scope),
    db.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?2, 'folder', ?1, 'delete', ?4 WHERE ${marked}`,
    ).bind(...scope),
    db.prepare(
      `UPDATE folders SET
         parent_id = CASE WHEN parent_id = ?1 THEN ?5 ELSE parent_id END,
         position = json_extract(item.value, '$.position'),
         updated_at = MAX(updated_at + 1, ?4)
         FROM json_each(?6) item
        WHERE folders.id = json_extract(item.value, '$.id')
          AND user_id = ?2 AND deleted_at IS NULL AND ${marked}`,
    ).bind(...scope, folder.parent_id, promotionJson),
    db.prepare(
      `UPDATE notes SET folder_id = ?5, updated_at = MAX(updated_at + 1, ?4), rev = rev + 1
        WHERE folder_id = ?1 AND user_id = ?2 AND ${marked}`,
    ).bind(...scope, folder.parent_id),
    db.prepare(
      `DELETE FROM folders WHERE id = ?1 AND user_id = ?2 AND updated_at = ?3 AND deleted_at = ?4`,
    ).bind(...scope),
  ])
  return Boolean(results.at(-1)?.meta.changes)
}

async function planFolderPromotion(
  db: D1Database,
  userId: string,
  folder: { id: string; parent_id: string | null },
): Promise<{ folders: PromotionRow[]; positions: Array<{ id: string; position: number }> }> {
  const { results } = await db.prepare(
    `SELECT id, parent_id, position, created_at, updated_at FROM folders
      WHERE user_id = ?1 AND deleted_at IS NULL
        AND (parent_id IS ?2 OR parent_id = ?3)`,
  ).bind(userId, folder.parent_id, folder.id).all<PromotionRow>()
  const compare = (left: FolderOrderRow, right: FolderOrderRow) =>
    left.position - right.position || left.created_at - right.created_at || left.id.localeCompare(right.id)
  const siblings = results.filter((row) => row.parent_id === folder.parent_id).sort(compare)
  const children = results.filter((row) => row.parent_id === folder.id).sort(compare)
  if (!children.length) return { folders: results, positions: [] }

  const folderIndex = siblings.findIndex((row) => row.id === folder.id)
  if (folderIndex < 0) throw ApiError.conflict('The folder hierarchy changed. Refresh and try again')
  const previous = siblings[folderIndex - 1]?.position
  const next = siblings[folderIndex + 1]?.position
  const positions = positionsBetween(previous, next, children.length)
  if (positions) {
    return { folders: results, positions: children.map((child, index) => ({ id: child.id, position: positions[index]! })) }
  }

  const desired = siblings.slice(0, folderIndex).concat(children, siblings.slice(folderIndex + 1))
  return {
    folders: results,
    positions: desired.flatMap((row, index) => {
      const position = (index + 1) * 1000
      return row.parent_id === folder.id || row.position !== position ? [{ id: row.id, position }] : []
    }),
  }
}

function positionsBetween(
  previous: number | undefined,
  next: number | undefined,
  count: number,
): number[] | null {
  const step = previous !== undefined && next !== undefined ? (next - previous) / (count + 1) : 1000
  if (!Number.isFinite(step) || step <= 0) return null
  const positions = Array.from({ length: count }, (_, index) => {
    if (previous !== undefined) return previous + step * (index + 1)
    if (next !== undefined) return next - step * (count - index)
    return step * (index + 1)
  })
  return positions.every((position, index) => {
    const lower = index === 0 ? previous : positions[index - 1]
    return Number.isFinite(position) && (lower === undefined || position > lower) && (next === undefined || position < next)
  }) ? positions : null
}
