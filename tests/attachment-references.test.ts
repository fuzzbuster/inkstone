import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { LIMITS } from '../src/shared/constants'
import {
  backfillAttachmentReferences,
  collectAttachmentReferences,
  indexNoteAttachments,
  indexVersionAttachments,
} from '../src/worker/attachments/references'
import { ATTACHMENT_REFERENCE_SCHEMA } from '../src/worker/attachments/reference-schema'
import { initializeDatabase, SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { Env } from '../src/worker/env'

const currentId = '00000000000000000000000001'
const historicalId = '00000000000000000000000002'
const otherUserId = '00000000000000000000000003'
let runtime: Miniflare
let db: D1Database

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: ['DB'],
  }))
  db = await runtime.getD1Database('DB') as unknown as D1Database
  const legacySchema = SCHEMA_STATEMENTS.filter((sql) => !ATTACHMENT_REFERENCE_SCHEMA.includes(sql))
    .map((sql) => sql.replace(/^    attachment_refs_.*\n/gm, ''))
  await db.batch(legacySchema.map((sql) => db.prepare(sql)))
  await db.batch([
    insertNote('existing', 'legacy-user', `![current](/api/files/${currentId})`),
    insertVersion('existing-version', 'legacy-user', `![old](/api/files/${historicalId})`),
  ])
  await initializeDatabase({ DB: db } as Env)
})

afterAll(async () => { await runtime?.dispose() })

function insertNote(id: string, user: string, content: string, key: string | null = null) {
  return db.prepare(
    'INSERT INTO notes (id, user_id, content, content_key, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 1)',
  ).bind(id, user, content, key)
}

function insertVersion(id: string, user: string, content: string) {
  return db.prepare(
    `INSERT INTO note_versions (id, user_id, note_id, title, content, size, created_at) VALUES (?1, ?2, ?1, '', ?3, 0, 1)`,
  ).bind(id, user, content)
}

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM notes WHERE user_id <> 'legacy-user'"),
    db.prepare("DELETE FROM note_versions WHERE user_id <> 'legacy-user'"),
    insertNote('note', 'user', `![current](/api/files/${currentId})`),
    insertVersion('version', 'user', `![old](/api/files/${historicalId})`),
    insertVersion('other-version', 'other-user', `![other](/api/files/${otherUserId})`),
  ])
})

it('reads pre-upgrade references before and after backfill', async () => {
  const expected = new Map([[currentId, 1], [historicalId, 1]])
  expect(await collectAttachmentReferences(db, 'legacy-user')).toEqual(expected)
  await backfillAttachmentReferences(db)
  expect(await collectAttachmentReferences(db, 'legacy-user')).toEqual(expected)
})

it('keeps indexed counts consistent across writes, a legacy edit, and a purge', async () => {
  const note = { content: `![old](/api/files/${currentId})` }
  const next = { content: `![next](/api/files/${otherUserId})` }
  await backfillAttachmentReferences(db)
  await db.batch([
    db.prepare("UPDATE notes SET content = ?1, content_hash = 'next' WHERE id = 'note'").bind(next.content),
    ...indexNoteAttachments(db, 'note', 'user', 'next', next),
    insertVersion('latest', 'user', note.content),
    ...indexVersionAttachments(db, 'latest', 'user', note.content),
  ])
  expect(await collectAttachmentReferences(db, 'user')).toEqual(new Map([
    [currentId, 1], [historicalId, 1], [otherUserId, 1],
  ]))
  await db.prepare("UPDATE notes SET content = '', content_hash = 'legacy-edit' WHERE id = 'note'").run()
  expect(await collectAttachmentReferences(db, 'user')).toEqual(new Map([[currentId, 1], [historicalId, 1]]))
  await backfillAttachmentReferences(db)
  await db.prepare("DELETE FROM note_versions WHERE user_id = 'user'").run()
  expect(await collectAttachmentReferences(db, 'user')).toEqual(new Map())
})

