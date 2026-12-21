// @vitest-environment node
import { Hono } from 'hono'
import { Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { filesRoutes } from '../src/worker/routes/files'

const image = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nngAAAAASUVORK5CYII=', 'base64'))
const noteId = '00000000000000000000000001'

const runtime = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response() } }',
  d1Databases: ['DB'],
  r2Buckets: ['FILES'],
})
let env: Env
beforeAll(async () => {
  env = await runtime.getBindings<Env>()
  await initializeDatabase(env)
  await env.DB.prepare('INSERT INTO notes (id, user_id, created_at, updated_at) VALUES (?1, ?2, 1, 1)')
    .bind(noteId, 'owner').run()
})
afterEach(() => vi.unstubAllGlobals())
afterAll(() => runtime.dispose())

const app = new Hono<AppBindings>()
app.use('*', (c, next) => {
  const userId = c.req.header('test-user')
  if (userId) c.set('userId', userId)
  return next()
})
app.route('/api/files', filesRoutes)
app.onError((error, c) => errorResponse(c, error))

function localize(bindings: Env, userId: string, headers = {}): Promise<Response> {
  return Promise.resolve(app.request('http://localhost/api/files/localize-image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'test-user': userId, ...headers },
    body: JSON.stringify({ noteId, url: 'https://images.example/picture.png' }),
  }, bindings))
}

it('keeps import disabled in local HTTP regardless of incoming headers', async () => {
  const outbound = vi.fn()
  vi.stubGlobal('fetch', outbound)
  const response = await localize(env, 'owner', {
    Host: 'inkstone.example',
    'CF-Ray': 'abcd-TEST',
    'X-Forwarded-Proto': 'https',
    EXTERNAL_IMAGE_IMPORT_ENABLED: 'true',
  })
  expect(response.status).toBe(503)
  expect(outbound).not.toHaveBeenCalled()
})

it('authenticates and checks ownership before storing image bytes as a private attachment', async () => {
  const enabled = { ...env, EXTERNAL_IMAGE_IMPORT_ENABLED: 'true' }
  const outbound = vi.fn().mockResolvedValue(new Response(image, { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', outbound)

  expect((await localize(enabled, '')).status).toBe(401)
  expect((await localize(enabled, 'other')).status).toBe(400)
  expect(outbound).not.toHaveBeenCalled()

  const created = await localize(enabled, 'owner')
  expect(created.status).toBe(201)
  const file = await created.json() as { url: string; noteId: string; width: number }
  expect(file).toMatchObject({ noteId, width: 1 })
  expect((await app.request(file.url, { headers: { 'test-user': 'other' } }, enabled)).status).toBe(401)
  const downloaded = await app.request(file.url, { headers: { 'test-user': 'owner' } }, enabled)
  expect(downloaded.status).toBe(200)
  expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(image)
  expect(downloaded.headers.get('Cache-Control')).toBe('private, no-store')
})
