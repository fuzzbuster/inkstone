import { Hono } from 'hono'
import { isMcpScope, MCP_SUPPORTED_SCOPES } from '@shared/mcp-scopes'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { requireAuth } from '../middleware/auth'
import {
  clearAiIndex,
  drainAiIndexQueue,
  enqueueAllNotesForIndex,
  getAiSearchStatus,
  isAiSearchAvailable,
  isAiSearchEnabled,
  setAiSearchEnabled,
} from '../mcp/ai-search'
import {
  createMcpApiKey,
  listMcpApiKeys,
  revokeMcpApiKey,
} from '../mcp/api-keys'
import { getMcpCredentialIdentity } from '../mcp/credentials'
import { listRevokedMcpGrantIds, markMcpGrantRevoked, MCP_OAUTH_GRANT_ID, rotateMcpOAuthVersion } from '../mcp/grants'
import {
  getMcpPreferences,
  isMcpEnabled,
  setMcpEnabled,
  updateMcpPreferences,
} from '../mcp/settings'

export const mcpSettingsRoutes = new Hono<AppBindings>()

mcpSettingsRoutes.use('*', requireAuth)

mcpSettingsRoutes.get('/', async (c) => {
  const user = c.get('user')
  const [preferences, apiKeys, aiSearch, identity, revokedGrantIds] = await Promise.all([
    getMcpPreferences(c.env.DB, user.id),
    listMcpApiKeys(c.env.DB, user.id),
    getAiSearchStatus(c.env.DB, c.env, user.id),
    getMcpCredentialIdentity(c.env.DB, user.id, c.get('sessionId')),
    listRevokedMcpGrantIds(c.env.DB, user.id),
  ])
  if (!identity) throw ApiError.unauthenticated()
  const grants = c.env.OAUTH_PROVIDER
    ? await collectGrants(c.env.OAUTH_PROVIDER, user.id, identity.credential_version, identity.oauth_version, revokedGrantIds)
    : []
  const origin = configuredOrigin(c.req.raw, c.env.PUBLIC_URL)
  return c.json({
    enabled: await isMcpEnabled(c.env.DB),
    canManageGlobal: user.role === 'owner',
    endpoint: `${origin}/mcp`,
    oauth: true,
    preferences,
    apiKeys,
    aiSearch,
    grants,
    privacy: {
      publicEndpoint: false,
      perUserIndex: true,
      externalClientReceivesSelectedContent: true,
    },
  })
})

mcpSettingsRoutes.put('/', async (c) => {
  const user = c.get('user')
  const body = await readJson<{
    enabled?: boolean
    writeEnabled?: boolean
    trashEnabled?: boolean
  }>(c, JSON_BODY_LIMITS.settings)

  for (const key of ['enabled', 'writeEnabled', 'trashEnabled'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      throw ApiError.badRequest(`${key} must be a boolean`)
    }
  }
  if (body.enabled !== undefined) {
    if (user.role !== 'owner') throw ApiError.forbidden('Only the owner can enable or disable MCP')
    await setMcpEnabled(c.env.DB, body.enabled)
  }

  const preferences = await updateMcpPreferences(c.env.DB, user.id, {
    ...(body.writeEnabled !== undefined ? { writeEnabled: body.writeEnabled } : {}),
    ...(body.trashEnabled !== undefined ? { trashEnabled: body.trashEnabled } : {}),
  })
  return c.json({
    enabled: await isMcpEnabled(c.env.DB),
    preferences,
    reconnectRequired: body.writeEnabled !== undefined || body.trashEnabled !== undefined,
  })
})

mcpSettingsRoutes.post('/keys', async (c) => {
  const user = c.get('user')
  if (!await isMcpEnabled(c.env.DB)) throw ApiError.conflict('MCP is disabled')
  const body = await readJson<{ name?: unknown; scopes?: unknown }>(c, JSON_BODY_LIMITS.small)
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 80) throw ApiError.badRequest('name must be 1-80 characters')
  const scopes = body.scopes ?? []
  if (!Array.isArray(scopes) || scopes.length > MCP_SUPPORTED_SCOPES.length || !scopes.every(isMcpScope)) {
    throw ApiError.badRequest('scopes must contain supported MCP permissions')
  }
  const created = await createMcpApiKey(c.env.DB, user.id, c.get('sessionId'), name, scopes)
  return c.json({ key: created.record, token: created.token }, 201)
})

mcpSettingsRoutes.delete('/keys/:id', async (c) => {
  const revoked = await revokeMcpApiKey(c.env.DB, c.get('userId'), c.req.param('id'))
  if (!revoked) throw ApiError.notFound('API key not found')
  return c.json({ ok: true })
})

mcpSettingsRoutes.get('/ai-search', async (c) => {
  return c.json(await getAiSearchStatus(c.env.DB, c.env, c.get('userId')))
})

