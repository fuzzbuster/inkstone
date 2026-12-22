import { fileURLToPath } from 'node:url'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { build } from 'vite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createSession } from '../src/worker/lib/session-store'

const resolve = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const origin = 'https://127.0.0.1'
const redirectUri = 'http://127.0.0.1:12345/callback'
const ownerId = '1'.repeat(26)
let runtime: Miniflare
let headers: Record<string, string>

beforeAll(async () => {
  const bundle = await build({
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { '@shared': resolve('../src/shared') } },
    ssr: { noExternal: true, resolve: { conditions: ['workerd', 'worker', 'module', 'browser', 'production'] } },
    build: {
      ssr: resolve('./fixtures/mcp-oauth-revocation-worker.ts'),
      write: false,
      rolldownOptions: {
        platform: 'neutral',
        external: [/^cloudflare:/, /^node:/],
        output: { codeSplitting: false },
      },
    },
  })
  if (Array.isArray(bundle) || !('output' in bundle) || bundle.output[0]?.type !== 'chunk') {
    throw new Error('Expected one bundled OAuth fixture Worker')
  }
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.output[0].code,
    compatibilityDate: '2026-05-01',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    d1Databases: ['DB'],
    kvNamespaces: ['OAUTH_KV'],
  }))
  const db = await runtime.getD1Database('DB')
  await db.batch([
    db.prepare(`CREATE TABLE mcp_preferences (
      user_id TEXT PRIMARY KEY, write_enabled INTEGER NOT NULL,
      trash_enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`),
    db.prepare('INSERT INTO mcp_preferences VALUES (?1, 0, 0, 1)').bind(ownerId),
  ])
  await expect(request('/api/health')).resolves.toHaveProperty('status', 200)
  await db.prepare(`INSERT INTO users (id, username, password_hash, login, role, created_at, last_seen_at)
    VALUES (?1, 'owner', 'unused', 'owner', 'owner', ?2, ?2)`).bind(ownerId, Date.now()).run()
  headers = { Cookie: `__Host-inkstone_session=${await createSession(db, ownerId)}`, 'X-Inkstone-Client': '1' }
}, 30_000)

afterAll(async () => runtime?.dispose())

it('keeps sharing and attachment deletion disabled for a legacy account after enabling editing', async () => {
  const update = await request('/api/mcp', {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writeEnabled: true }),
  })
  const result = await json<{ preferences: unknown }>(update)
  expect(result.preferences).toMatchObject({
    writeEnabled: true,
    trashEnabled: false,
    shareEnabled: false,
    attachmentDeleteEnabled: false,
  })
})

function request(path: string, init?: RequestInit) {
  return runtime.dispatchFetch(origin + path, init)
}

async function json<T>(response: Awaited<ReturnType<typeof request>>, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

function token(fields: Record<string, string>) {
  return request('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })
}

async function authorize(name: string) {
  const { client_id: clientId } = await json<{ client_id: string }>(await request('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  }), 201)
  const verifier = crypto.randomUUID() + crypto.randomUUID()
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url')
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: 'notes:read', code_challenge: challenge, code_challenge_method: 'S256' })
  const path = `/authorize?${query}`
  const consent = await request(path, { headers })
  expect(consent.status).toBe(200)
  const csrf = (await consent.text()).match(/name="csrf" value="([^"]+)"/)?.[1]
  expect(csrf).toBeTruthy()
  const cookie = consent.headers.getSetCookie().find((value) => value.startsWith('inkstone_mcp_csrf='))?.split(';')[0]
  expect(cookie).toBeTruthy()
  const approved = await request(path, {
    method: 'POST',
    headers: { ...headers, Cookie: `${headers.Cookie}; ${cookie}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: csrf!, scope: 'notes:read', decision: 'approve' }).toString(),
    redirect: 'manual',
  })
  expect(approved.status, await approved.text()).toBe(302)
  const code = new URL(approved.headers.get('Location')!).searchParams.get('code')!
  const access = await json<{ access_token: string; refresh_token: string }>(await token({
    client_id: clientId, grant_type: 'authorization_code', redirect_uri: redirectUri,
    code, code_verifier: verifier,
  }))
  return { clientId, ...access }
}

function initialize(accessToken: string) {
  return request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' },
    } }),
  })
}

async function grantIds(): Promise<string[]> {
  const { grants } = await json<{ grants: { id: string }[] }>(await request('/api/mcp', { headers }))
  return grants.map(({ id }) => id)
}

it('deletes provider records when KV reflects revocation immediately', async () => {
  const granted = await authorize('consistent KV')
  const [userId, grantId] = granted.access_token.split(':')
  await expect(initialize(granted.access_token)).resolves.toHaveProperty('status', 200)
  await json(await request(`/api/mcp/grants/${grantId}`, { method: 'DELETE', headers }))
  const kv = await runtime.getKVNamespace('OAUTH_KV')
  await expect(kv.get(`grant:${userId}:${grantId}`)).resolves.toBeNull()
  await expect(kv.list({ prefix: `token:${userId}:${grantId}:` })).resolves.toHaveProperty('keys', [])
  await expect(initialize(granted.access_token)).resolves.toHaveProperty('status', 401)
})

it('revokes access and refresh immediately despite stale KV and preserves other credentials', async () => {
  const original = await authorize('original')
  const other = await authorize('other')
  const { token: apiKey } = await json<{ token: string }>(await request('/api/mcp/keys', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'static key', scopes: ['notes:read'] }),
  }), 201)
  const refresh = (clientId: string, refreshToken: string) => token({
    client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken,
  })
  const refreshed = await json<{ access_token: string; refresh_token: string }>(
    await refresh(original.clientId, original.refresh_token),
  )
  const [, originalId] = original.access_token.split(':')
  const [, otherId] = other.access_token.split(':')
  const initialized = await initialize(refreshed.access_token)
  expect(initialized.status, await initialized.text()).toBe(200)
  expect(await grantIds()).toEqual(expect.arrayContaining([originalId, otherId]))

  await json(await request(`/api/mcp/grants/${originalId}`, {
    method: 'DELETE', headers: { ...headers, 'X-Test-Stale-KV': 'delete' },
  }))
  const denied = await initialize(refreshed.access_token)
  await expect(json(denied, 401)).resolves.toEqual({ error: 'invalid_token' })
  expect(denied.headers.get('WWW-Authenticate')).toContain('invalid_token')
  await expect(initialize(original.access_token)).resolves.toHaveProperty('status', 401)
  await expect(json(await refresh(original.clientId, refreshed.refresh_token), 400))
    .resolves.toMatchObject({ error: 'invalid_grant' })
  await expect(initialize(other.access_token)).resolves.toHaveProperty('status', 200)
  expect(await grantIds()).toEqual([otherId])

  await json(await request('/api/mcp/grants/revoke-all', {
    method: 'POST', headers: { ...headers, 'X-Test-Stale-KV': 'list' },
  }))
  await expect(initialize(other.access_token)).resolves.toHaveProperty('status', 401)
  await expect(json(await refresh(other.clientId, other.refresh_token), 400))
    .resolves.toMatchObject({ error: 'invalid_grant' })
  expect(await grantIds()).toEqual([])
  await expect(initialize(apiKey)).resolves.toHaveProperty('status', 200)

  const fresh = await authorize('new authorization')
  await expect(initialize(fresh.access_token)).resolves.toHaveProperty('status', 200)
  const freshRefresh = await json<{ access_token: string }>(await refresh(fresh.clientId, fresh.refresh_token))
  await expect(initialize(freshRefresh.access_token)).resolves.toHaveProperty('status', 200)
}, 30_000)
