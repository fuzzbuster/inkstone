import { LIMITS } from '@shared/constants'
import type { Env } from '../env'
import { ApiError } from '../lib/errors'
import {
  extensionFor,
  hasReasonableImageDimensions,
  isInlineSafe,
  readImageSize,
  safeAttachmentMime,
} from '../lib/image'
import { readBytesWithinLimit } from '../lib/request'
import { selectAttachmentStorage } from './backend'

const PUBLIC_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const PRIVATE_HOSTNAME = /\.(?:localhost|local|internal|lan|home|invalid|test|onion)$/i
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 3

export function externalImageImportEnabled(env: Env): boolean {
  return env.EXTERNAL_IMAGE_IMPORT_ENABLED === 'true' && selectAttachmentStorage(env) !== null
}

export function parsePublicHttpsUrl(value: string): URL | null {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const hostname = url.hostname.replace(/\.$/, '')
  return PUBLIC_HOSTNAME.test(hostname) && !PRIVATE_HOSTNAME.test(hostname) ? url : null
}

export function validatedImageMime(bytes: Uint8Array, reportedMime: string): string {
  const mime = safeAttachmentMime(bytes, reportedMime)
  if (!isInlineSafe(mime) || !hasReasonableImageDimensions(readImageSize(bytes, mime))) {
    throw new ApiError(415, 'unsupported_media_type', 'Only valid PNG, JPEG, GIF, WebP, and AVIF images are supported')
  }
  return mime
}

export async function downloadExternalImage(source: string): Promise<{
  filename: string
  reportedMime: string
  bytes: Uint8Array<ArrayBuffer>
}> {
  let url = parsePublicHttpsUrl(source)
  if (!url) throw ApiError.badRequest('The image URL must use public HTTPS without credentials')

  const signal = AbortSignal.timeout(10_000)
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    let response: Response
    try {
      response = await fetch(url, { headers: { Accept: 'image/*' }, redirect: 'manual', signal })
    } catch {
      throw new ApiError(502, 'external_image_unavailable', 'The image host could not be reached')
    }
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel()
      const redirected = location && URL.parse(location, url.href)
      if (!redirected || !(url = parsePublicHttpsUrl(redirected.href))) {
        throw ApiError.badRequest('The image redirected to an unsupported URL')
      }
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new ApiError(502, 'external_image_unavailable', 'The image host returned an error')
    }
    const reportedMime = response.headers.get('Content-Type') ?? ''
    if (!isInlineSafe(reportedMime.trim().toLowerCase().split(';', 1)[0]!)) {
      await response.body?.cancel()
      throw new ApiError(415, 'unsupported_media_type', 'The URL did not return a supported image')
    }
    if (Number(response.headers.get('Content-Length')) > LIMITS.attachmentMaxBytes) {
      await response.body?.cancel()
      throw ApiError.tooLarge('The image exceeds the 25 MB limit')
    }
    const bytes = await readBytesWithinLimit(response.body, LIMITS.attachmentMaxBytes).catch((error: unknown) => {
      if (error instanceof ApiError) throw ApiError.tooLarge('The image exceeds the 25 MB limit')
      throw new ApiError(502, 'external_image_unavailable', 'The image download was interrupted')
    })
    const mime = validatedImageMime(bytes, reportedMime)
    const last = url.pathname.split('/').at(-1) ?? ''
    const filename = last && last !== 'image' ? last.slice(0, 180) : `image.${extensionFor(mime, '')}`
    return { filename, reportedMime: mime, bytes }
  }
  throw new ApiError(502, 'external_image_unavailable', 'The image redirected too many times')
}
