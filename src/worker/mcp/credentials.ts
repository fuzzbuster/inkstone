import { MCP_CREDENTIAL_VERSION_PREFIX } from '../lib/password-change'

export function getMcpCredentialIdentity(db: D1Database, userId: string, sessionId?: string) {
  return db.prepare(
    `SELECT u.role, m.value AS credential_version
       FROM users u LEFT JOIN app_meta m ON m.key = ?1 || u.id
      WHERE u.id = ?2 AND (?3 IS NULL OR EXISTS (
        SELECT 1 FROM sessions WHERE id = ?3 AND user_id = u.id AND expires_at > ?4
      ))`,
  ).bind(MCP_CREDENTIAL_VERSION_PREFIX, userId, sessionId ?? null, Date.now())
    .first<{ role: 'owner' | 'member'; credential_version: string | null }>()
}
