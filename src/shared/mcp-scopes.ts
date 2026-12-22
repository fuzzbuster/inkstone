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

export const MCP_SCOPE_PREFERENCES = {
  [MCP_SCOPES.write]: 'writeEnabled',
  [MCP_SCOPES.trash]: 'trashEnabled',
  [MCP_SCOPES.share]: 'shareEnabled',
  [MCP_SCOPES.deleteAttachment]: 'attachmentDeleteEnabled',
} as const satisfies Record<Exclude<McpScope, typeof MCP_SCOPES.read>, keyof McpPreferences>

export type McpPreferencePatch = Partial<Omit<McpPreferences, 'updatedAt'>>

export function isMcpScope(value: unknown): value is McpScope {
  return MCP_SUPPORTED_SCOPES.some((scope) => scope === value)
}

export function mcpScopeEnabled(scope: McpScope, preferences: McpPreferences): boolean {
  return scope === MCP_SCOPES.read || preferences[MCP_SCOPE_PREFERENCES[scope]]
}
