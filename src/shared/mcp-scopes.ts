import type { McpPreferences } from './types'

export const MCP_SCOPES = {
  read: 'notes:read',
  write: 'notes:write',
  trash: 'notes:trash',
  share: 'notes:share',
  deleteAttachment: 'attachments:delete',
} as const

export type McpScope = typeof MCP_SCOPES[keyof typeof MCP_SCOPES]
export const MCP_SUPPORTED_SCOPES = Object.values(MCP_SCOPES)

export function isMcpScope(value: unknown): value is McpScope {
  return MCP_SUPPORTED_SCOPES.some((scope) => scope === value)
}

export function mcpScopeEnabled(scope: McpScope, preferences: McpPreferences): boolean {
  if (scope === MCP_SCOPES.read) return true
  return scope === MCP_SCOPES.trash ? preferences.trashEnabled : preferences.writeEnabled
}
