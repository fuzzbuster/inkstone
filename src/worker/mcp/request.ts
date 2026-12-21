import { ApiError } from '../lib/errors'
import { assertDeclaredBodySize, readBytesWithinLimit } from '../lib/request'

export const MCP_BODY_MAX_BYTES = 12 * 1024 * 1024
export const MCP_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024
export const MCP_BATCH_MAX_MESSAGES = 16
const MAX_JSON_DEPTH = 64
const MAX_JSON_TOKENS = 32_768

export async function limitMcpRequest(request: Request): Promise<Request> {
  if (request.method !== 'POST' || !request.body) return request
  assertDeclaredBodySize({ header: (name) => request.headers.get(name) ?? undefined }, MCP_BODY_MAX_BYTES)
  const bytes = await readBytesWithinLimit(request.body, MCP_BODY_MAX_BYTES)
  assertBoundedJson(bytes)
  return new Request(request, { body: bytes })
}

function assertBoundedJson(bytes: Uint8Array): void {
  let quoted = false
  let rootArray = false
  let depth = 0
  let tokens = 0
  let messages = 1

  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]
    if (quoted) {
      if (byte === 92) index++
      if (byte === 34) quoted = false
      continue
    }
    switch (byte) {
      case 34:
        quoted = true
        continue
      case 91:
      case 123:
        if (depth === 0) rootArray = byte === 91
        if (++depth > MAX_JSON_DEPTH) throw ApiError.tooLarge('MCP JSON nesting limit exceeded')
        break
      case 93:
      case 125:
        depth = Math.max(0, depth - 1)
        continue
      case 44:
        if (rootArray && depth === 1 && ++messages > MCP_BATCH_MAX_MESSAGES) {
          throw ApiError.tooLarge('MCP batch exceeds the message limit')
        }
        break
      case 58:
        break
      default:
        continue
    }
    if (++tokens > MAX_JSON_TOKENS) throw ApiError.tooLarge('MCP JSON structure limit exceeded')
  }
}
