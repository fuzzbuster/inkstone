import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { Env } from '../src/worker/env'
import { previewMcpFolderRemoval, removeMcpFolderAndPromote } from '../src/worker/mcp/library'

let runtime: Miniflare
let db: D1Database
const userId = 'owner'

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: ['DB'],
  }))
  db = await runtime.getD1Database('DB') as unknown as D1Database
  const schema = SCHEMA_STATEMENTS.filter(sql =>
    /^CREATE TABLE IF NOT EXISTS (folders|notes|changes|mcp_operations) \(/.test(sql)
    || sql.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_unique_sibling'))
  await db.batch(schema.map(sql => db.prepare(sql)))
})

afterAll(() => runtime?.dispose())

beforeEach(async () => {
  await db.batch(['folders', 'notes', 'changes', 'mcp_operations'].map(table => db.prepare(`DELETE FROM ${table}`)))
})

function folder(id: string, parentId: string | null, name: string, position: number, owner = userId) {
  return db.prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)`,
  ).bind(id, owner, parentId, name, position)
}

function context(database = db) {
  return {
    env: { DB: database } as Env,
    userId,
    origin: 'https://notes.example.org',
    ftsEnabled: false,
    executionCtx: { waitUntil() {} } as unknown as ExecutionContext,
  }
}

const removal = { operationId: 'promote-folder', folderId: 'container', expectedUpdatedAt: 1 }

it.each([
  { nested: false, container: 'Books', child: 'Books', tied: false },
  { nested: true, container: 'Books', child: 'books', tied: true },
  { nested: false, container: 'Folder', child: 'FOLDER', tied: true },
  { nested: true, container: 'Folder', child: 'Different', tied: false },
])('promotes children in place and replays the same result for $child under $container', async ({ nested, container, child, tied }) => {
  const parentId = nested ? 'outer' : null
  await db.batch([
    ...(nested ? [folder('outer', null, 'Outer', 1000)] : []),
    folder('before', parentId, 'Before', 1000),
    folder('container', parentId, container, tied ? 1000 : 2000),
    folder('last', parentId, 'After', tied ? 1000 : 3000),
    folder('first', 'container', child, 1000),
    folder('second', 'container', 'Second', 2000),
    folder('grandchild', 'first', 'Grandchild', 1000),
    folder('unrelated', parentId, child, 1000, 'other user'),
    db.prepare(
      `INSERT INTO notes (id, user_id, folder_id, created_at, updated_at) VALUES ('note', ?1, 'container', 1, 1)`,
    ).bind(userId),
  ])
  const preview = await previewMcpFolderRemoval(db, userId, 'container')
  expect(preview).toMatchObject({ can_apply: true, conflicts: [], notes_to_promote: 1 })
  const result = await removeMcpFolderAndPromote(context(), removal)
  expect(result).toEqual({ ok: true, folder_id: 'container', promoted_to: parentId })
  expect(await removeMcpFolderAndPromote(context(), removal)).toEqual(result)

  const { results } = await db.prepare(
    `SELECT id FROM folders WHERE user_id = ?1 AND parent_id IS ?2 ORDER BY position, created_at, id`,
  ).bind(userId, parentId).all<{ id: string }>()
  expect(results.map(row => row.id)).toEqual(['before', 'first', 'second', 'last'])
  expect(await db.prepare("SELECT parent_id FROM folders WHERE id = 'grandchild'").first('parent_id')).toBe('first')
  expect(await db.prepare("SELECT parent_id FROM folders WHERE id = 'unrelated'").first('parent_id')).toBe(parentId)
  expect(await db.prepare("SELECT folder_id, rev FROM notes WHERE id = 'note'").first()).toEqual({ folder_id: parentId, rev: 2 })
  expect(await db.prepare("SELECT count(*) AS count FROM changes WHERE entity_id = 'container' AND op = 'delete'").first('count')).toBe(1)
})

it.each([Number.MAX_VALUE, -Number.MAX_VALUE])('preserves sibling order when adding or subtracting 1000 rounds to %s', async (boundary) => {
  const siblingIsFirst = boundary > 0
  await db.batch([
    folder('container', null, 'Parent', boundary),
    folder(siblingIsFirst ? 'before' : 'last', null, 'Sibling', boundary),
    folder('aaa', 'container', 'First', 1000),
    folder('zzz', 'container', 'Second', 2000),
  ])
  await removeMcpFolderAndPromote(context(), removal)
  const { results } = await db.prepare('SELECT id, position FROM folders ORDER BY position, created_at, id')
    .all<{ id: string; position: number }>()
  expect(results.map(row => row.id)).toEqual(siblingIsFirst ? ['before', 'aaa', 'zzz'] : ['aaa', 'zzz', 'last'])
  expect(results.map(row => row.position)).toEqual([1000, 2000, 3000])
})

it('reports real sibling conflicts and leaves all folders in place on rejection', async () => {
  await db.batch([
    folder('container', null, 'Container', 1000),
    folder('child', 'container', 'Child', 1000),
    folder('sibling', null, 'CHILD', 2000),
  ])
  expect(await previewMcpFolderRemoval(db, userId, 'container')).toMatchObject({
    can_apply: false,
    conflicts: [{ id: 'child', name: 'Child' }],
  })
  await expect(removeMcpFolderAndPromote(context(), removal)).rejects.toThrow('duplicate a sibling folder name')
  expect(await db.prepare("SELECT parent_id FROM folders WHERE id = 'child'").first('parent_id')).toBe('container')
  expect(await db.prepare('SELECT count(*) AS count FROM changes').first('count')).toBe(0)
})

it('leaves the tree intact when a child is added between planning and committing a promotion', async () => {
  await db.batch([folder('container', null, 'Container', 1000), folder('child', 'container', 'Child', 1000)])
  const concurrentDb = {
    prepare: db.prepare.bind(db),
    async batch(statements: D1PreparedStatement[]) {
      await folder('concurrent', 'container', 'New child', 2000).run()
      return db.batch(statements)
    },
  } as D1Database
  await expect(removeMcpFolderAndPromote(context(concurrentDb), removal)).rejects.toThrow('changed elsewhere')
  expect(await db.prepare("SELECT count(*) AS count FROM folders WHERE parent_id = 'container'").first('count')).toBe(2)
  expect(await db.prepare('SELECT count(*) AS count FROM changes').first('count')).toBe(0)
  await expect(removeMcpFolderAndPromote(context(), removal)).resolves.toMatchObject({ ok: true })
  expect(await db.prepare('SELECT count(*) AS count FROM folders WHERE parent_id IS NULL').first('count')).toBe(2)
})
