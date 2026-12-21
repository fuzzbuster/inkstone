import { imageHostError, imageHostFetch, imageHostJson, imageHostUrl } from './image-host-request'

const API_ORIGIN = 'https://api.picgo.app'
const MULTIPART_THRESHOLD = 10 * 1024 * 1024
const MIN_PART_SIZE = 5 * 1024 * 1024

interface UploadTarget {
  objectKey: string
  publicId: string
}

interface SignedPart {
  partNumber: number
  url?: unknown
  method?: unknown
  headers?: Record<string, unknown>
}

function picGoRequest<T extends object>(token: string, path: string, data: object): Promise<T> {
  return imageHostJson(`${API_ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(data),
  })
}

function uploadTarget(result: { success?: boolean; objectKey?: unknown; publicId?: unknown }): UploadTarget {
  const { objectKey, publicId } = result
  if (result.success !== true || typeof objectKey !== 'string' || !objectKey ||
    typeof publicId !== 'string' || !publicId) throw imageHostError()
  return { objectKey, publicId }
}

async function putSignedImage(
  target: unknown,
  method: unknown,
  signedHeaders: Record<string, unknown> | undefined,
  image: Blob,
  contentType?: string,
): Promise<Headers> {
  const url = imageHostUrl(target)
  if (url.hash || (method !== undefined && method !== 'PUT')) throw imageHostError()
  const headers = new Headers()
  try {
    for (const [name, value] of Object.entries(signedHeaders ?? {})) {
      const lower = name.toLowerCase()
      if (typeof value !== 'string' ||
        (!lower.startsWith('x-amz-') && !['content-type', 'content-md5', 'content-disposition', 'cache-control'].includes(lower))) {
        throw imageHostError()
      }
      headers.set(name, value)
    }
  } catch {
    throw imageHostError()
  }
  if (contentType && !headers.has('Content-Type')) headers.set('Content-Type', contentType)
  const response = await imageHostFetch(url, { method: 'PUT', headers, body: image }, 120_000)
  await response.body?.cancel().catch(() => {})
  return response.headers
}

async function uploadSingle(token: string, image: File): Promise<UploadTarget> {
  const signed = await picGoRequest<{
    success?: boolean
    objectKey?: unknown
    publicId?: unknown
    uploadUrl?: unknown
    method?: unknown
    headers?: Record<string, unknown>
  }>(token, '/api/upload/presign', { filename: image.name, contentType: image.type })
  const target = uploadTarget(signed)
  await putSignedImage(signed.uploadUrl, signed.method, signed.headers, image, image.type)
  return target
}

async function uploadMultipart(token: string, image: File): Promise<UploadTarget> {
  const started = await picGoRequest<{
    success?: boolean
    objectKey?: unknown
    publicId?: unknown
    uploadId?: unknown
    partSize?: number
    partCount?: number
    parts?: SignedPart[]
  }>(token, '/api/upload/multipart/initiate', {
    filename: image.name, contentType: image.type, sizeBytes: image.size,
  })
  const target = uploadTarget(started)
  const { uploadId, partSize, partCount } = started
  if (typeof uploadId !== 'string' || !uploadId) throw imageHostError()
  const upload = { uploadId, objectKey: target.objectKey }

  try {
    if (typeof partSize !== 'number' || !Number.isSafeInteger(partSize) || partSize < MIN_PART_SIZE ||
      partCount !== Math.ceil(image.size / partSize) || !Array.isArray(started.parts)) throw imageHostError()

    const partNumbers = Array.from({ length: partCount }, (_, index) => index + 1)
    const byNumber = new Map(started.parts.map((part) => [part.partNumber, part]))
    const missing = partNumbers.filter((partNumber) => !byNumber.has(partNumber))
    if (missing.length) {
      const result = await picGoRequest<{ success?: boolean; parts?: SignedPart[] }>(
        token, '/api/upload/multipart/part-urls', { ...upload, partNumbers: missing },
      )
      if (result.success !== true || !Array.isArray(result.parts)) throw imageHostError()
      for (const part of result.parts) byNumber.set(part.partNumber, part)
    }

    const parts = []
    for (const partNumber of partNumbers) {
      const part = byNumber.get(partNumber)
      if (!part) throw imageHostError()
      const start = (partNumber - 1) * partSize
      const headers = await putSignedImage(part.url, part.method, part.headers, image.slice(start, start + partSize))
      const etag = headers.get('ETag')
      if (!etag) throw imageHostError()
      parts.push({ partNumber, etag })
    }
    const completed = await picGoRequest<{ success?: boolean }>(
      token, '/api/upload/multipart/complete', { ...upload, parts },
    )
    if (completed.success === false) throw imageHostError()
  } catch {
    await picGoRequest(token, '/api/upload/multipart/abort', upload).catch(() => {})
    throw imageHostError()
  }
  return target
}

export async function uploadPicGoCloudImage(token: string, image: File): Promise<unknown> {
  const target = image.size < MULTIPART_THRESHOLD
    ? await uploadSingle(token, image)
    : await uploadMultipart(token, image)
  const result = await picGoRequest<{
    success?: boolean
    data?: { item?: { imgUrl?: unknown; url?: unknown } }
  }>(token, '/api/album-items/complete', { ...target, filename: image.name })
  if (result.success !== true) throw imageHostError()
  return result.data?.item?.imgUrl ?? result.data?.item?.url
}
