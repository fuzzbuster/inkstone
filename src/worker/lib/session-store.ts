import { SESSION_TTL_MS } from '@shared/constants'
import type { TotpLoginChallenge } from '@shared/types'
import { utf8 } from './encoding'
import { ApiError } from './errors'
import { generateOpaqueToken, hashOpaqueToken, TOTP_LOGIN_TTL_MS } from './totp'


export function newSessionToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8(token) as BufferSource)
  let out = ''
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, '0')
  return out
}

export function isSessionToken(token: string): boolean {
  return /^[a-f0-9]{64}$/.test(token)
}

export async function createSession(db: D1Database, userId: string, passwordHash: string | null = null): Promise<string> {
  const token = newSessionToken()
  const now = Date.now()
  const result = await db
    .prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at)
      SELECT ?1, ?2, ?3, ?4 FROM users WHERE id = ?2 AND (?5 IS NULL OR password_hash = ?5)`)
    .bind(await hashToken(token), userId, now + SESSION_TTL_MS, now, passwordHash)
    .run()
  if (!result.meta.changes) throw ApiError.unauthenticated('Account credentials changed. Sign in again')
  return token
}

export async function completePasswordLogin(
  db: D1Database,
  userId: string,
  passwordHash: string,
  presentedTokens: ReadonlySet<string>,
): Promise<{ sessionToken: string } | TotpLoginChallenge> {
  const now = Date.now()
  const sessionToken = newSessionToken()
  const challengeToken = generateOpaqueToken()
  const expiresAt = now + TOTP_LOGIN_TTL_MS
  const [sessionId, challengeId, presentedIds] = await Promise.all([
    hashToken(sessionToken),
    hashOpaqueToken(challengeToken),
    Promise.all([...presentedTokens].filter(isSessionToken).map(hashToken)),
  ])
  const statements = [
    db.prepare(
      `INSERT INTO sessions (id, user_id, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4 FROM users
        WHERE id = ?2 AND password_hash = ?5
          AND NOT EXISTS (
            SELECT 1 FROM totp_credentials WHERE user_id = ?2 AND enabled_at IS NOT NULL
          )`,
    ).bind(sessionId, userId, now + SESSION_TTL_MS, now, passwordHash),
    db.prepare(
      `INSERT INTO totp_login_challenges (id, user_id, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4 FROM users
        WHERE id = ?2 AND password_hash = ?5
          AND EXISTS (
            SELECT 1 FROM totp_credentials WHERE user_id = ?2 AND enabled_at IS NOT NULL
          )`,
    ).bind(challengeId, userId, expiresAt, now, passwordHash),
  ]
  if (presentedIds.length) {
    statements.push(db.prepare(
      `DELETE FROM sessions
        WHERE id IN (SELECT value FROM json_each(?2))
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ?1)`,
    ).bind(sessionId, JSON.stringify(presentedIds)))
  }
  const [session, challenge] = await db.batch(statements)
  if (session.meta.changes) return { sessionToken }
  if (challenge.meta.changes) return { twoFactorRequired: true, challengeToken, expiresAt }
  throw ApiError.unauthenticated('Account credentials changed. Sign in again')
}

export async function renewSession(db: D1Database, sessionId: string): Promise<void> {
  await db
    .prepare(`UPDATE sessions SET expires_at = ?1 WHERE id = ?2`)
    .bind(Date.now() + SESSION_TTL_MS, sessionId)
    .run()
}

export async function destroySession(db: D1Database, token: string): Promise<void> {
  if (!isSessionToken(token)) return
  await db.prepare(`DELETE FROM sessions WHERE id = ?1`).bind(await hashToken(token)).run()
}
