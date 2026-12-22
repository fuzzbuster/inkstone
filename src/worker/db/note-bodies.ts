import { extractAttachmentIds } from '@shared/markdown-utils'
import type { Env } from '../env'
import { ApiError } from '../lib/errors'
import { isValidId, newId } from '../lib/id'
import { acquireLease } from '../lib/lease'
import { getMeta, setMeta } from './metadata'

export interface StoredNoteBody {
  content: string
  content_key?: string | null
}

export type NoteBodyEnvironment = Pick<Env, 'DB' | 'NOTE_BODIES' | 'NOTE_BODY_BACKEND'>

const NAMESPACE_KEY = 'note-body-namespace'
const SWEEP_KEY = 'note-body-sweep'
const SWEEP_PAGE = 80
const MIGRATION_PAGE = 12
const STAGING_GRACE_MS = 24 * 60 * 60 * 1000
const READER_GRACE_MS = 60 * 60 * 1000
const namespaces = new WeakMap<D1Database, Promise<string>>()

export function configuredNoteBodyBackend(env: Pick<Env, 'NOTE_BODY_BACKEND'>): 'd1' | 'r2' {
  const backend = env.NOTE_BODY_BACKEND ?? 'd1'
  if (backend !== 'd1' && backend !== 'r2') {
    throw new ApiError(503, 'storage_unavailable', 'NOTE_BODY_BACKEND must be d1 or r2')
  }
  return backend
}

export async function readNoteBody(env: Pick<Env, 'NOTE_BODIES'>, row: StoredNoteBody): Promise<string> {
  if (!row.content_key) return row.content
  const bucket = requireBucket(env)
  try {
    const object = await bucket.get(row.content_key)
    if (object) {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await object.arrayBuffer())
    }
  } catch {}
  throw new ApiError(503, 'storage_unavailable', 'The stored note body is unavailable')
}

export async function hydrateNoteBody<Row extends StoredNoteBody>(
  env: Pick<Env, 'NOTE_BODIES'>,
  row: Row,
): Promise<Row> {
  return row.content_key ? { ...row, content: await readNoteBody(env, row) } : row
}

export async function storeNoteBody(
  env: NoteBodyEnvironment,
  content: string,
): Promise<{ content: string; content_key: string | null }> {
  if (configuredNoteBodyBackend(env) === 'd1') return { content, content_key: null }
  const bucket = requireBucket(env)
  const key = `${await noteBodyPrefix(env.DB)}${newId()}`
  const object = await bucket.put(key, content, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
  }).catch(() => null)
  if (!object) throw new ApiError(503, 'storage_unavailable', 'The note body could not be stored')
  const ids = content.includes('/api/files/') ? extractAttachmentIds(content) : []
  return { content: ids.length ? JSON.stringify(ids) : '', content_key: key }
}

export function noteBodyAttachmentIds(row: StoredNoteBody): string[] {
  if (!row.content_key) return row.content.includes('/api/files/') ? extractAttachmentIds(row.content) : []
  const ids: unknown = JSON.parse(row.content || '[]')
  if (!Array.isArray(ids) || !ids.every(isValidId)) throw new Error('Invalid note attachment index')
  return ids
}

function requireBucket(env: Pick<Env, 'NOTE_BODIES'>): R2Bucket {
  if (!env.NOTE_BODIES) {
    throw new ApiError(503, 'storage_unavailable', 'The NOTE_BODIES R2 binding is required for this note')
  }
  return env.NOTE_BODIES
}

function noteBodyPrefix(db: D1Database): Promise<string> {
  const existing = namespaces.get(db)
  if (existing) return existing
  const pending = (async () => {
    let id = await getMeta(db, NAMESPACE_KEY)
    if (id === null) {
      await db.prepare(`INSERT OR IGNORE INTO app_meta (key, value) VALUES (?1, ?2)`)
        .bind(NAMESPACE_KEY, newId()).run()
      id = await getMeta(db, NAMESPACE_KEY)
    }
    if (!isValidId(id)) throw new ApiError(503, 'storage_unavailable', 'The note storage namespace is invalid')
    return `note-bodies/${id}/`
  })().catch((error) => {
    namespaces.delete(db)
    throw error
  })
  namespaces.set(db, pending)
  return pending
}

