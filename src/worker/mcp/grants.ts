import { setMeta } from '../db/metadata'

export const MCP_OAUTH_VERSION_PREFIX = 'mcp-oauth-version:'
export const MCP_OAUTH_GRANT_ID = /^[A-Za-z0-9_-]{16}$/
export const MCP_OAUTH_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60

const GRANT_REVOCATION_PREFIX = 'mcp-oauth-revoked:'
const GRANT_REVOCATION_RETENTION_MS = (MCP_OAUTH_REFRESH_TTL_SECONDS + 24 * 60 * 60) * 1000

export function mcpGrantRevocationKey(userId: string, grantId: string): string {
  return `${GRANT_REVOCATION_PREFIX}${userId}:${grantId}`
}

export async function markMcpGrantRevoked(db: D1Database, userId: string, grantId: string): Promise<void> {
  const now = Date.now()
  await db.batch([
    db.prepare(`DELETE FROM app_meta WHERE key GLOB ?1 AND CAST(value AS INTEGER) < ?2`)
      .bind(mcpGrantRevocationKey(userId, '*'), now - GRANT_REVOCATION_RETENTION_MS),
    db.prepare(`INSERT OR IGNORE INTO app_meta (key, value) VALUES (?1, ?2)`)
      .bind(mcpGrantRevocationKey(userId, grantId), String(now)),
  ])
}

export async function listRevokedMcpGrantIds(db: D1Database, userId: string): Promise<Set<string>> {
  const prefix = mcpGrantRevocationKey(userId, '')
  const { results } = await db.prepare(`SELECT substr(key, ?1) AS id FROM app_meta WHERE key GLOB ?2`)
    .bind(prefix.length + 1, `${prefix}*`).all<{ id: string }>()
  return new Set(results.map(({ id }) => id))
}

export function rotateMcpOAuthVersion(db: D1Database, userId: string): Promise<void> {
  return setMeta(db, MCP_OAUTH_VERSION_PREFIX + userId, crypto.randomUUID())
}
