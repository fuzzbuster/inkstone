import { Hono } from 'hono'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { filesRoutes } from '../src/worker/routes/files'
import { attachmentObjectKey } from '../src/worker/attachments/keys'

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

const lskyHost = {
  IMAGE_HOST_PROVIDER: 'lsky',
  IMAGE_HOST_LSKY_UPLOAD_URL: 'https://images.example/api/v1/upload',
  IMAGE_HOST_LSKY_TOKEN: 'fixture-only-token',
}

it('sends only explicit image uploads to Lsky Pro and keeps the token server-side', async () => {
  const publicUrl = 'https://cdn.example/assets/picture.png'
  const enabled = { ...env, ...lskyHost }
  const outbound = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.href).toBe(lskyHost.IMAGE_HOST_LSKY_UPLOAD_URL)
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
  const enabled = { ...env, ...lskyHost }
  const outbound = vi.fn().mockResolvedValue(new Response(null, {
    status: 302, headers: { Location: 'https://cdn.example/upload' },
  }))
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage(enabled, 'owner', new File([image], 'picture.png', { type: 'image/png' }))
  expect(response.status).toBe(502)
  expect(outbound).toHaveBeenCalledTimes(1)
  expect(await response.text()).not.toContain('fixture-only-token')
})

const png = () => new File([image], 'picture.png', { type: 'image/png' })

async function pruneFixture(userId: string) {
  const form = new FormData()
  form.set('file', new File(['orphan'], 'orphan.txt', { type: 'text/plain' }))
  const response = await app.request('/api/files', {
    method: 'POST', headers: { 'test-user': userId }, body: form,
  }, env)
  expect(response.status).toBe(201)
  return await response.json() as { id: string; url: string; size: number }
}

function concurrentNoteChange(userId: string, afterBatch = 1): Env {
  let batches = 0
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        const result = await target.batch(statements)
        if (++batches === afterBatch) {
          await target.prepare(
            `INSERT INTO changes (user_id, entity, entity_id, op, at) VALUES (?1, 'note', 'editing-note', 'upsert', 1)`,
          ).bind(userId).run()
        }
        return result
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { ...env, DB: db }
}

it('reports an interrupted prune as a conflict and removes the orphan after a quiet retry', async () => {
  const userId = 'prune-concurrent'
  const file = await pruneFixture(userId)
  const request = { method: 'POST', headers: { 'test-user': userId } }
  const interrupted = await app.request('/api/files/prune', request, concurrentNoteChange(userId))
  expect(interrupted.status).toBe(409)
  expect(await interrupted.json()).toMatchObject({ error: { code: 'conflict' } })
  expect((await app.request(file.url, { headers: request.headers }, env)).status).toBe(200)
  expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM attachment_cleanup WHERE user_id = ?1')
    .bind(userId).first('count')).toBe(0)

  const retry = await app.request('/api/files/prune', request, env)
  expect(retry.status).toBe(200)
  expect(await retry.json()).toMatchObject({ removed: 1, freedBytes: file.size })
  expect((await app.request(file.url, { headers: request.headers }, env)).status).toBe(404)
})

it('still prunes the orphan when another user edits a note', async () => {
  const userId = 'prune-other-user'
  const file = await pruneFixture(userId)
  const response = await app.request('/api/files/prune', {
    method: 'POST', headers: { 'test-user': userId },
  }, concurrentNoteChange('different-user'))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ removed: 1, freedBytes: file.size })
  expect((await app.request(file.url, { headers: { 'test-user': userId } }, env)).status).toBe(404)
})

it('reports a conflict if note edits interrupt a later prune batch', async () => {
  const userId = 'prune-later-batch'
  const files = Array.from({ length: 34 }, (_, index) => ({
    id: index.toString().padStart(26, '0'),
    user_id: userId, mime: 'text/plain', filename: 'orphan.txt',
  }))
  await env.DB.batch(files.map((file) => env.DB.prepare(
    `INSERT INTO attachments (id, user_id, filename, mime, size, sha256, storage, created_at)
     VALUES (?1, ?2, 'orphan.txt', 'text/plain', 6, ?1, 'r2', 1)`,
  ).bind(file.id, userId)))
  await Promise.all(files.map(file => env.FILES!.put(attachmentObjectKey(file), 'orphan')))
  const response = await app.request('/api/files/prune', {
    method: 'POST', headers: { 'test-user': userId },
  }, concurrentNoteChange(userId, 3))
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ error: { code: 'conflict' } })
  expect((await app.request('/api/files/' + files[0]!.id, { headers: { 'test-user': userId } }, env)).status).toBe(404)
  expect((await app.request('/api/files/' + files[33]!.id, { headers: { 'test-user': userId } }, env)).status).toBe(200)
  const retry = await app.request('/api/files/prune', {
    method: 'POST', headers: { 'test-user': userId },
  }, env)
  expect(retry.status).toBe(200)
  expect(await retry.json()).toMatchObject({ removed: 1, freedBytes: 6 })
})

