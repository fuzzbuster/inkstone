import { AwsClient } from 'aws4fetch'
import { Hono } from 'hono'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { BackupTarget, BackupTargetEditInput, BackupTargetInput } from '../src/shared/types'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { CredentialVault } from '../src/worker/durable/credential-vault'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { hashPassword, PASSWORD_DERIVATION_PATH } from '../src/worker/lib/password'
import { backupRoutes } from '../src/worker/routes/backup'

const currentPassword = 'test-inkstone-password'
const webdav = {
  type: 'webdav',
  name: 'WebDAV backup',
  config: { url: 'https://dav.example.com/remote/', username: 'backup-user', prefix: 'notes' },
  secret: { password: 'stored-webdav-password' },
} satisfies BackupTargetInput
const s3 = {
  type: 's3',
  name: 'S3 backup',
  config: { endpoint: '', region: 'auto', bucket: 'backup-bucket', pathStyle: true, prefix: 'notes' },
  secret: { accessKeyId: 'STOREDACCESSKEY', secretAccessKey: 'stored-s3-secret' },
} satisfies BackupTargetInput

const app = new Hono<AppBindings>()
app.onError((error, c) => errorResponse(c, error))
app.use('*', async (c, next) => {
  c.set('userId', 'backup-owner')
  await next()
})
app.route('/', backupRoutes)

let runtime: Miniflare
let env: Env
const vault = new Map<string, { scope: string; value: unknown }>()
const derivationVault = new CredentialVault({} as DurableObjectState)
const storedVault = {
  idFromName: () => 'test-vault',
  get: () => ({
    async fetch(url: string, init: RequestInit) {
      const request = new Request(url, init)
      const path = new URL(url).pathname
      if (path === PASSWORD_DERIVATION_PATH) return derivationVault.fetch(request)
      const { scope, value, ciphertext } = await request.json() as {
        scope: string; value: unknown; ciphertext: string
      }
      if (path === '/encrypt') {
        const token = crypto.randomUUID()
        vault.set(token, { scope, value })
        return Response.json({ ciphertext: token })
      }
      const entry = vault.get(ciphertext)
      return entry?.scope === scope ? Response.json({ value: entry.value }) : new Response(null, { status: 422 })
    },
  }),
}

