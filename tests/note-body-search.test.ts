import { Hono } from 'hono'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { SearchResponse } from '../src/shared/types'
import { drainAllFtsQueues, drainFtsQueue, hasPendingFtsWork, rebuildFtsIndex } from '../src/worker/db/fts'
import { storeNoteBody } from '../src/worker/db/note-bodies'
import { initializeDatabase } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import {
  drainAiIndexQueue, enqueueNoteIndex, searchSemanticNotes, setAiSearchEnabled,
} from '../src/worker/mcp/ai-search'
import { fetchMcpNote, getMcpNoteContext, readMcpNote, searchMcpNotes } from '../src/worker/mcp/retrieval'
import { searchRoutes, searchUserNotes } from '../src/worker/routes/search'

const runtime = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: 'export default { fetch() { return new Response() } }',
  d1Databases: ['DB'],
  r2Buckets: ['NOTE_BODIES'],
}))
let env: Env
beforeAll(async () => {
  const bindings = await runtime.getBindings<Env>()
  env = { ...bindings, NOTE_BODY_BACKEND: 'r2' }
  expect(await initializeDatabase(env)).toEqual({ ftsEnabled: true })
})
afterAll(() => runtime.dispose())

it('lets a second request initialize the database while the first request is suspended', async () => {
  const firstRead = Promise.withResolvers<void>()
  let reads = 0
  const db = {
    prepare(sql: string) {
      const statement = env.DB.prepare(sql)
      if (++reads !== 1) return statement
      return {
        bind(key: string) {
          return {
            async first() {
              await firstRead.promise
              return statement.bind(key).first()
            },
          }
        },
      }
    },
  } as unknown as D1Database
  const bindings = { ...env, DB: db }
  const first = initializeDatabase(bindings)
  const second = initializeDatabase(bindings)
  try {
    expect(reads).toBe(2)
    await expect(second).resolves.toEqual({ ftsEnabled: true })
    await expect(initializeDatabase(bindings)).resolves.toEqual({ ftsEnabled: true })
    expect(reads).toBe(2)
  } finally {
    firstRead.resolve()
    await Promise.all([first, second])
  }
})

async function createNote(
  id: string,
  userId: string,
  title: string,
  content: string,
  options: { d1?: boolean; folderId?: string; deletedAt?: number; updatedAt?: number } = {},
): Promise<void> {
  const stored = await storeNoteBody({ ...env, NOTE_BODY_BACKEND: options.d1 ? 'd1' : 'r2' }, content)
  await env.DB.prepare(
    `INSERT INTO notes (id, user_id, title, content, content_key, folder_id, is_starred,
                         created_at, updated_at, deleted_at, excerpt)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 1, ?7, ?8, 'profile excerpt')`,
  ).bind(
    id, userId, title, stored.content, stored.content_key, options.folderId ?? null,
    options.updatedAt ?? 1, options.deletedAt ?? null,
  ).run()
}

it('finds matching D1 and R2 bodies after newer nonmatches with the same title rank', async () => {
  const user = 'lexical-owner'
  const folderId = 'search-folder'
  await env.DB.prepare("INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES (?1, ?2, 'Search Folder', 1, 1)")
    .bind(folderId, user).run()
  const title = 'TitleToken'
  const content = `${'😀'.repeat(205)} cafÉ Code%_\\path and details`
  for (let index = 0; index < 8; index++) {
    await createNote(`decoy-${index}`, user, title, 'CodeAB\\path', { folderId, updatedAt: 10 })
  }
  await createNote('match-d1', user, title, content, { folderId, d1: true })
  await createNote('match-r2', user, title, content, { folderId })
  await createNote('match-trash', user, title, content, { folderId, deletedAt: 10 })
  await createNote('match-unfiled', user, title, content, { updatedAt: 20 })
  await createNote('match-other', 'another-owner', title, content, { folderId })

  const query = 'CoDe%_\\path titletoken folder:"Search Folder" is:starred is:unarchived'
  const app = new Hono<AppBindings>()
  app.use('*', (c, next) => {
    c.set('userId', user)
    c.set('database', { ftsEnabled: false })
    return next()
  })
  app.route('/api', searchRoutes)
  const response = await app.request(`/api/search?q=${encodeURIComponent(query)}&limit=2`, {}, env)
  expect(response.status).toBe(200)
  const result = await response.json() as SearchResponse
  expect(result.mode).toBe('like')
  expect(result.results.map(({ note }) => note.id)).toEqual(['match-d1', 'match-r2'])
  expect(result.results[1]).toMatchObject({
    score: result.results[0]!.score,
    snippet: result.results[0]!.snippet,
  })
  expect(result.results[1]?.snippet).toContain('Code%_\\path and details')
  expect((await searchUserNotes(env, user, `${query} in:trash`, 5, true, false)).results.map(({ note }) => note.id))
    .toEqual(['match-trash'])
  expect((await searchUserNotes(env, user, 'café', 5, false)).results).toEqual([])
  expect((await searchUserNotes({ DB: env.DB }, user, 'is:starred', 1, false)).results[0]?.snippet)
    .toBe('profile excerpt')
})

