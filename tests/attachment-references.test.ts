import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { collectAttachmentReferences } from '../src/worker/attachments/references'

const currentId = '00000000000000000000000001'
const historicalId = '00000000000000000000000002'
const otherUserId = '00000000000000000000000003'
let sqlite: DatabaseSync
let db: D1Database

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE notes (id TEXT PRIMARY KEY, user_id TEXT, content TEXT, content_key TEXT);
    CREATE TABLE note_versions (id TEXT PRIMARY KEY, user_id TEXT, content TEXT);
  `)
  sqlite.prepare('INSERT INTO notes (id, user_id, content) VALUES (?, ?, ?)')
    .run('note', 'user', `![current](/api/files/${currentId})`)
  sqlite.prepare('INSERT INTO note_versions VALUES (?, ?, ?)')
    .run('version', 'user', `![old](/api/files/${historicalId})`)
  sqlite.prepare('INSERT INTO note_versions VALUES (?, ?, ?)')
    .run('other-version', 'other-user', `![other](/api/files/${otherUserId})`)
  db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all() {
              const args = Object.fromEntries(values.map((value, i) => [String(i + 1), value]))
              return { results: sqlite.prepare(sql).all(args as never) }
            },
          }
        },
      }
    },
  } as unknown as D1Database
})

afterEach(() => sqlite.close())

it('counts references in R2 note projections without reading the body', async () => {
  sqlite.prepare('INSERT INTO notes (id, user_id, content, content_key) VALUES (?, ?, ?, ?)')
    .run('external', 'user', JSON.stringify([currentId]), 'remote-object')
  expect((await collectAttachmentReferences(db, 'user')).get(currentId)).toBe(2)
})

it('protects attachments referenced only by retained versions and isolates users', async () => {
  const references = await collectAttachmentReferences(db, 'user')
  expect([...references.keys()].sort()).toEqual([currentId, historicalId])
  expect(references.has(otherUserId)).toBe(false)
})

it('finds historical references beyond the first page and filters candidate IDs', async () => {
  const insert = sqlite.prepare('INSERT INTO note_versions VALUES (?, ?, ?)')
  for (let i = 0; i < 25; i++) insert.run(`a${String(i).padStart(2, '0')}`, 'user', 'plain text')
  const references = await collectAttachmentReferences(db, 'user', new Set([historicalId, otherUserId]))
  expect([...references.keys()]).toEqual([historicalId])
  sqlite.prepare('DELETE FROM note_versions WHERE user_id = ?').run('user')
  expect((await collectAttachmentReferences(db, 'user')).has(historicalId)).toBe(false)
})

it('counts each attachment at most once per owned note or version across page and projection boundaries', async () => {
  const insertVersion = sqlite.prepare('INSERT INTO note_versions VALUES (?, ?, ?)')
  const insertNote = sqlite.prepare('INSERT INTO notes VALUES (?, ?, ?, ?)')
  const ids = [currentId, historicalId, otherUserId]
  const totals = new Map([[currentId, 1], [historicalId, 1]])
  for (let index = 0; index < 63; index++) {
    const id = ids[index % ids.length]!
    const owner = index % 4 === 0 ? 'other-user' : 'user'
    const name = `generated-${String(index).padStart(2, '0')}`
    const inline = `![one](/api/files/${id})\n![two](/api/files/${id})`
    if (index % 3 === 0) insertVersion.run(name, owner, inline)
    else if (index % 3 === 1) insertNote.run(name, owner, inline, null)
    else insertNote.run(name, owner, JSON.stringify([id]), `remote-${name}`)
    if (owner === 'user') totals.set(id, (totals.get(id) ?? 0) + 1)
  }
  for (let mask = 0; mask < 1 << ids.length; mask++) {
    const selected = new Set(ids.filter((_, index) => mask & (1 << index)))
    const expected = new Map([...totals].filter(([id]) => selected.has(id)))
    expect(await collectAttachmentReferences(db, 'user', selected)).toEqual(expected)
  }
})
