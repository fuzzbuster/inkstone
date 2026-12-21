import { ApiError } from '../lib/errors'
import { readBytesWithinLimit } from '../lib/request'
import { parsePublicHttpsUrl } from './external-image'

export function imageHostError(): ApiError {
  return new ApiError(502, 'image_host_unavailable', 'The image host did not confirm the upload')
}

export function imageHostUrl(value: unknown): URL {
  const url = typeof value === 'string' && value.length <= 4096 && parsePublicHttpsUrl(value)
  if (!url) throw imageHostError()
  return url
}

export async function imageHostFetch(
  input: URL | string | Request, init?: RequestInit, timeoutMs = 30_000,
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(input, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw imageHostError()
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw imageHostError()
  }
  return response
}

export async function imageHostJson<T extends object>(input: URL | string, init?: RequestInit): Promise<T> {
  const response = await imageHostFetch(input, init)
  try {
    const bytes = await readBytesWithinLimit(response.body, 64 * 1024)
    const result: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (result && typeof result === 'object' && !Array.isArray(result)) return result as T
  } catch {
    throw imageHostError()
  }
  throw imageHostError()
}