it('preserves full-text matches through a rebuild and a retried queue drain', async () => {
  const user = 'fts-owner'
  const id = 'r2-fts-note'
  await createNote(id, user, 'Report', 'before \u4e2d\u6587\u68c0\u7d22 after')
  await createNote('d1-fts-note', user, 'Local report', 'before \u4e2d\u6587\u68c0\u7d22 after', { d1: true })
  expect(await rebuildFtsIndex(env, user)).toBe(2)
  const initial = await searchUserNotes(env, user, '\u4e2d\u6587\u68c0\u7d22', 5, true, false)
  expect(initial.mode).toBe('fts')
  expect(new Set(initial.results.map(({ note }) => note.id))).toEqual(new Set([id, 'd1-fts-note']))
  expect(initial.results.every(({ snippet }) => snippet.includes('before \u4e2d\u6587\u68c0\u7d22 after'))).toBe(true)

  const next = await storeNoteBody(env, 'body queuewinner')
  await env.DB.batch([
    env.DB.prepare("UPDATE notes SET content = ?1, content_key = ?2, rev = 2, updated_at = 2 WHERE id = ?3")
      .bind(next.content, next.content_key, id),
    env.DB.prepare("INSERT INTO fts_index_queue (user_id, note_id, kind, created_at) VALUES (?1, ?2, 'upsert', 1)")
      .bind(user, id),
  ])
  await expect(drainFtsQueue({ DB: env.DB }, user, 50, true)).rejects.toMatchObject({ status: 503 })
  expect(await hasPendingFtsWork(env.DB, user)).toBe(true)
  expect(await drainAllFtsQueues(env)).toBe(1)
  const updated = await searchUserNotes(env, user, 'queuewinner', 5, true, false)
  expect(updated.mode).toBe('fts')
  expect(updated.results.map(({ note, snippet }) => [note.id, note.rev, snippet]))
    .toEqual([[id, 2, 'body queuewinner']])
  expect((await searchUserNotes(env, user, '\u4e2d\u6587\u68c0\u7d22', 5, true, false)).results.map(({ note }) => note.id))
    .toEqual(['d1-fts-note'])
})

it('returns R2 Markdown, headings and lexical matches through MCP retrieval', async () => {
  const user = 'mcp-owner'
  const id = 'mcp-r2-note'
  const origin = 'https://inkstone.example'
  const body = '# Intro\n\nMcpLookup\n\n# Next\n\nnext body'
  await createNote(id, user, 'MCP report', body)

  expect(await fetchMcpNote(env, user, origin, `note:${id}`)).toMatchObject({ text: body })
  expect(await readMcpNote(env, user, origin, { noteId: id, section: 'intro' })).toMatchObject({
    content: '# Intro\n\nMcpLookup\n\n',
    section: { slug: 'intro', line: 1 },
  })
  expect(await getMcpNoteContext(env, user, origin, id)).toMatchObject({
    outline: [{ slug: 'intro' }, { slug: 'next' }],
  })
  expect(await searchMcpNotes(env, user, origin, false, { mode: 'lexical', query: 'McpLookup' }))
    .toMatchObject({ mode: 'lexical', results: [{ id, source: 'lexical' }] })
  await expect(fetchMcpNote(env, 'another-owner', origin, id)).rejects.toMatchObject({ status: 404 })
})

it('sends Markdown hydrated from R2 to the embedding model', async () => {
  const user = 'ai-owner'
  const id = 'ai-r2-note'
  const content = '# Semantic\n\nDistinct R2 Markdown'
  const embedded: string[] = []
  const aiEnv = {
    ...env,
    AI: {
      async run<T>(_model: string, input: unknown): Promise<T> {
        embedded.push(...(input as { text: string[] }).text)
        return { data: [[1, 0]] } as T
      },
    },
  }
  await createNote(id, user, 'Embedding title', content)
  await setAiSearchEnabled(env.DB, user, true)
  await enqueueNoteIndex(env.DB, user, id, 'embed', 1)
  expect(await drainAiIndexQueue(aiEnv, 5)).toEqual({ processed: 1 })
  expect(embedded).toEqual([`Embedding title\n${content}`])
  expect(await searchSemanticNotes(aiEnv, env.DB, user, 'query', {})).toMatchObject([{ id, score: 1 }])
})
