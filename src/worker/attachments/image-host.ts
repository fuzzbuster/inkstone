import type { Attachment } from '@shared/types'
import type { Env } from '../env'
import { ApiError } from '../lib/errors'
import { readBytesWithinLimit } from '../lib/request'
import { parsePublicHttpsUrl, validatedImageMime } from './external-image'
import { sanitizeAttachmentFilename } from './storage'

export function imageHostConfig(env: Env): { url: URL; token: string } | null {
  const url = env.LSKY_PRO_UPLOAD_URL && parsePublicHttpsUrl(env.LSKY_PRO_UPLOAD_URL)
  const token = env.LSKY_PRO_TOKEN?.trim()
  if (!url || !token || /[\r\n]/.test(token) || !url.pathname.endsWith('/api/v1/upload') || url.search || url.hash) {
    return null
  }
  return { url, token }
}

export async function uploadHostedImage(
  config: { url: URL; token: string },
  file: File,
): Promise<Pick<Attachment, 'url' | 'filename' | 'mime'>> {
  const mime = validatedImageMime(new Uint8Array(await file.arrayBuffer()), file.type)
  const filename = sanitizeAttachmentFilename(file.name)
  const form = new FormData()
  form.set('file', file, filename)
  const hostError = () => new ApiError(502, 'image_host_unavailable', 'The image host did not confirm the upload')

  let response: Response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw hostError()
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw hostError()
  }

  const result = await readBytesWithinLimit(response.body, 64 * 1024)
    .then((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as {
      status?: unknown
      data?: { links?: { url?: unknown } }
    } | null)
    .catch(() => null)
  const returned = result?.status === true && result.data?.links?.url
  const url = typeof returned === 'string' && returned.length <= 4096 && parsePublicHttpsUrl(returned)
  if (!url) throw hostError()
  return { url: url.href, filename, mime }
}