export async function migrateNoteBodies(env: NoteBodyEnvironment): Promise<number> {
  if (!env.NOTE_BODIES) return 0
  const toR2 = configuredNoteBodyBackend(env) === 'r2'
  const { results } = await env.DB.prepare(
    `SELECT id, user_id, rev, content, content_key FROM notes
      WHERE content_key IS ${toR2 ? '' : 'NOT '}NULL ORDER BY content_key, id LIMIT ?1`,
  ).bind(MIGRATION_PAGE).all<StoredNoteBody & { id: string; user_id: string; rev: number }>()
  let migrated = 0
  for (const row of results) {
    try {
      const stored = await storeNoteBody(env, await readNoteBody(env, row))
      const updated = await env.DB.prepare(
        `UPDATE notes SET content = ?1, content_key = ?2
          WHERE id = ?3 AND user_id = ?4 AND rev = ?5 AND content_key IS ?6`,
      ).bind(stored.content, stored.content_key, row.id, row.user_id, row.rev, row.content_key ?? null).run()
      migrated += updated.meta.changes ?? 0
    } catch (error) {
      console.error('[inkstone] Note body migration failed:', row.id, error)
    }
  }
  return migrated
}

export async function maintainNoteBodies(env: NoteBodyEnvironment): Promise<void> {
  if (!env.NOTE_BODIES) return
  const release = await acquireLease(env.DB, 'note-body-maintenance', 5 * 60 * 1000, 'Note storage maintenance is already running')
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 409) return undefined
      throw error
    })
  if (!release) return
  try {
    await migrateNoteBodies(env)
    await sweepNoteBodies(env)
  } finally {
    await release()
  }
}

interface BodySweep {
  cursor?: string
  candidates: string[]
  nextAt: number
}

export async function sweepNoteBodies(env: NoteBodyEnvironment, now = Date.now()): Promise<void> {
  const bucket = env.NOTE_BODIES
  if (!bucket) return
  const raw = await getMeta(env.DB, SWEEP_KEY)
  const state: BodySweep = raw ? JSON.parse(raw) : { candidates: [], nextAt: 0 }
  if (state.nextAt > now) return
  const prefix = await noteBodyPrefix(env.DB)
  if (state.candidates.length) {
    const keys = state.candidates.filter((key) => key.startsWith(prefix) && isValidId(key.slice(prefix.length)))
    const unreferenced = await unusedKeys(env.DB, keys)
    if (unreferenced.length) await bucket.delete(unreferenced)
  }

  const listing = await bucket.list({ prefix, cursor: state.cursor, limit: SWEEP_PAGE })
  const keys = listing.objects.filter(({ key, uploaded }) =>
    uploaded.getTime() <= now - STAGING_GRACE_MS && isValidId(key.slice(prefix.length)),
  ).map(({ key }) => key)
  const candidates = await unusedKeys(env.DB, keys)
  const cursor = listing.truncated ? listing.cursor : undefined
  const nextAt = now + (candidates.length ? READER_GRACE_MS : cursor ? 0 : STAGING_GRACE_MS)
  await setMeta(env.DB, SWEEP_KEY, JSON.stringify({ cursor, candidates, nextAt } satisfies BodySweep))
}

async function unusedKeys(db: D1Database, keys: string[]): Promise<string[]> {
  if (!keys.length) return []
  const { results } = await db.prepare(
    `SELECT content_key FROM notes WHERE content_key IN (${keys.map(() => '?').join(', ')})`,
  ).bind(...keys).all<{ content_key: string }>()
  const live = new Set(results.map(({ content_key }) => content_key))
  return keys.filter((key) => !live.has(key))
}