it.each([
  {
    settings: { IMAGE_HOST_PROVIDER: 'smms', IMAGE_HOST_SMMS_TOKEN: 'see-token' },
    endpoint: 'https://s.ee/api/v1/file/upload',
    authorization: 'see-token',
    field: 'smfile',
    payload: { code: 200, data: { url: 'https://cdn.example/picture.png' } },
  },
  {
    settings: { IMAGE_HOST_PROVIDER: 'smms', IMAGE_HOST_SMMS_DOMAIN: 'smms.app', IMAGE_HOST_SMMS_TOKEN: 'smms-token' },
    endpoint: 'https://smms.app/api/v2/upload',
    authorization: 'smms-token',
    field: 'smfile',
    payload: { success: true, data: { url: 'https://cdn.example/picture.png' } },
  },
  {
    settings: { IMAGE_HOST_PROVIDER: 'imgur', IMAGE_HOST_IMGUR_CLIENT_ID: 'imgur-client' },
    endpoint: 'https://api.imgur.com/3/image',
    authorization: 'Client-ID imgur-client',
    field: 'image',
    payload: { success: true, data: { link: 'https://cdn.example/picture.png' } },
  },
])('uploads through $endpoint with the provider form and authorization', async (fixture) => {
  const outbound = vi.fn(async (input: URL | string, init: RequestInit) => {
    expect(String(input)).toBe(fixture.endpoint)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(new Headers(init.headers).get('Authorization')).toBe(fixture.authorization)
    const file = (init.body as FormData).get(fixture.field)
    expect(file).toBeInstanceOf(File)
    expect(new Uint8Array(await (file as File).arrayBuffer())).toEqual(image)
    return Response.json(fixture.payload)
  })
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...fixture.settings }, 'owner', png())
  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({ url: 'https://cdn.example/picture.png', filename: 'picture.png', mime: 'image/png' })
  expect(outbound).toHaveBeenCalledTimes(1)
})

it('requires an explicit image host provider and complete provider settings', async () => {
  const outbound = vi.fn()
  vi.stubGlobal('fetch', outbound)
  for (const settings of [
    { IMAGE_HOST_PROVIDER: 'lsky', IMAGE_HOST_LSKY_UPLOAD_URL: 'https://new.example/api/v1/upload' },
    { IMAGE_HOST_PROVIDER: 'smms', IMAGE_HOST_SMMS_DOMAIN: 'private.example', IMAGE_HOST_SMMS_TOKEN: 'secret' },
    { IMAGE_HOST_PROVIDER: 's3', IMAGE_HOST_S3_ENDPOINT: 'https://127.0.0.1' },
    { IMAGE_HOST_PROVIDER: 'unknown' },
    { IMAGE_HOST_LSKY_UPLOAD_URL: lskyHost.IMAGE_HOST_LSKY_UPLOAD_URL, IMAGE_HOST_LSKY_TOKEN: lskyHost.IMAGE_HOST_LSKY_TOKEN },
  ]) {
    expect((await hostImage({ ...env, ...settings }, 'owner', png())).status).toBe(503)
  }
  expect(outbound).not.toHaveBeenCalled()
})

const githubHost = {
  IMAGE_HOST_PROVIDER: 'github',
  IMAGE_HOST_GITHUB_REPO: 'owner/images',
  IMAGE_HOST_GITHUB_BRANCH: 'main',
  IMAGE_HOST_GITHUB_PATH: 'notes and images',
  IMAGE_HOST_GITHUB_TOKEN: 'fixture-github',
}

