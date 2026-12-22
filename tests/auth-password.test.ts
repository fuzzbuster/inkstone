import { Hono } from 'hono'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { CredentialVault } from '../src/worker/durable/credential-vault'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { hashPassword, PASSWORD_DERIVATION_PATH } from '../src/worker/lib/password'
import { MCP_CREDENTIAL_VERSION_PREFIX } from '../src/worker/lib/password-change'
import { completePasswordLogin, createSession, hashToken } from '../src/worker/lib/session-store'
import { hashOpaqueToken, totpCodeForStep } from '../src/worker/lib/totp'
import { getMcpCredentialIdentity } from '../src/worker/mcp/credentials'
import { loadSession } from '../src/worker/middleware/auth'
import { authRoutes } from '../src/worker/routes/auth'
import { totpRoutes } from '../src/worker/routes/totp'

const runtime = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: 'export default { fetch() { return new Response() } }',
  d1Databases: ['DB'],
}))
const app = new Hono<AppBindings>()
app.use('*', loadSession)
app.route('/api/auth/totp', totpRoutes)
app.route('/api/auth', authRoutes)
app.onError((error, c) => errorResponse(c, error))

const userId = '1'.repeat(26)
const otherId = '2'.repeat(26)
const oldPassword = 'old fixture password'
const newPassword = 'new fixture password'
const derivationVault = new CredentialVault({} as DurableObjectState)
const vault = {
  idFromName: () => 'fixture',
  get: () => ({
    async fetch(url: string, init: { body: string }) {
      if (new URL(url).pathname === PASSWORD_DERIVATION_PATH) {
        return derivationVault.fetch(new Request(url, init))
      }
      const body = JSON.parse(init.body)
      return url.endsWith('/encrypt')
        ? Response.json({ ciphertext: JSON.stringify(body.value) })
        : Response.json({ value: JSON.parse(body.ciphertext) })
    },
  }),
} as unknown as Env['CREDENTIAL_VAULT']

let env: Env
let db: D1Database
let oldHash: string
let sessionToken: string

beforeAll(async () => {
  env = { ...await runtime.getBindings<Env>(), CREDENTIAL_VAULT: vault }
  db = env.DB
  await initializeDatabase(env)
  oldHash = await hashPassword(oldPassword)
})

beforeEach(async () => {
  await db.batch([
    ...['totp_login_challenges', 'totp_recovery_codes', 'totp_credentials', 'sessions', 'login_attempts', 'mcp_api_keys', 'users']
      .map((table) => db.prepare(`DELETE FROM ${table}`)),
    db.prepare('DELETE FROM app_meta WHERE key = ?1').bind(`${MCP_CREDENTIAL_VERSION_PREFIX}${userId}`),
    db.prepare(`INSERT INTO users (id, username, password_hash, login, created_at, last_seen_at)
      VALUES (?1, 'fixture', ?2, 'fixture', ?3, ?3), (?4, 'other', ?2, 'other', ?3, ?3)`)
      .bind(userId, oldHash, Date.now(), otherId),
    db.prepare(`INSERT INTO mcp_api_keys (id, user_id, name, key_hash, created_at)
      VALUES ('first', ?1, 'First', 'hash-first', 1), ('second', ?2, 'Second', 'hash-second', 1)`)
      .bind(userId, otherId),
  ])
  sessionToken = await createSession(db, userId)
})

afterAll(() => runtime.dispose())

function post(path: string, body: unknown, token?: string, bindings = env, headers: HeadersInit = {}) {
  const requestHeaders = new Headers(headers)
  requestHeaders.set('Content-Type', 'application/json')
  if (token) requestHeaders.set('Cookie', `__Host-inkstone_session=${token}`)
  return app.request(`https://inkstone.test/api/auth${path}`, {
    method: 'POST', headers: requestHeaders, body: JSON.stringify(body),
  }, bindings)
}

function login(token?: string, bindings = env) {
  return post('/login', { username: 'fixture', password: oldPassword }, token, bindings)
}

function changePassword() {
  return post('/password', { currentPassword: oldPassword, newPassword }, sessionToken)
}

async function startTotp() {
  const response = await post('/totp/setup', { currentPassword: oldPassword }, sessionToken)
  expect(response.status).toBe(200)
  return await response.json() as { setupToken: string; secret: string }
}

