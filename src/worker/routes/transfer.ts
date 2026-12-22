import { Hono } from 'hono'
import { LIMITS } from '@shared/constants'
import { parseImportJson } from '@shared/import-json'
import type { ImportResult } from '@shared/types'
import { openZip, assertZipExpandedSize } from '@shared/zip'
import { createBackupArchive } from '../backup/archive'
import { buildJsonExport, formatStamp, buildSnapshot } from '../backup/snapshot'
import { pruneOrphanTags } from '../db/writes'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { acquireLease } from '../lib/lease'
import { broadcastCursor, scheduleFtsDrain } from '../lib/notify'
import { buildObsidianAssetIndex } from '../lib/obsidian-import'
import { requireAuth } from '../middleware/auth'
import { importBackupFileBatch, isLegacyBackupPath, selectCompleteZipBackup } from './transfer-backup'
import { importBundle } from './transfer-bundle'
import { primeFolderCache } from './transfer-folders'
import {
  readImportForm,
  parseImportConflict,
  parsePostedBackupManifest,
  parsePostedBackupPaths,
  isExportBundlePath,
  readZipJson,
  bundleDirectory,
  isImportableEntryPath,
  isMarkdownPath,
} from './transfer-import-request'
import { importMarkdown } from './transfer-notes'
import { type ExistingNoteIndex, formatBytes, addWarning } from './transfer-shared'

export const transferRoutes = new Hono<AppBindings>()

const MAX_IMPORT_PATH_CHARS = 2048

const EXPORT_LEASE_TTL_MS = 15 * 60_000

const EXPORT_LEASE_RENEW_MS = 5 * 60_000

transferRoutes.use('/export', requireAuth)

transferRoutes.use('/import', requireAuth)

transferRoutes.use('/import', async (c, next) => {
  const release = await acquireLease(
    c.env.DB,
    `import_lock:${c.get('userId')}`,
    15 * 60 * 1000,
    'An import is already running. Try again later',
  )

  try {
    await next()
  } finally {
    await release()
  }
})

transferRoutes.get('/export', async (c) => {
  const userId = c.get('userId')
  const release = await acquireLease(
    c.env.DB,
    `snapshot_lock:${userId}`,
    EXPORT_LEASE_TTL_MS,
    'A backup or export is already running. Try again later',
  )
  const abort = new AbortController()
  const heartbeat = setInterval(() => {
    void release.renew().then((ok) => {
      if (!ok) abort.abort(new Error('The export lease was lost'))
    }).catch((error) => {
      console.warn('[inkstone] Export lease renewal failed:', error)
      abort.abort(error)
    })
  }, EXPORT_LEASE_RENEW_MS)
  let streaming = false
  const finish = async () => {
    clearInterval(heartbeat)
    await release()
  }
  try {
    const format = c.req.query('format') === 'json' ? 'json' : 'zip'

    if (format === 'json') {
      const bundle = await buildJsonExport(c.env, userId)
      return new Response(bundle as BodyInit, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="inkstone-export-${formatStamp(new Date())}.json"`,
          'Cache-Control': 'private, no-store',
        },
      })
    }

    const snapshot = await buildSnapshot(c.env, userId)
    const archive = createBackupArchive(snapshot)
    const fixed = new FixedLengthStream(archive.byteLength)
    const completed = archive.stream.pipeTo(fixed.writable, { signal: abort.signal }).catch((error) => {
      console.error('[inkstone] Streaming ZIP export failed:', error)
    }).finally(finish)
    const response = new Response(fixed.readable as BodyInit, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${archive.filename}"`,
        'Cache-Control': 'private, no-store',
      },
    })
    c.executionCtx.waitUntil(completed)
    streaming = true
    return response
  } finally {
    if (!streaming) await finish()
  }
})

