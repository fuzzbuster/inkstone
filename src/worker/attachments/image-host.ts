import { AwsClient } from 'aws4fetch'
import type { Attachment, S3Config } from '@shared/types'
import { objectUrl } from '../backup/s3'
import { normalizeBackupPrefix, normalizeS3Region, parseBackupEndpoint, validateS3Bucket } from '../backup/validation'
import type { Env } from '../env'
import { toBase64 } from '../lib/encoding'
import { ApiError } from '../lib/errors'
import { extensionFor } from '../lib/image'
import { parsePublicHttpsUrl, validatedImageMime } from './external-image'
import { imageHostError, imageHostFetch, imageHostJson, imageHostUrl } from './image-host-request'
import { uploadPicGoCloudImage } from './picgo-cloud'
import { sanitizeAttachmentFilename } from './storage'

type GitHubHost = {
  provider: 'github'
  token: string
  repo: string
  branch?: string
  prefix: string
}

type S3Host = Omit<S3Config, 'mode'> & {
  provider: 's3'
  accessKeyId: string
  secretAccessKey: string
  publicBaseUrl: URL
}

type ImageHost =
  | { provider: 'lsky' | 'smms'; url: URL; token: string }
  | { provider: 'imgur'; clientId: string }
  | { provider: 'picgo-cloud'; token: string }
  | GitHubHost
  | S3Host

const SMMS_UPLOAD_URLS = {
  's.ee': 'https://s.ee/api/v1/file/upload',
  'sm.ms': 'https://sm.ms/api/v2/upload',
  'smms.app': 'https://smms.app/api/v2/upload',
} as const
const GITHUB_UPLOAD_MAX_BYTES = 10 * 1024 * 1024

function credential(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  return value && /^[\x21-\x7e]+$/.test(value) ? value : undefined
}

function configuredUrl(raw: string | undefined): URL | null {
  const url = raw && parsePublicHttpsUrl(raw.trim())
  return url && !url.search && !url.hash ? url : null
}

export function imageHostConfig(env: Env): ImageHost | null {
  try {
    switch (env.IMAGE_HOST_PROVIDER?.trim()) {
      case 'lsky': {
        const url = configuredUrl(env.IMAGE_HOST_LSKY_UPLOAD_URL)
        const token = credential(env.IMAGE_HOST_LSKY_TOKEN)
        if (!url || !token || !url.pathname.endsWith('/api/v1/upload')) return null
        return { provider: 'lsky', url, token }
      }
      case 's3': {
        const endpoint = parseBackupEndpoint(env.IMAGE_HOST_S3_ENDPOINT ?? '', 'Endpoint')
        const publicBaseUrl = configuredUrl(env.IMAGE_HOST_S3_PUBLIC_BASE_URL)
        const accessKeyId = credential(env.IMAGE_HOST_S3_ACCESS_KEY_ID)
        const secretAccessKey = credential(env.IMAGE_HOST_S3_SECRET_ACCESS_KEY)
        const pathStyle = env.IMAGE_HOST_S3_PATH_STYLE
        if (!publicBaseUrl || !accessKeyId || !secretAccessKey ||
          (pathStyle !== undefined && pathStyle !== 'true' && pathStyle !== 'false')) return null
        return {
          provider: 's3', endpoint: endpoint.href, publicBaseUrl, accessKeyId, secretAccessKey,
          region: normalizeS3Region(env.IMAGE_HOST_S3_REGION),
          bucket: validateS3Bucket(env.IMAGE_HOST_S3_BUCKET ?? '', pathStyle === 'true'),
          prefix: normalizeBackupPrefix(env.IMAGE_HOST_S3_KEY_PREFIX ?? 'inkstone'),
          pathStyle: pathStyle === 'true',
        }
      }
      case 'github': {
        const repo = env.IMAGE_HOST_GITHUB_REPO?.trim()
        const token = credential(env.IMAGE_HOST_GITHUB_TOKEN)
        if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo) || !token) return null
        return {
          provider: 'github', repo, token, branch: env.IMAGE_HOST_GITHUB_BRANCH?.trim() || undefined,
          prefix: normalizeBackupPrefix(env.IMAGE_HOST_GITHUB_PATH ?? 'inkstone'),
        }
      }
      case 'smms': {
        const domain = env.IMAGE_HOST_SMMS_DOMAIN?.trim().toLowerCase() || 's.ee'
        const token = credential(env.IMAGE_HOST_SMMS_TOKEN)
        if (!token || !Object.hasOwn(SMMS_UPLOAD_URLS, domain)) return null
        return { provider: 'smms', url: new URL(SMMS_UPLOAD_URLS[domain as keyof typeof SMMS_UPLOAD_URLS]), token }
      }
      case 'imgur': {
        const clientId = credential(env.IMAGE_HOST_IMGUR_CLIENT_ID)
        return clientId ? { provider: 'imgur', clientId } : null
      }
      case 'picgo-cloud': {
        const token = credential(env.IMAGE_HOST_PICGO_CLOUD_TOKEN)
        return token ? { provider: 'picgo-cloud', token } : null
      }
      default:
        return null
    }
  } catch {
    return null
  }
}