async function confirmTotp(setup: Awaited<ReturnType<typeof startTotp>>) {
  const code = await totpCodeForStep(setup.secret, Math.floor(Date.now() / 30_000))
  const response = await post('/totp/setup/confirm', { setupToken: setup.setupToken, code }, sessionToken)
  expect(response.status).toBe(200)
  return response.json() as Promise<{ recoveryCodes: string[] }>
}

async function assertChallenge(response: Response): Promise<string> {
  expect(response.status).toBe(200)
  expect(response.headers.get('Set-Cookie')).toBeNull()
  const body = await response.json()
  expect(body).toMatchObject({ twoFactorRequired: true, challengeToken: expect.any(String) })
  return (body as { challengeToken: string }).challengeToken
}

function responseSessionToken(response: Response): string | undefined {
  return response.headers.get('Set-Cookie')?.match(/^__Host-inkstone_session=([a-f0-9]{64});/)?.[1]
}

async function sessionIds(): Promise<string[]> {
  const { results } = await db.prepare('SELECT id FROM sessions WHERE user_id = ?1').bind(userId).all<{ id: string }>()
  return results.map(({ id }) => id)
}

it.each(['fixture', 'unknown'])('returns a server error if password derivation fails for %s', async (username) => {
  const unavailable = {
    idFromName: () => 'unavailable',
    get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
  } as unknown as DurableObjectNamespace
  const response = await post('/login', { username, password: oldPassword }, undefined, {
    ...env, CREDENTIAL_VAULT: unavailable,
  })
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ error: { code: 'internal' } })
  expect(response.headers.get('Set-Cookie')).toBeNull()
  const { results } = await db.prepare("SELECT key FROM login_attempts WHERE key NOT LIKE 'login-work%'").all()
  expect(results).toEqual([])
  expect((await login()).status).toBe(200)
})

it('revokes outstanding two-factor login challenges when the password changes', async () => {
  const { recoveryCodes } = await confirmTotp(await startTotp())
  const challengeToken = await assertChallenge(await login())
  const changed = await changePassword()
  expect(changed.status).toBe(200)
  expect(responseSessionToken(changed)).toBeDefined()
  expect(await db.prepare('SELECT COUNT(*) AS n FROM totp_login_challenges').first<number>('n')).toBe(0)
  const response = await post('/totp/login', { challengeToken, code: recoveryCodes[0] })
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: { code: 'two_factor_challenge_expired' } })
  const fresh = await post('/login', { username: 'fixture', password: newPassword })
  await assertChallenge(fresh)
})

it('rejects a password-only session or two-factor challenge with a stale verified password', async () => {
  expect((await changePassword()).status).toBe(200)
  await expect(completePasswordLogin(db, userId, oldHash, new Set())).rejects.toMatchObject({ code: 'unauthenticated' })
  expect(await sessionIds()).toHaveLength(1)

  await db.prepare(`INSERT INTO totp_credentials (user_id, secret_ciphertext, enabled_at, created_at, updated_at)
    VALUES (?1, 'fixture', 1, 1, 1)`).bind(userId).run()
  await expect(completePasswordLogin(db, userId, oldHash, new Set())).rejects.toMatchObject({ code: 'unauthenticated' })
  expect(await db.prepare('SELECT COUNT(*) AS n FROM totp_login_challenges').first<number>('n')).toBe(0)

  await expect(createSession(db, userId, oldHash)).rejects.toMatchObject({ code: 'unauthenticated' })
  expect(await sessionIds()).toHaveLength(1)
})

it('revokes MCP credentials for only the account whose password changes', async () => {
  const sessionId = await hashToken(sessionToken)
  await expect(getMcpCredentialIdentity(db, userId, sessionId)).resolves.toMatchObject({ credential_version: null })
  expect((await changePassword()).status).toBe(200)
  const { results } = await db.prepare('SELECT id, revoked_at FROM mcp_api_keys ORDER BY id').all()
  expect(results).toEqual([
    { id: 'first', revoked_at: expect.any(Number) },
    { id: 'second', revoked_at: null },
  ])
  await expect(getMcpCredentialIdentity(db, userId, sessionId)).resolves.toBeNull()
  await expect(getMcpCredentialIdentity(db, userId)).resolves.toMatchObject({
    credential_version: expect.stringMatching(/^[0-9a-f]{32}$/),
  })
  await expect(getMcpCredentialIdentity(db, otherId)).resolves.toMatchObject({ credential_version: null })
})

