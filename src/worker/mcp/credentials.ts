import { MCP_CREDENTIAL_VERSION_PREFIX } from '../lib/password-change'
import { MCP_OAUTH_VERSION_PREFIX, mcpGrantRevocationKey } from './grants'

export function getMcpCredentialIdentity(db: D1Database, userId: string, sessionId?: string, grantId?: string) {
  return db.prepare(
    `SELECT u.role, m.value AS credential_version, v.value AS oauth_version
       FROM users u LEFT JOIN app_meta m ON m.key = ?1 || u.id
       LEFT JOIN app_meta v ON v.key = ?5 || u.id
      WHERE u.id = ?2 AND (?3 IS NULL OR EXISTS (
        SELECT 1 FROM sessions WHERE id = ?3 AND user_id = u.id AND expires_at > ?4
      )) AND NOT EXISTS (SELECT 1 FROM app_meta WHERE key = ?6)`,
  ).bind(
    MCP_CREDENTIAL_VERSION_PREFIX, userId, sessionId ?? null, Date.now(),
    MCP_OAUTH_VERSION_PREFIX, grantId ? mcpGrantRevocationKey(userId, grantId) : null,
  ).first<{ role: 'owner' | 'member'; credential_version: string | null; oauth_version: string | null }>()
}