it('creates a new GitHub file only after verifying the target repo is public', async () => {
  const repoUrl = 'https://api.github.com/repos/owner/images'
  let rawUrl: string
  const outbound = vi.fn(async (input: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-github')
    expect(init.redirect).toBe('manual')
    if (input === repoUrl) return Response.json({ private: false })
    const key = input.slice(`${repoUrl}/contents/`.length)
    expect(input).toMatch(/^https:\/\/api\.github\.com\/repos\/owner\/images\/contents\/notes%20and%20images\/[a-f0-9-]+\.png$/)
    expect(init.method).toBe('PUT')
    const body = JSON.parse(init.body as string)
    expect(body.branch).toBe('main')
    expect(new Uint8Array(Buffer.from(body.content, 'base64'))).toEqual(image)
    expect(body).not.toHaveProperty('sha')
    rawUrl = `https://raw.githubusercontent.com/owner/images/main/${key}`
    return Response.json({ content: { download_url: rawUrl } }, { status: 201 })
  })
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...githubHost }, 'owner', png())
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ url: rawUrl! })
  expect(outbound.mock.calls.map(([url]) => url)).toEqual([repoUrl, expect.stringContaining('/contents/')])
})

it('rejects private GitHub repositories before sending image bytes', async () => {
  const outbound = vi.fn().mockResolvedValue(Response.json({ private: true }))
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...githubHost }, 'owner', png())
  expect(response.status).toBe(502)
  expect(outbound).toHaveBeenCalledTimes(1)
  expect(await response.text()).not.toContain('fixture-github')
})

it.each([true, false])('signs a separate S3 upload and returns the public URL (path style: %s)', async (pathStyle) => {
  const enabled = {
    ...env,
    IMAGE_HOST_PROVIDER: 's3',
    IMAGE_HOST_S3_ENDPOINT: 'https://objects.example.com',
    IMAGE_HOST_S3_REGION: 'us-east-1',
    IMAGE_HOST_S3_BUCKET: 'pictures',
    IMAGE_HOST_S3_KEY_PREFIX: 'note images',
    IMAGE_HOST_S3_PATH_STYLE: String(pathStyle),
    IMAGE_HOST_S3_PUBLIC_BASE_URL: 'https://cdn.example/folder/',
    IMAGE_HOST_S3_ACCESS_KEY_ID: 'test-access-key',
    IMAGE_HOST_S3_SECRET_ACCESS_KEY: 'test-secret-key',
  }
  const outbound = vi.fn(async (request: Request, init: RequestInit) => {
    const url = new URL(request.url)
    expect(url.hostname).toBe(pathStyle ? 'objects.example.com' : 'pictures.objects.example.com')
    expect(url.pathname.startsWith(pathStyle ? '/pictures/note%20images/' : '/note%20images/')).toBe(true)
    expect(request.method).toBe('PUT')
    expect(init.redirect).toBe('manual')
    expect(request.headers.get('Authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=test-access-key\//)
    expect(request.headers.get('Content-Type')).toBe('image/png')
    expect(request.headers.has('X-Amz-ACL')).toBe(false)
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(image)
    return new Response(null)
  })
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage(enabled, 'owner', png())
  expect(response.status).toBe(201)
  const body = await response.json() as { url: string }
  expect(body.url).toMatch(/^https:\/\/cdn\.example\/folder\/note%20images\/[a-f0-9-]+\.png$/)
  expect(outbound).toHaveBeenCalledTimes(1)
})

const cloudHost = { IMAGE_HOST_PROVIDER: 'picgo-cloud', IMAGE_HOST_PICGO_CLOUD_TOKEN: 'fixture-cloud' }

it('finishes PicGo Cloud uploads through its API without forwarding the token to object storage', async () => {
  const signedUrl = 'https://objects.example/signed-upload?X-Amz-Signature=fixture'
  const finishedUrl = 'https://cdn.example/picgo/image.png'
  const outbound = vi.fn(async (input: URL | string, init: RequestInit) => {
    if (String(input) === signedUrl) {
      expect(init.method).toBe('PUT')
      expect(init.redirect).toBe('manual')
      expect(new Headers(init.headers).get('Authorization')).toBeNull()
      expect(new Headers(init.headers).get('Content-Type')).toBe('image/png')
      expect(new Uint8Array(await (init.body as Blob).arrayBuffer())).toEqual(image)
      return new Response(null)
    }
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-cloud')
    if (input === 'https://api.picgo.app/api/upload/presign') {
      expect(JSON.parse(init.body as string)).toEqual({ filename: 'picture.png', contentType: 'image/png' })
      return Response.json({
        success: true, objectKey: 'object-key', publicId: 'public-id', uploadUrl: signedUrl,
        method: 'PUT', headers: { 'Content-Type': 'image/png' },
      })
    }
    expect(input).toBe('https://api.picgo.app/api/album-items/complete')
    expect(JSON.parse(init.body as string)).toEqual({ filename: 'picture.png', objectKey: 'object-key', publicId: 'public-id' })
    return Response.json({ success: true, data: { item: { imgUrl: finishedUrl } } })
  })
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...cloudHost }, 'owner', png())
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ url: finishedUrl })
  expect(outbound.mock.calls.map(([input]) => String(input))).toEqual([
    'https://api.picgo.app/api/upload/presign', signedUrl, 'https://api.picgo.app/api/album-items/complete',
  ])
})