mcpSettingsRoutes.put('/ai-search', async (c) => {
  const userId = c.get('userId')
  const body = await readJson<{ enabled?: unknown }>(c, JSON_BODY_LIMITS.small)
  if (typeof body.enabled !== 'boolean') throw ApiError.badRequest('enabled must be a boolean')
  if (body.enabled && !await isMcpEnabled(c.env.DB)) throw ApiError.conflict('MCP is disabled')
  if (body.enabled && !isAiSearchAvailable(c.env)) {
    throw ApiError.conflict('Workers AI is not configured')
  }
  await setAiSearchEnabled(c.env.DB, userId, body.enabled)
  if (body.enabled) {
    const enqueued = await enqueueAllNotesForIndex(c.env.DB, userId)
    // Kick off the first batch immediately; the rest is drained by the cron.
    c.executionCtx.waitUntil(drainAiIndexQueue(c.env, 30).catch(() => {}))
    return c.json({ ...await getAiSearchStatus(c.env.DB, c.env, userId), enqueued })
  }
  return c.json(await getAiSearchStatus(c.env.DB, c.env, userId))
})

mcpSettingsRoutes.post('/ai-search/reindex', async (c) => {
  const userId = c.get('userId')
  if (!await isMcpEnabled(c.env.DB)) throw ApiError.conflict('MCP is disabled')
  if (!isAiSearchAvailable(c.env)) throw ApiError.conflict('Workers AI is not configured')
  if (!await isAiSearchEnabled(c.env.DB, userId)) throw ApiError.conflict('AI search is disabled')
  const enqueued = await enqueueAllNotesForIndex(c.env.DB, userId)
  const status = await getAiSearchStatus(c.env.DB, c.env, userId)
  c.executionCtx.waitUntil(drainAiIndexQueue(c.env, 30).catch(() => {}))
  return c.json({ ok: true, enqueued, ...status })
})

mcpSettingsRoutes.post('/ai-search/clear', async (c) => {
  const removed = await clearAiIndex(c.env.DB, c.get('userId'))
  return c.json({ ok: true, removed })
})

mcpSettingsRoutes.delete('/grants/:id', async (c) => {
  if (!c.env.OAUTH_PROVIDER) throw new ApiError(503, 'internal', 'OAuth is unavailable')
  const grantId = c.req.param('id')
  if (!MCP_OAUTH_GRANT_ID.test(grantId)) throw ApiError.badRequest('Invalid OAuth grant ID')
  const userId = c.get('userId')
  await markMcpGrantRevoked(c.env.DB, userId, grantId)
  await c.env.OAUTH_PROVIDER.revokeGrant(grantId, userId)
  return c.json({ ok: true })
})

mcpSettingsRoutes.post('/grants/revoke-all', async (c) => {
  if (!c.env.OAUTH_PROVIDER) throw new ApiError(503, 'internal', 'OAuth is unavailable')
  const userId = c.get('userId')
  const grants = await collectGrantIds(c.env.OAUTH_PROVIDER, userId)
  await rotateMcpOAuthVersion(c.env.DB, userId)
  for (let offset = 0; offset < grants.length; offset += 25) {
    await Promise.all(
      grants.slice(offset, offset + 25)
        .map((id) => c.env.OAUTH_PROVIDER!.revokeGrant(id, userId)),
    )
  }
  return c.json({ ok: true, revoked: grants.length })
})

async function collectGrants(
  oauth: NonNullable<AppBindings['Bindings']['OAUTH_PROVIDER']>,
  userId: string,
  credentialVersion: string | null,
  oauthVersion: string | null,
  revokedGrantIds: Set<string>,
): Promise<Array<Record<string, unknown>>> {
  const output: Array<Record<string, unknown>> = []
  let cursor: string | undefined
  do {
    const page = await oauth.listUserGrants(userId, { limit: 100, cursor })
    const active = page.items.filter((grant) => !revokedGrantIds.has(grant.id) &&
      (grant.metadata?.credentialVersion ?? null) === credentialVersion &&
      (grant.metadata?.oauthVersion ?? null) === oauthVersion)
    output.push(...active.map((grant) => ({
      id: grant.id,
      clientId: grant.clientId,
      clientName: typeof grant.metadata?.clientName === 'string' ? grant.metadata.clientName : 'MCP client',
      clientUri: typeof grant.metadata?.clientUri === 'string' ? grant.metadata.clientUri : null,
      scopes: grant.scope,
      createdAt: grant.createdAt * 1000,
      expiresAt: grant.expiresAt ? grant.expiresAt * 1000 : null,
    })))
    cursor = page.cursor
  } while (cursor && output.length < 500)
  return output
}

async function collectGrantIds(
  oauth: NonNullable<AppBindings['Bindings']['OAUTH_PROVIDER']>,
  userId: string,
): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  do {
    const page = await oauth.listUserGrants(userId, { limit: 100, cursor })
    ids.push(...page.items.map((grant) => grant.id))
    cursor = page.cursor
    if (cursor && seenCursors.has(cursor)) {
      throw new Error('OAuth grant pagination returned a repeated cursor')
    }
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  return ids
}

function configuredOrigin(request: Request, configured?: string): string {
  if (!configured) return new URL(request.url).origin
  try {
    return new URL(configured).origin
  } catch {
    return new URL(request.url).origin
  }
}
