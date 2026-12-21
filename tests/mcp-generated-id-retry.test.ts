import { createHash } from 'node:crypto'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import type { Env } from '../src/worker/env'
import { createMcpFolder, createMcpTag, uploadMcpAttachment } from '../src/worker/mcp/library'

let runtime: Miniflare
let env: Env
const userId = 'owner'
const explicitId = '00000000000000000000000001'
const changedId = '00000000000000000000000002'
const conflict = { status: 409, message: 'operation_id was already used with different arguments' }

beforeAll(async () => {
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response() } }',
    d1Databases: ['DB'],
    r2Buckets: ['FILES'],
  }))
  env = await runtime.getBindings<Env>()
  await initializeDatabase(env)
})

afterAll(() => runtime?.dispose())

beforeEach(async () => {
  await env.DB.batch(['mcp_operations', 'folders', 'tags', 'attachments', 'changes', 'login_attempts']
    .map((table) => env.DB.prepare(`DELETE FROM ${table}`)))
})

function context() {
  return {
    env,
    userId,
    origin: 'https://notes.example.org',
    ftsEnabled: false,
    executionCtx: { waitUntil() {} } as unknown as ExecutionContext,
  }
}

function scenario<Args extends Record<string, unknown>>(
  tool: string,
  table: string,
  idField: string,
  args: Args,
  changedArgs: Partial<Args>,
  invoke: (ctx: ReturnType<typeof context>, input: Args & { operationId: string }) => Promise<{ id: string }>,
) {
  function request(operationId: string, id?: string, changed = false) {
    return { ...args, ...(changed ? changedArgs : {}), operationId, [idField]: id }
  }
  return {
    tool, table, idField, request,
    call: (operationId: string, id?: string, changed = false) => invoke(context(), request(operationId, id, changed)),
  }
}

const scenarios = [
  scenario('create_folder', 'folders', 'folderId',
    { name: 'Retry folder', parentId: undefined, icon: undefined, color: undefined },
    { name: 'RETRY FOLDER' }, createMcpFolder),
  scenario('create_tag', 'tags', 'tagId',
    { name: 'RetryTag', color: undefined },
    { name: 'RETRYTAG' }, createMcpTag),
  scenario('upload_attachment', 'attachments', 'attachmentId',
    { noteId: undefined, filename: 'retry:file.txt', mime: 'text/plain', base64: 'aW5rc3RvbmU=' },
    { base64: 'aW5rc3RvbmU' }, uploadMcpAttachment),
]

it.each(scenarios)('$tool replays omitted and explicit IDs and rejects changed arguments', async ({ call, table }) => {
  const generated = await call('generated-id')
  await expect(call('generated-id')).resolves.toEqual(generated)
  await expect(call('generated-id', generated.id)).rejects.toMatchObject(conflict)
  await expect(call('generated-id', undefined, true)).rejects.toMatchObject(conflict)

  await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?1`).bind(generated.id).run()
  const explicit = await call('explicit-id', explicitId)
  expect(explicit.id).toBe(explicitId)
  await expect(call('explicit-id', explicitId)).resolves.toEqual(explicit)
  await expect(call('explicit-id', changedId)).rejects.toMatchObject(conflict)
  await expect(call('explicit-id')).rejects.toMatchObject(conflict)
  expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first('count')).toBe(1)
})

it.each(scenarios)('$tool recovers the persisted ID and replays legacy rows', async ({ table, idField, request, call }) => {
  const operationId = 'recover-original-id'
  const operation = env.DB.prepare('SELECT response_json FROM mcp_operations WHERE operation_id = ?1').bind(operationId)
  await env.DB.prepare(
    `CREATE TRIGGER fail_mcp_response BEFORE UPDATE OF response_json ON mcp_operations
     BEGIN SELECT RAISE(ABORT, 'test response write failed'); END`,
  ).run()
  try {
    await expect(call(operationId)).rejects.toThrow('test response write failed')
  } finally {
    await env.DB.prepare('DROP TRIGGER fail_mcp_response').run()
  }

  const pending = JSON.parse((await operation.first<string>('response_json'))!)
  const id = pending.recovery[idField]
  expect(pending).toEqual({ pending: true, recovery: { [idField]: expect.any(String) } })
  expect(await env.DB.prepare(`SELECT id FROM ${table}`).first('id')).toBe(id)
  await expect(call(operationId, undefined, true)).rejects.toMatchObject(conflict)
  const result = await call(operationId)
  expect(result.id).toBe(id)
  expect(JSON.parse((await operation.first<string>('response_json'))!)).toEqual(result)

  const legacyRequest = request(operationId, id)
  const stableRequest = Object.fromEntries(Object.keys(legacyRequest).sort()
    .map((key) => [key, legacyRequest[key] ?? null]))
  const legacyHash = createHash('sha256').update(JSON.stringify(stableRequest)).digest('hex')
  await env.DB.prepare('UPDATE mcp_operations SET request_hash = ?1, response_json = ?2 WHERE operation_id = ?3')
    .bind(legacyHash, JSON.stringify(pending), operationId).run()
  await expect(call(operationId, undefined, true)).rejects.toMatchObject(conflict)
  await expect(call(operationId)).resolves.toEqual(result)
  await expect(call(operationId)).resolves.toEqual(result)
  await expect(call(operationId, id)).resolves.toEqual(result)
  await expect(call(operationId, changedId)).rejects.toMatchObject(conflict)
  await expect(call(operationId, undefined, true)).rejects.toMatchObject(conflict)
  expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first('count')).toBe(1)
})