it('rejects a PicGo signed upload instruction containing an authorization header', async () => {
  const outbound = vi.fn().mockResolvedValue(Response.json({
    success: true, objectKey: 'object-key', publicId: 'public-id',
    uploadUrl: 'https://objects.example/upload', headers: { Authorization: 'unexpected' },
  }))
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...cloudHost }, 'owner', png())
  expect(response.status).toBe(502)
  expect(outbound).toHaveBeenCalledTimes(1)
})

it.each([false, true])('completes or aborts PicGo multipart uploads as needed (failure: %s)', async (fail) => {
  const partSize = 5 * 1024 * 1024
  const payload = new Uint8Array(partSize * 2)
  payload.set(image)
  const part = (partNumber: number) => ({ partNumber, url: `https://objects.example/part/${partNumber}`, method: 'PUT' })
  const outbound = vi.fn(async (input: URL | string, init: RequestInit) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    if (url.hostname === 'objects.example') {
      expect(headers.get('Authorization')).toBeNull()
      expect((init.body as Blob).size).toBe(partSize)
      if (fail && url.pathname.endsWith('/2')) return new Response(null, { status: 500 })
      return new Response(null, { headers: { ETag: `"${url.pathname.at(-1)}"` } })
    }
    expect(headers.get('Authorization')).toBe('Bearer fixture-cloud')
    const body = JSON.parse(init.body as string)
    switch (url.pathname) {
      case '/api/upload/multipart/initiate':
        expect(body.sizeBytes).toBe(payload.length)
        return Response.json({
          success: true, uploadId: 'upload-id', objectKey: 'object-key', publicId: 'public-id',
          partSize, partCount: 2, parts: [part(1)],
        })
      case '/api/upload/multipart/part-urls':
        expect(body).toEqual({ uploadId: 'upload-id', objectKey: 'object-key', partNumbers: [2] })
        return Response.json({ success: true, parts: [part(2)] })
      case '/api/upload/multipart/complete':
        expect(body.parts).toEqual([{ partNumber: 1, etag: '"1"' }, { partNumber: 2, etag: '"2"' }])
        return Response.json({ success: true })
      case '/api/upload/multipart/abort':
        expect(body).toEqual({ uploadId: 'upload-id', objectKey: 'object-key' })
        return Response.json({ success: true })
      case '/api/album-items/complete':
        expect(body).toEqual({ objectKey: 'object-key', publicId: 'public-id', filename: 'large.png' })
        return Response.json({ success: true, data: { item: { imgUrl: 'https://cdn.example/large.png' } } })
      default:
        throw new Error(`Unexpected PicGo Cloud endpoint: ${url.pathname}`)
    }
  })
  vi.stubGlobal('fetch', outbound)
  const response = await hostImage({ ...env, ...cloudHost }, 'owner', new File([payload], 'large.png', { type: 'image/png' }))
  expect(response.status).toBe(fail ? 502 : 201)
  const paths = outbound.mock.calls.map(([input]) => new URL(input).pathname)
  expect(paths).toEqual([
    '/api/upload/multipart/initiate', '/api/upload/multipart/part-urls', '/part/1', '/part/2',
    ...(fail ? ['/api/upload/multipart/abort'] : ['/api/upload/multipart/complete', '/api/album-items/complete']),
  ])
})
