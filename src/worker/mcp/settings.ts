import { MCP_SCOPES, MCP_SUPPORTED_SCOPES, mcpScopeEnabled, type McpPreferencePatch } from '@shared/mcp-scopes'
import type { McpPreferences } from '@shared/types'
import { getMeta, setMeta } from '../db/metadata'

const MCP_ENABLED_KEY = 'mcp-enabled-v1'

interface McpPreferencesRow {
  write_enabled: number
  trash_enabled: number
  share_enabled: number | null
  attachment_delete_enabled: number | null
  updated_at: number
}

const PREFERENCE_COLUMNS = 'write_enabled, trash_enabled, share_enabled, attachment_delete_enabled, updated_at'

export async function isMcpEnabled(db: D1Database): Promise<boolean> {
  const stored = await getMeta(db, MCP_ENABLED_KEY)
  return stored !== '0'
}

export async function setMcpEnabled(db: D1Database, enabled: boolean): Promise<void> {
  await setMeta(db, MCP_ENABLED_KEY, enabled ? '1' : '0')
}

export async function getMcpPreferences(db: D1Database, userId: string): Promise<McpPreferences> {
  const row = await db.prepare(
    `SELECT ${PREFERENCE_COLUMNS}
       FROM mcp_preferences WHERE user_id = ?1`,
  )
    .bind(userId)
    .first<McpPreferencesRow>()
  return row ? toPreferences(row) : defaultMcpPreferences()
}

export async function updateMcpPreferences(
  db: D1Database,
  userId: string,
  patch: McpPreferencePatch,
): Promise<McpPreferences> {
  if (Object.keys(patch).length === 0) return getMcpPreferences(db, userId)
  const defaults = defaultMcpPreferences()
  const row = await db.prepare(
    `INSERT INTO mcp_preferences (user_id, ${PREFERENCE_COLUMNS})
     VALUES (?1, COALESCE(?2, ?7), COALESCE(?3, ?8), COALESCE(?4, ?9), COALESCE(?5, ?10), ?6)
     ON CONFLICT(user_id) DO UPDATE SET
       write_enabled = COALESCE(?2, write_enabled),
       trash_enabled = COALESCE(?3, trash_enabled),
       share_enabled = COALESCE(?4, share_enabled, write_enabled),
       attachment_delete_enabled = COALESCE(?5, attachment_delete_enabled, write_enabled),
       updated_at = MAX(updated_at + 1, excluded.updated_at)
     RETURNING ${PREFERENCE_COLUMNS}`,
  ).bind(
    userId,
    patch.writeEnabled === undefined ? null : Number(patch.writeEnabled),
    patch.trashEnabled === undefined ? null : Number(patch.trashEnabled),
    patch.shareEnabled === undefined ? null : Number(patch.shareEnabled),
    patch.attachmentDeleteEnabled === undefined ? null : Number(patch.attachmentDeleteEnabled),
    Date.now(),
    Number(defaults.writeEnabled), Number(defaults.trashEnabled),
    Number(defaults.shareEnabled), Number(defaults.attachmentDeleteEnabled),
  ).first<McpPreferencesRow>()
  return toPreferences(row!)
}

export function grantedMcpScopes(
  requested: readonly string[],
  preferences: McpPreferences,
): string[] {
  return MCP_SUPPORTED_SCOPES.filter((scope) =>
    scope === MCP_SCOPES.read || (requested.includes(scope) && mcpScopeEnabled(scope, preferences)),
  )
}

function defaultMcpPreferences(): McpPreferences {
  return {
    writeEnabled: true,
    trashEnabled: false,
    shareEnabled: true,
    attachmentDeleteEnabled: true,
    updatedAt: 0,
  }
}

function toPreferences(row: McpPreferencesRow): McpPreferences {
  return {
    writeEnabled: row.write_enabled === 1,
    trashEnabled: row.trash_enabled === 1,
    shareEnabled: (row.share_enabled ?? row.write_enabled) === 1,
    attachmentDeleteEnabled: (row.attachment_delete_enabled ?? row.write_enabled) === 1,
    updatedAt: row.updated_at,
  }
}
