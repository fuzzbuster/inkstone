import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { collectAttachmentReferences } from '../src/worker/attachments/references'
import { migrateNoteBodies, readNoteBody, storeNoteBody, sweepNoteBodies, type NoteBodyEnvironment } from '../src/worker/db/note-bodies'
import { initializeDatabase } from '../src/worker/db/schema'
import type { Env } from '../src/worker/env'

let runtime: Miniflare
let storage: NoteBodyEnvironment

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: ['DB'],
    r2Buckets: ['NOTE_BODIES'],
  }))
  storage = {
    DB: await runtime.getD1Database('DB') as unknown as D1Database,
    NOTE_BODIES: await runtime.getR2Bucket('NOTE_BODIES') as unknown as R2Bucket,
    NOTE_BODY_BACKEND: 'r2',
  }
  await initializeDatabase(storage as Env)
})

afterAll(async () => { await runtime?.dispose() })

async function row(id: string) {
  const result = await storage.DB.prepare(
    'SELECT content, content_key, rev, updated_at FROM notes WHERE id = ?1',
  ).bind(id).first<{ content: string; content_key: string | null; rev: number; updated_at: number }>()
  if (!result) throw new Error('Missing fixture note')
  return result
}

it('moves Markdown and its attachment references both ways without changing the revision', async () => {
  const id = 'legacy'
  const attachmentId = '01mab3p5gwk3shdz161c5z1ne4'
  const body = `\uFEFF# Original\r\n\r\nUnicode \u{1F4DD}\r\n![paste](/api/files/${attachmentId})\r\n`
  await storage.DB.prepare(
    'INSERT INTO notes (id, user_id, content, rev, created_at, updated_at) VALUES (?1, ?2, ?3, 3, 1, 2)',
  ).bind(id, 'owner', body).run()
  try {
    expect(await migrateNoteBodies(storage)).toBe(1)
    const external = await row(id)
    expect(external).toMatchObject({ content: JSON.stringify([attachmentId]), rev: 3, updated_at: 2 })
    expect(external.content_key).toMatch(/^note-bodies\//)
    expect(await readNoteBody(storage, external)).toBe(body)
    expect((await collectAttachmentReferences(storage.DB, 'owner')).get(attachmentId)).toBe(1)
    await expect(readNoteBody({}, external)).rejects.toMatchObject({ status: 503 })
    await expect(storeNoteBody({ ...storage, NOTE_BODIES: undefined }, 'new')).rejects.toMatchObject({ status: 503 })

    expect(await migrateNoteBodies({ ...storage, NOTE_BODY_BACKEND: 'd1' })).toBe(1)
    expect(await row(id)).toEqual({ content: body, content_key: null, rev: 3, updated_at: 2 })
    expect(await readNoteBody({}, await row(id))).toBe(body)
  } finally {
    await storage.DB.prepare('DELETE FROM notes WHERE id = ?1').bind(id).run()
  }
})

it('keeps a concurrent edit if its original note changed during R2 staging', async () => {
  const id = 'concurrent'
  await storage.DB.prepare(
    'INSERT INTO notes (id, user_id, content, rev, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 1, 2)',
  ).bind(id, 'owner', 'before').run()
  const bucket = storage.NOTE_BODIES!
  const racingBucket = {
    put: async (key: string, value: string, options: R2PutOptions) => {
      await storage.DB.prepare('UPDATE notes SET content = ?1, rev = 2 WHERE id = ?2')
        .bind('concurrent edit', id).run()
      return bucket.put(key, value, options)
    },
  } as unknown as R2Bucket
  try {
    expect(await migrateNoteBodies({ ...storage, NOTE_BODIES: racingBucket })).toBe(0)
    expect(await row(id)).toMatchObject({ content: 'concurrent edit', content_key: null, rev: 2 })
  } finally {
    await storage.DB.prepare('DELETE FROM notes WHERE id = ?1').bind(id).run()
  }
})

it('gives old body readers a grace period and deletes only unreferenced objects', async () => {
  const bucket = storage.NOTE_BODIES!
  const old = await storeNoteBody(storage, 'previous body')
  const live = await storeNoteBody(storage, 'live body')
  await storage.DB.prepare(
    'INSERT INTO notes (id, user_id, content, content_key, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 1, 2)',
  ).bind('still-live', 'owner', live.content, live.content_key).run()
  const age = Date.now() + 2 * 24 * 60 * 60 * 1000
  await sweepNoteBodies(storage, age)
  expect(await readNoteBody(storage, old)).toBe('previous body')
  await sweepNoteBodies(storage, age + 60 * 60 * 1000)
  expect(await bucket.head(old.content_key!)).toBeNull()
  expect(await readNoteBody(storage, live)).toBe('live body')
})
