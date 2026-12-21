import { expect, it } from 'vitest'
import { limitMcpRequest, MCP_BODY_MAX_BYTES } from '../src/worker/mcp/request'

it('preserves the body of a bounded request including escaped JSON strings', async () => {
  const body = JSON.stringify([{ jsonrpc: '2.0', method: 'tools/call', params: { text: '[,] " \\' } }])
  const request = new Request('https://inkstone.example/mcp', { method: 'POST', body })

  await expect((await limitMcpRequest(request)).text()).resolves.toBe(body)
})

it('rejects a declared body over the limit before reading it', async () => {
  const request = new Request('https://inkstone.example/mcp', {
    method: 'POST',
    headers: { 'Content-Length': String(MCP_BODY_MAX_BYTES + 1) },
    body: '{}',
  })

  await expect(limitMcpRequest(request)).rejects.toMatchObject({ status: 413 })
  expect(request.bodyUsed).toBe(false)
})

it('bounds JSON nesting before the SDK parses it', async () => {
  let value: unknown = 'note text'
  for (let depth = 0; depth < 65; depth++) value = [value]
  const request = new Request('https://inkstone.example/mcp', { method: 'POST', body: JSON.stringify(value) })

  await expect(limitMcpRequest(request)).rejects.toMatchObject({ status: 413 })
})