it('rotates the presented session on password login without an enabled factor', async () => {
  await startTotp()
  const response = await login(sessionToken)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ user: { id: userId } })
  const token = responseSessionToken(response)
  expect(token).toBeDefined()
  expect(await sessionIds()).toEqual([await hashToken(token!)])
  expect(token).not.toBe(sessionToken)
})

it('requires TOTP when activation commits before the password login write', async () => {
  const setup = await startTotp()
  const loginWrites = new WeakSet<D1PreparedStatement>()
  const loginDb = {
    prepare(sql: string) {
      const statement = db.prepare(sql)
      return /^\s*INSERT INTO sessions\b/.test(sql) ? {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values)
          loginWrites.add(bound)
          return bound
        },
      } : statement
    },
    async batch(statements: D1PreparedStatement[]) {
      if (statements.some((statement) => loginWrites.has(statement))) await confirmTotp(setup)
      return db.batch(statements)
    },
  } as D1Database

  const challengeToken = await assertChallenge(await login(sessionToken, { ...env, DB: loginDb }))
  expect(await sessionIds()).toEqual([await hashToken(sessionToken)])

  const rejected = await post('/totp/login', { challengeToken, code: 'invalid' })
  expect(rejected.status).toBe(401)
  expect(await rejected.json()).toMatchObject({ error: { code: 'invalid_two_factor_code' } })
  const challengeWorkKey = `totp-login-work:${await hashOpaqueToken(challengeToken)}`
  expect(await db.prepare('SELECT fails FROM login_attempts WHERE key = ?1')
    .bind(challengeWorkKey).first<number>('fails')).toBe(1)

  const code = await totpCodeForStep(setup.secret, Math.floor(Date.now() / 30_000))
  const response = await post('/totp/login', { challengeToken, code })
  expect(response.status).toBe(200)
  expect(responseSessionToken(response)).toBeDefined()
  expect(await response.json()).toMatchObject({ user: { id: userId }, recoveryCodeUsed: false })
  expect(await sessionIds()).toHaveLength(2)
})

it('revokes a password-only session when the TOTP activation commits after login', async () => {
  const setup = await startTotp()
  const response = await login()
  expect(response.status).toBe(200)
  expect(responseSessionToken(response)).toBeDefined()
  expect(await sessionIds()).toHaveLength(2)
  await confirmTotp(setup)
  expect(await sessionIds()).toEqual([await hashToken(sessionToken)])
})

it('charges only the source budget for absent, expired, or claimed challenges', async () => {
  await confirmTotp(await startTotp())
  const now = Date.now()
  const expired = 'e'.repeat(43)
  const claimed = 'c'.repeat(43)
  await db.prepare(`INSERT INTO totp_login_challenges (id, user_id, expires_at, claimed_by, created_at)
    VALUES (?1, ?2, ?3, NULL, ?3), (?4, ?2, ?5, 'claimed', ?3)`)
    .bind(await hashOpaqueToken(expired), userId, now - 1, await hashOpaqueToken(claimed), now + 60_000).run()
  for (const challengeToken of ['x'.repeat(43), expired, claimed]) {
    const response = await post('/totp/login', { challengeToken, code: '123456' })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'two_factor_challenge_expired' } })
  }
  const { results } = await db.prepare('SELECT key, fails FROM login_attempts').all()
  expect(results).toEqual([{ key: 'totp-login-work-ip:local', fails: 3 }])
})

it('rejects verification after the stable local source exhausts its work budget', async () => {
  const { recoveryCodes } = await confirmTotp(await startTotp())
  const challengeToken = await assertChallenge(await login())
  const accepted = await post('/totp/login', { challengeToken, code: recoveryCodes[0] })
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toMatchObject({ user: { id: userId }, recoveryCodeUsed: true, recoveryCodesRemaining: 9 })

  for (let i = 0; i < 29; i++) {
    const invalid = i.toString(36).padStart(43, 'x')
    const response = await post('/totp/login', { challengeToken: invalid }, undefined, env, {
      'CF-Connecting-IP': `192.0.2.${i + 1}`,
    })
    expect(response.status).toBe(401)
  }
  const nextChallenge = await assertChallenge(await login())
  const throttled = await post('/totp/login', { challengeToken: nextChallenge, code: recoveryCodes[1] })
  expect(throttled.status).toBe(429)
  expect(await throttled.json()).toMatchObject({ error: { code: 'too_many_attempts', details: { retryAfter: expect.any(Number) } } })
  const { results } = await db.prepare('SELECT key FROM login_attempts').all()
  expect(results).toEqual([{ key: 'totp-login-work-ip:local' }])
})