const requests: Request[] = []
const files = new Map<string, ArrayBuffer>()
const storageFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  requests.push(request)
  switch (request.method) {
    case 'PROPFIND': return new Response(null, { status: 207 })
    case 'MKCOL': return new Response(null, { status: 201 })
    case 'PUT':
      files.set(request.url, await request.arrayBuffer())
      return new Response(null, { status: 201 })
    case 'GET': return new Response(files.get(request.url))
    case 'DELETE':
      files.delete(request.url)
      return new Response(null, { status: 204 })
    default: throw new Error(`Unexpected backup request: ${request.method}`)
  }
}

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: ['DB'],
  }))
  const db = await runtime.getD1Database('DB') as unknown as D1Database
  const schema = SCHEMA_STATEMENTS.filter((statement) =>
    ['backup_targets', 'login_attempts', 'users'].some((table) =>
      statement.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`)))
  await db.batch(schema.map((statement) => db.prepare(statement)))
  await db.prepare(`INSERT INTO users (id, username, password_hash, login, created_at, last_seen_at)
    VALUES ('backup-owner', 'owner', ?1, 'owner', 0, 0)`)
    .bind(await hashPassword(currentPassword))
    .run()
  env = { DB: db, CREDENTIAL_VAULT: storedVault as unknown as DurableObjectNamespace } as Env
})

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM backup_targets'),
    env.DB.prepare('DELETE FROM login_attempts'),
  ])
  vault.clear()
  files.clear()
  requests.length = 0
  vi.stubGlobal('fetch', storageFetch)
})
afterEach(() => vi.unstubAllGlobals())
afterAll(() => runtime.dispose())

function submit(method: 'PATCH' | 'POST', path: string, body: BackupTargetEditInput) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, env)
}

async function createTarget(input: BackupTargetInput): Promise<BackupTarget> {
  const response = await submit('POST', '/targets', input)
  expect(response.status).toBe(201)
  return response.json()
}

async function expectError(response: Response, status: number, code = 'backup_reauth_required') {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error: { code } })
}

async function expectS3Signature(accessKeyId: string, secretAccessKey: string) {
  const request = requests.at(-1)!
  expect(request.method).toBe('DELETE')
  const headers = new Headers(request.headers)
  headers.delete('Authorization')
  const signer = new AwsClient({ accessKeyId, secretAccessKey, region: 'auto', service: 's3' })
  const signed = await signer.sign(request.url, { method: request.method, headers })
  expect(request.headers.get('Authorization')).toBe(signed.headers.get('Authorization'))
}

it('keeps WebDAV credentials for equivalent URLs and ordinary metadata edits', async () => {
  const target = await createTarget(webdav)
  const path = `/targets/${target.id}`
  const config = { url: 'DAV.example.com/remote', username: ' backup-user ', prefix: '/notes/' }
  const patch = await submit('PATCH', path, { name: 'Renamed', enabled: false, config })
  expect(patch.status).toBe(200)
  expect(await patch.json()).toMatchObject({ name: 'Renamed', enabled: false, hasSecret: true })

  const probe = await submit('POST', `${path}/test`, { config: { url: 'https://DAV.example.com:443/remote/' } })
  expect(await probe.json()).toMatchObject({ ok: true })
  expect(requests[0]?.url).toBe('https://dav.example.com/remote/')
  expect(requests.map((request) => request.headers.get('Authorization')))
    .toEqual(requests.map(() => `Basic ${btoa('backup-user:stored-webdav-password')}`))
})

it.each([
  { url: 'https://other.example.com/remote/' },
  { url: 'https://dav.example.com/other-directory/' },
  { username: 'another-storage-account' },
  { prefix: 'another-subdirectory' },
])('requires fresh WebDAV credentials before changing %j', async (config) => {
  const target = await createTarget(webdav)
  const path = `/targets/${target.id}`
  await expectError(await submit('POST', `${path}/test`, { config, currentPassword }), 400)
  await expectError(await submit('PATCH', path, { config, currentPassword }), 400)
  expect(requests).toHaveLength(0)
  const listed = await app.request('/targets', {}, env)
  expect(await listed.json()).toEqual({ targets: [target] })
})

it('requires the Inkstone password even with fresh WebDAV credentials, then stores the new pairing', async () => {
  const target = await createTarget(webdav)
  const path = `/targets/${target.id}`
  const change = {
    config: { url: 'https://second.example.com/backups', username: 'new-storage-user' },
    secret: { password: 'fresh-webdav-password' },
  }
  await expectError(await submit('POST', `${path}/test`, change), 403)
  await expectError(await submit('PATCH', path, { ...change, currentPassword: 'incorrect-password' }), 401, 'wrong_password')
  expect(requests).toHaveLength(0)

  const tested = await submit('POST', `${path}/test`, { ...change, currentPassword })
  expect(await tested.json()).toMatchObject({ ok: true })
  expect(requests[0]?.url).toBe('https://second.example.com/backups/')
  const saved = await submit('PATCH', path, { ...change, currentPassword })
  expect(saved.status).toBe(200)
  expect(await saved.json()).toMatchObject({ config: change.config, hasSecret: true })
  const retested = await submit('POST', `${path}/test`, {})
  expect(await retested.json()).toMatchObject({ ok: true })
  expect(requests.map((request) => request.headers.get('Authorization')))
    .toEqual(requests.map(() => `Basic ${btoa('new-storage-user:fresh-webdav-password')}`))
})

it('uses the existing S3 key for an equivalent endpoint and same-account secret rotation', async () => {
  const target = await createTarget(s3)
  const path = `/targets/${target.id}`
  const changed = await submit('PATCH', path, { secret: { secretAccessKey: 'rotated-s3-secret' } })
  expect(changed.status).toBe(200)
  const tested = await submit('POST', `${path}/test`, {
    config: { endpoint: 'https://S3.US-EAST-1.AMAZONAWS.COM:443/', region: ' auto ' },
    secret: { accessKeyId: s3.secret.accessKeyId },
  })
  expect(await tested.json()).toMatchObject({ ok: true })
  expect(requests[0]?.url).toMatch(/^https:\/\/s3\.us-east-1\.amazonaws\.com\/backup-bucket\/notes\//)
  await expectS3Signature(s3.secret.accessKeyId, 'rotated-s3-secret')
})

it('preserves virtual-hosted addressing when editing a legacy S3 configuration without pathStyle', async () => {
  const target = await createTarget(s3)
  await env.DB.prepare(`UPDATE backup_targets SET config = json_remove(config, '$.pathStyle') WHERE id = ?1`)
    .bind(target.id)
    .run()
  const path = `/targets/${target.id}`
  const patched = await submit('PATCH', path, { name: 'Renamed S3 backup' })
  expect(patched.status).toBe(200)
  expect(await patched.json()).toMatchObject({ config: { pathStyle: false }, hasSecret: true })

  const tested = await submit('POST', `${path}/test`, {})
  expect(await tested.json()).toMatchObject({ ok: true })
  expect(requests[0]?.url).toMatch(/^https:\/\/backup-bucket\.s3\.us-east-1\.amazonaws\.com\/notes\//)
  await expectS3Signature(s3.secret.accessKeyId, s3.secret.secretAccessKey)
})

it.each([
  { config: { endpoint: 'https://storage.example.com/' } },
  { config: { region: 'eu-west-1' } },
  { config: { bucket: 'another-bucket' } },
  { config: { pathStyle: false } },
  { config: { prefix: 'another-prefix' } },
  { secret: { accessKeyId: 'FRESHACCESSKEY' } },
])('requires the full S3 credential pair before changing %j', async (change) => {
  const target = await createTarget(s3)
  const path = `/targets/${target.id}`
  await expectError(await submit('POST', `${path}/test`, { ...change, currentPassword }), 400)
  await expectError(await submit('PATCH', path, { ...change, currentPassword }), 400)
  expect(requests).toHaveLength(0)
})

it('requires confirmation for a new S3 access key and signs with the new key after confirmation', async () => {
  const target = await createTarget(s3)
  const path = `/targets/${target.id}`
  const secret = { accessKeyId: 'FRESHACCESSKEY', secretAccessKey: 'fresh-s3-secret' }
  await expectError(await submit('PATCH', path, { secret }), 403)
  await expectError(await submit('POST', `${path}/test`, { secret }), 403)
  expect(requests).toHaveLength(0)
  const confirmed = await submit('PATCH', path, { secret, currentPassword })
  expect(confirmed.status).toBe(200)
  const tested = await submit('POST', `${path}/test`, {})
  expect(await tested.json()).toMatchObject({ ok: true })
  await expectS3Signature(secret.accessKeyId, secret.secretAccessKey)
})

it('keeps all WebDAV requests on the configured origin for a base path with repeated slashes', async () => {
  const target = await createTarget({ ...webdav, config: { ...webdav.config, url: 'https://dav.example.com//remote/' } })
  const tested = await submit('POST', `/targets/${target.id}/test`, {})
  expect(await tested.json()).toMatchObject({ ok: true })
  expect(requests.map((request) => new URL(request.url).origin)).toEqual(requests.map(() => 'https://dav.example.com'))
  expect(requests.find((request) => request.method === 'PUT')?.url).toContain('//remote/notes/')
})