it('keeps the original references if a batch fails after replacing the note body', async () => {
  const next = { content: `![next](/api/files/${otherUserId})` }
  await backfillAttachmentReferences(db)
  await expect(db.batch([
    db.prepare("UPDATE notes SET content = ?1, content_hash = 'next' WHERE id = 'note'").bind(next.content),
    ...indexNoteAttachments(db, 'note', 'user', 'next', next),
    insertNote('note', 'user', 'duplicate fixture'),
  ])).rejects.toThrow()
  expect(await collectAttachmentReferences(db, 'user')).toEqual(new Map([[currentId, 1], [historicalId, 1]]))
})

it('indexes attachments without reducing the maximum D1 note and version size', async () => {
  const ids = Array.from({ length: 4_096 }, (_, i) =>
    `bench${(i + 1).toString(16).padStart(21, '0')}`)
  const links = ids.map((id) => `![file](/api/files/${id})\n`).join('')
  const content = links.padEnd(LIMITS.contentMaxBytes, 'a')
  await db.batch([
    insertNote('large-note', 'large-user', content),
    ...indexNoteAttachments(db, 'large-note', 'large-user', '', { content }),
    insertVersion('large-version', 'large-user', content),
    ...indexVersionAttachments(db, 'large-version', 'large-user', content),
  ])
  expect(await collectAttachmentReferences(db, 'large-user', new Set([ids[0]!, ids.at(-1)!])))
    .toEqual(new Map([[ids[0], 2], [ids.at(-1), 2]]))
})

it('counts references in R2 note projections without reading the body', async () => {
  await insertNote('external', 'user', JSON.stringify([currentId]), 'remote-object').run()
  await backfillAttachmentReferences(db)
  expect((await collectAttachmentReferences(db, 'user')).get(currentId)).toBe(2)
})

it('protects attachments referenced only by retained versions and isolates users', async () => {
  const references = await collectAttachmentReferences(db, 'user')
  expect([...references.keys()].sort()).toEqual([currentId, historicalId])
  expect(references.has(otherUserId)).toBe(false)
})

it('finds historical references beyond the first page and filters candidate IDs', async () => {
  await db.batch(Array.from({ length: 25 }, (_, i) =>
    insertVersion(`a${String(i).padStart(2, '0')}`, 'user', 'plain text')))
  await backfillAttachmentReferences(db)
  const references = await collectAttachmentReferences(db, 'user', new Set([historicalId, otherUserId]))
  expect([...references.keys()]).toEqual([historicalId])
  await db.prepare("DELETE FROM note_versions WHERE user_id = 'user'").run()
  expect((await collectAttachmentReferences(db, 'user')).has(historicalId)).toBe(false)
})

it('counts each attachment at most once per owned note or version across page and projection boundaries', async () => {
  const statements: D1PreparedStatement[] = []
  const ids = [currentId, historicalId, otherUserId]
  const totals = new Map([[currentId, 1], [historicalId, 1]])
  for (let index = 0; index < 63; index++) {
    const id = ids[index % ids.length]!
    const owner = index % 4 === 0 ? 'other-user' : 'user'
    const name = `generated-${String(index).padStart(2, '0')}`
    const inline = `![one](/api/files/${id})\n![two](/api/files/${id})`
    if (index % 3 === 0) statements.push(insertVersion(name, owner, inline))
    else if (index % 3 === 1) statements.push(insertNote(name, owner, inline))
    else statements.push(insertNote(name, owner, JSON.stringify([id]), `remote-${name}`))
    if (owner === 'user') totals.set(id, (totals.get(id) ?? 0) + 1)
  }
  await db.batch(statements)
  await backfillAttachmentReferences(db)
  for (let mask = 0; mask < 1 << ids.length; mask++) {
    const selected = new Set(ids.filter((_, index) => mask & (1 << index)))
    const expected = new Map([...totals].filter(([id]) => selected.has(id)))
    expect(await collectAttachmentReferences(db, 'user', selected)).toEqual(expected)
  }
})