transferRoutes.post('/import', async (c) => {
  const userId = c.get('userId')
  const { ftsEnabled } = c.get('database')
  const form = await readImportForm(c.req)

  const conflict = parseImportConflict(form.get('conflict'))
  const files = form.getAll('file').filter((f): f is File => f instanceof File)
  if (!files.length) throw ApiError.badRequest('No files were selected')
  if (files.length > LIMITS.importFilesMax) {
    throw ApiError.badRequest(`Import at most ${LIMITS.importFilesMax} files`)
  }
  const uploadBytes = files.reduce((sum, file) => sum + file.size, 0)
  if (uploadBytes > LIMITS.importUploadMaxBytes) {
    throw ApiError.tooLarge(`A single import cannot exceed ${formatBytes(LIMITS.importUploadMaxBytes)}`)
  }
  const backupManifest = parsePostedBackupManifest(form.get('backupManifest'))
  const backupPaths = parsePostedBackupPaths(form.get('backupPaths'), files.length)
  const selectedFiles = files.map((file, index) => {
    const path = backupPaths?.[index] ?? file.name
    if (path.length > MAX_IMPORT_PATH_CHARS) throw ApiError.badRequest('An import filename is too long')
    return { file, path }
  })

  const result: ImportResult = {
    createdNotes: 0,
    updatedNotes: 0,
    skippedNotes: 0,
    createdFolders: 0,
    createdAttachments: 0,
    skippedAttachments: 0,
    warnings: [],
  }

  const byId = new Map<string, ExistingNoteIndex | null>()

  const folderCache = new Map<string, string>()
  if (!backupManifest || backupManifest.notes.length) {
    await primeFolderCache(c.env.DB, userId, folderCache)
  }

  if (backupManifest) {
    try {
      await importBackupFileBatch(c, userId, selectedFiles.map(({ file, path }) => ({
        path,
        byteLength: file.size,
        read: async () => new Uint8Array(await file.arrayBuffer()),
      })), backupManifest, {
        conflict,
        byId,
        folderCache,
        result,
        ftsEnabled,
      })
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw ApiError.badRequest(error instanceof Error ? error.message : String(error))
    }
    if (backupManifest.notes.length) {
      await pruneOrphanTags(c.env.DB, userId)
      await broadcastCursor(c)
      scheduleFtsDrain(c, 20)
    }
    return c.json(result)
  }

  for (const selected of selectedFiles) {
    const file = selected.file
    const name = selected.path.toLowerCase()
    let strictBackup = false
    try {
      if (name.endsWith('.zip')) {
        const entries = await openZip(file, {
          maxEntries: LIMITS.importArchiveEntriesMax,
          maxDirectoryBytes: LIMITS.importArchiveDirectoryMaxBytes,
        })
        const byPath = new Map(entries.map((entry) => [entry.path.toLowerCase(), entry]))
        strictBackup = entries.some((entry) => isLegacyBackupPath(entry.path))
        assertZipExpandedSize(entries, LIMITS.importArchiveExpandedMaxBytes)

        const backup = await selectCompleteZipBackup(entries, byPath, () => { strictBackup = true })
        if (strictBackup && !backup) {
          throw new Error('The Inkstone backup ZIP is missing a valid manifest or COMPLETE marker')
        }
        const ctx = { conflict, byId, folderCache, result, ftsEnabled }
        if (backup) {
          if (backup.warning) addWarning(result, backup.warning)
          const selectedEntries = [...backup.manifest.notes, ...backup.manifest.attachments].map(({ path }) => {
            const entry = byPath.get(`${backup.rootPrefix}${path}`.toLowerCase())
            if (!entry) throw new Error(`The backup ZIP is missing a file: ${path}`)
            return { ...entry, path }
          })
          await importBackupFileBatch(c, userId, selectedEntries, backup.manifest, ctx)
          continue
        }

        const bundles = entries.filter((entry) => isExportBundlePath(entry.path))
        if (bundles.length > 1) {
          throw new Error('The ZIP contains multiple inkstone-export.json files and is ambiguous')
        }
        const bundleEntry = bundles[0]
        if (bundleEntry) {
          const rawBundle = await readZipJson(bundleEntry)
          const base = bundleDirectory(bundleEntry.path)
          await importBundle(c, userId, rawBundle, {
            ...ctx,
            attachmentEntry: (path) => byPath.get(`${base}${path}`.toLowerCase()),
          })
        } else {
          const importable = entries.filter((entry) => isImportableEntryPath(entry.path))
          const notes = importable.filter((entry) => isMarkdownPath(entry.path))
          const index = buildObsidianAssetIndex(importable.filter((entry) => !isMarkdownPath(entry.path)))
          const decoder = new TextDecoder()
          const archiveCtx = { ...ctx, assets: { index, restored: new Map<string, string | null>() } }
          for (const entry of importable) {
            await entry.read(isMarkdownPath(entry.path) ? LIMITS.contentMaxBytes : LIMITS.attachmentMaxBytes)
          }
          for (const entry of notes) {
            const text = decoder.decode(await entry.read(LIMITS.contentMaxBytes))
            await importMarkdown(c, userId, entry.path, text, archiveCtx)
          }
        }
      } else if (name.endsWith('.json')) {
        if (file.size > LIMITS.importBundleMaxBytes) {
          throw new Error(`The export file cannot exceed ${formatBytes(LIMITS.importBundleMaxBytes)}`)
        }
        await importBundle(c, userId, parseImportJson(await file.text()), {
          conflict,
          byId,
          folderCache,
          result,
          ftsEnabled,
        })
      } else if (/\.(md|markdown|txt)$/i.test(name)) {
        if (file.size > LIMITS.contentMaxBytes) {
          throw new Error(`Note content cannot exceed ${formatBytes(LIMITS.contentMaxBytes)}`)
        }
        await importMarkdown(c, userId, selected.path, await file.text(), {
          folderCache,
          result,
          ftsEnabled,
        })
      } else {
        addWarning(result, `Skipped unsupported file: ${selected.path}`)
      }
    } catch (err) {
      if (strictBackup) {
        if (err instanceof ApiError) throw err
        throw ApiError.badRequest(
          `${selected.path}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      addWarning(result, `${selected.path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  await pruneOrphanTags(c.env.DB, userId)
  await broadcastCursor(c)
  scheduleFtsDrain(c, 20)
  return c.json(result)
})