export async function uploadHostedImage(config: ImageHost, file: File): Promise<Pick<Attachment, 'url' | 'filename' | 'mime'>> {
  if (config.provider === 'github' && file.size > GITHUB_UPLOAD_MAX_BYTES) {
    throw ApiError.tooLarge('GitHub image uploads are limited to 10 MiB')
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  const mime = validatedImageMime(bytes, file.type)
  const filename = sanitizeAttachmentFilename(file.name)
  const image = file.type === mime && filename === file.name ? file : new File([file], filename, { type: mime })

  let url: unknown
  switch (config.provider) {
    case 'lsky': {
      const result = await postImageForm<{ status?: boolean; data?: { links?: { url?: unknown } } }>(
        config.url, `Bearer ${config.token}`, 'file', image,
      )
      url = result.status === true && result.data?.links?.url
      break
    }
    case 'smms': {
      const result = await postImageForm<{ code?: number | string; success?: boolean; data?: { url?: unknown } }>(
        config.url, config.token, 'smfile', image,
      )
      url = (result.code === 200 || result.success === true) && result.data?.url
      break
    }
    case 'imgur': {
      const form = new FormData()
      form.set('name', filename)
      form.set('type', 'file')
      const result = await postImageForm<{ success?: boolean; data?: { link?: unknown } }>(
        'https://api.imgur.com/3/image', `Client-ID ${config.clientId}`, 'image', image, form,
      )
      url = result.success === true && result.data?.link
      break
    }
    case 'github':
      url = await uploadGitHubImage(config, bytes, mime)
      break
    case 's3':
      url = await uploadS3Image(config, image)
      break
    case 'picgo-cloud':
      url = await uploadPicGoCloudImage(config.token, image)
      break
  }
  return { url: imageHostUrl(url).href, filename, mime }
}

function postImageForm<T extends object>(
  url: URL | string, authorization: string, field: string, file: File, form = new FormData(),
): Promise<T> {
  form.set(field, file)
  return imageHostJson(url, {
    method: 'POST',
    headers: { Authorization: authorization, Accept: 'application/json' },
    body: form,
  })
}

function imageObjectKey(prefix: string, mime: string): string {
  const name = `${crypto.randomUUID()}.${extensionFor(mime, '')}`
  return prefix ? `${prefix}/${name}` : name
}

function encodeObjectPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

async function uploadGitHubImage(config: GitHubHost, bytes: Uint8Array, mime: string): Promise<string> {
  const repoUrl = `https://api.github.com/repos/${config.repo}`
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'Inkstone',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const repo = await imageHostJson<{ private?: boolean; visibility?: string }>(repoUrl, { headers })
  if (repo.private !== false || (repo.visibility !== undefined && repo.visibility !== 'public')) {
    throw new ApiError(502, 'image_host_unavailable', 'The GitHub image host requires a public repository')
  }
  const path = encodeObjectPath(imageObjectKey(config.prefix, mime))
  const result = await imageHostJson<{ content?: { download_url?: unknown } }>(`${repoUrl}/contents/${path}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: 'Upload image from Inkstone',
      branch: config.branch,
      content: toBase64(bytes),
    }),
  })
  const url = imageHostUrl(result.content?.download_url)
  if (url.hostname !== 'raw.githubusercontent.com' || url.search) throw imageHostError()
  return url.href
}

async function uploadS3Image(config: S3Host, image: File): Promise<string> {
  const key = imageObjectKey(config.prefix, image.type)
  const aws = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: 's3',
  })
  const signed = await aws.sign(objectUrl(config, key), {
    method: 'PUT',
    headers: { 'Content-Type': image.type },
    body: image,
  })
  const response = await imageHostFetch(signed)
  await response.body?.cancel().catch(() => {})
  return `${config.publicBaseUrl.href.replace(/\/+$/, '')}/${encodeObjectPath(key)}`
}
