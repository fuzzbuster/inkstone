import { type MarkdownBackupManifest, parseMarkdownBackupManifest, isSafeBackupPath } from '@shared/backup-format'
import { LIMITS } from '@shared/constants'
import { parseImportJson } from '@shared/import-json'
import { utf8ByteLength } from '@shared/text-utils'
import type { ZipEntryReader } from '@shared/zip'
import { ApiError } from '../lib/errors'
import { FORM_BODY_LIMITS, assertDeclaredBodySize } from '../lib/request'
import type { ImportConflict } from './transfer-shared'

const EXPORT_FILE = 'inkstone-export.json'

const IMPORT_CONFLICTS = new Set<ImportConflict>(['skip', 'newer', 'duplicate'])

export async function readImportForm(req: { raw: Request; header(name: string): string | undefined }): Promise<FormData> {
  const maxBytes = FORM_BODY_LIMITS.import
  assertDeclaredBodySize(req, maxBytes)
  const contentType = req.header('Content-Type') ?? ''
  const boundaryMatch = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? ''
  if (
    !/^multipart\/form-data(?:\s*;|$)/i.test(contentType) ||
    !/^[0-9a-z'()+_,.\/:=? -]{1,70}$/i.test(boundary) ||
    !req.raw.body
  ) {
    throw ApiError.badRequest('The request body must use multipart/form-data')
  }

  const delimiter = new TextEncoder().encode(`\n--${boundary}`)
  const lineFeed = delimiter[0]!
  const maxDelimiters = LIMITS.importFilesMax + 4
  let matched = 0
  let delimiters = 0
  let bytes = 0
  let exceeded = false
  const body = req.raw.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        exceeded = true
        throw ApiError.tooLarge('The request body is too large')
      }
      for (let i = 0; i < chunk.length; i++) {
        if (!matched) {
          i = chunk.indexOf(lineFeed, i)
          if (i < 0) break
        }
        const byte = chunk[i]
        matched = byte === delimiter[matched] ? matched + 1 : Number(byte === lineFeed)
        if (matched !== delimiter.length) continue
        matched = 0
        if (++delimiters > maxDelimiters) {
          exceeded = true
          throw ApiError.tooLarge('The import contains too many form fields')
        }
      }
      controller.enqueue(chunk)
    },
  }))
  try {
    return await new Response(body, {
      headers: { 'Content-Type': `multipart/form-data; boundary="${boundary}"` },
    }).formData()
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (exceeded) throw ApiError.tooLarge('The import form exceeds its limits')
    throw ApiError.badRequest('The upload form is invalid')
  }
}

export function parsePostedBackupManifest(value: string | File | null): MarkdownBackupManifest | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > LIMITS.importBundleMaxBytes ||
      utf8ByteLength(value) > LIMITS.importBundleMaxBytes) {
    throw ApiError.badRequest('The backup manifest is too large')
  }
  let parsed: unknown
  try {
    parsed = parseImportJson(value)
  } catch (error) {
    throw ApiError.badRequest(error instanceof RangeError ? error.message : 'The backup manifest is not valid JSON')
  }
  const manifest = parseMarkdownBackupManifest(parsed)
  if (!manifest) throw ApiError.badRequest('This is not a valid Inkstone Markdown backup manifest')
  return manifest
}

export function parsePostedBackupPaths(value: string | File | null, count: number): string[] | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.length > 1024 * 1024) throw ApiError.badRequest('The backup file list is too large')
  let parsed: unknown
  try {
    parsed = parseImportJson(value)
  } catch {
    throw ApiError.badRequest('The backup file list is not valid JSON')
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== count ||
    parsed.some((path) => !isSafeBackupPath(path))
  ) {
    throw ApiError.badRequest('The backup file list is invalid')
  }
  return parsed as string[]
}

export function isExportBundlePath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower === EXPORT_FILE || lower.endsWith(`/${EXPORT_FILE}`)
}

export async function readZipJson(entry: ZipEntryReader): Promise<unknown> {
  const data = await entry.read(LIMITS.importBundleMaxBytes)
  return parseImportJson(new TextDecoder().decode(data))
}

export function bundleDirectory(bundlePath: string): string {
  const slash = bundlePath.lastIndexOf('/')
  return slash >= 0 ? bundlePath.slice(0, slash + 1) : ''
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|txt)$/i.test(path)
}

export function isImportableEntryPath(path: string): boolean {
  return isMarkdownPath(path) || /\.(png|jpe?g|gif|webp|avif|svg|pdf)$/i.test(path)
}

function isImportConflict(value: unknown): value is ImportConflict {
  return typeof value === 'string' && IMPORT_CONFLICTS.has(value as ImportConflict)
}

export function parseImportConflict(value: unknown): ImportConflict {
  if (value === null || value === undefined) return 'newer'
  if (isImportConflict(value)) return value
  throw ApiError.badRequest('conflict must be skip, newer, or duplicate')
}
