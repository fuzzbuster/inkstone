
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider'

export interface Env {

  DB: D1Database

  ASSETS: Fetcher

  FILES?: R2Bucket

  FILES_KV?: KVNamespace

  NOTE_BODIES?: R2Bucket

  NOTE_BODY_BACKEND?: string

  OAUTH_KV: KVNamespace

  OAUTH_PROVIDER?: OAuthHelpers

  SYNC_HUB?: DurableObjectNamespace

  CREDENTIAL_VAULT?: DurableObjectNamespace

  APP_NAME?: string

  PUBLIC_URL?: string

  EXTERNAL_IMAGE_IMPORT_ENABLED?: string

  IMAGE_HOST_PROVIDER?: string
  IMAGE_HOST_LSKY_UPLOAD_URL?: string
  IMAGE_HOST_LSKY_TOKEN?: string
  IMAGE_HOST_S3_ENDPOINT?: string
  IMAGE_HOST_S3_REGION?: string
  IMAGE_HOST_S3_BUCKET?: string
  IMAGE_HOST_S3_KEY_PREFIX?: string
  IMAGE_HOST_S3_PATH_STYLE?: string
  IMAGE_HOST_S3_PUBLIC_BASE_URL?: string
  IMAGE_HOST_S3_ACCESS_KEY_ID?: string
  IMAGE_HOST_S3_SECRET_ACCESS_KEY?: string
  IMAGE_HOST_GITHUB_REPO?: string
  IMAGE_HOST_GITHUB_BRANCH?: string
  IMAGE_HOST_GITHUB_PATH?: string
  IMAGE_HOST_GITHUB_TOKEN?: string
  IMAGE_HOST_SMMS_TOKEN?: string
  IMAGE_HOST_SMMS_DOMAIN?: string
  IMAGE_HOST_IMGUR_CLIENT_ID?: string
  IMAGE_HOST_PICGO_CLOUD_TOKEN?: string

  /** Workers AI binding for semantic search; optional so AI search degrades gracefully. */
  AI?: {
    run: <T = unknown>(model: string, inputs: unknown) => Promise<T>
  }
}

export interface DatabaseState {
  ftsEnabled: boolean
}


export interface Variables {

  database: DatabaseState
  userId: string

  sessionId: string

  user: {
    id: string
    username: string
    login: string
    name: string
    avatarUrl: string
    role: 'owner' | 'member'
    createdAt: number
    settingsRaw: string
  }
}

export type AppBindings = { Bindings: Env; Variables: Variables }
