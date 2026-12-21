import { Hono } from 'hono'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { filesRoutes } from '../src/worker/routes/files'

const image = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nngAAAAASUVORK5CYII=', 'base64'))
const noteId = '00000000000000000000000001'

const runtime = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: 'export default { fetch() { return new Response() } }',
  d1Databases: ['DB'],
  r2Buckets: ['FILES'],
}))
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

function hostImage(bindings: Env, userId: string, file: File): Promise<Response> {
  const form = new FormData()
  form.set('file', file)
  form.set('noteId', noteId)
  return Promise.resolve(app.request('http://localhost/api/files/hosted-image', {
    method: 'POST',
    headers: { 'test-user': userId },
    body: form,
  }, bindings))
}

it('sends only explicit image uploads to Lsky Pro and keeps the token server-side', async () => {
  const hostUrl = 'https://images.example/api/v1/upload'
  const publicUrl = 'https://cdn.example/assets/picture.png'
  const enabled = {
    ...env, LSKY_PRO_UPLOAD_URL: hostUrl, LSKY_PRO_TOKEN: 'fixture-only-token',
  }
  const outbound = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.href).toBe(hostUrl)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-only-token')
    const file = (init.body as FormData).get('file') as File
    expect(file.name).toBe('picture.png')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(image)
    return Response.json({ status: true, data: { links: { url: publicUrl } } })
  })
  vi.stubGlobal('fetch', outbound)
  const file = new File([image], 'picture.png', { type: 'image/png' })
  expect((await hostImage(env, 'owner', file)).status).toBe(503)
  expect((await hostImage(enabled, 'other', file)).status).toBe(400)
  expect((await hostImage(enabled, 'owner', new File(['text'], 'fake.png', { type: 'image/png' }))).status).toBe(415)
  expect(outbound).not.toHaveBeenCalled()

  const privateCount = () => env.DB.prepare('SELECT COUNT(*) AS count FROM attachments').first('count')
  const countBefore = await privateCount()
  const created = await hostImage(enabled, 'owner', file)
  expect(created.status).toBe(201)
  expect(await created.json()).toEqual({ url: publicUrl, filename: 'picture.png', mime: 'image/png' })
  expect(outbound).toHaveBeenCalledTimes(1)
  expect(await privateCount()).toBe(countBefore)
})

it('rejects redirect responses instead of forwarding the image host token', async () => {
  const enabled = {
    ...env, LSKY_PRO_UPLOAD_URL: 'https://images.example/api/v1/upload', LSKY_PRO_TOKEN: 'fixture-only-token',
  }
  const outbound = vi.fn().mockResolvedValue(new Response(null, {
    status: 302, headers: { Location: 'https://cdn.example/upload' },
  }))
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage(enabled, 'owner', new File([image], 'picture.png', { type: 'image/png' }))
  expect(response.status).toBe(502)
  expect(outbound).toHaveBeenCalledTimes(1)
  expect(await response.text()).not.toContain('fixture-only-token')
})
