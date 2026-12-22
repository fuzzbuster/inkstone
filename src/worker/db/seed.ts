import { countText, deriveExcerpt, deriveTitle } from '@shared/markdown-utils'
import type { AppLocale } from '@shared/types'
import { welcomeNoteTemplates } from '@shared/welcome-notes'
import { indexNoteAttachments } from '../attachments/references'
import type { Env } from '../env'
import { newId } from '../lib/id'
import { sha256Hex } from '../lib/encoding'
import { initializeDatabase } from './schema'
import { storeNoteBody } from './note-bodies'
import { buildNoteDerivedStatements, changeStatement } from './writes'

export async function seedWorkspace(
  env: Env,
  userId: string,
  locale: AppLocale = 'zh-CN',
): Promise<void> {
  const { ftsEnabled } = await initializeDatabase(env)
  const now = Date.now()
  const notes = await Promise.all(
    welcomeNoteTemplates(locale).map(async ({ content }, index) => {
      const id = newId()
      const createdAt = now - index
      const title = deriveTitle(content)
      const excerpt = deriveExcerpt(content)
      const { words, chars } = countText(content)
      const hash = await sha256Hex(content)
      const stored = await storeNoteBody(env, content)
      return { id, content, stored, title, excerpt, words, chars, hash, createdAt, position: 1000 - index }
    }),
  )
  const statements: D1PreparedStatement[] = []
  for (const note of notes) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO notes (id, user_id, folder_id, title, content, content_key, excerpt, rev, word_count, char_count,
           is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, 1, ?7, ?8, 1, 1, 0, ?9, ?10, ?11, ?11)`,
      ).bind(
        note.id,
        userId,
        note.title,
        note.stored.content,
        note.stored.content_key,
        note.excerpt,
        note.words,
        note.chars,
        note.position,
        note.hash,
        note.createdAt,
      ),
      ...indexNoteAttachments(env.DB, note.id, userId, note.hash, note.stored),
      ...buildNoteDerivedStatements({
        db: env.DB,
        userId,
        noteId: note.id,
        title: note.title,
        content: note.content,
        ftsEnabled,
        expectedRev: 1,
        expectedContentHash: note.hash,
        expectedTitle: note.title,
        expectedUpdatedAt: note.createdAt,
      }).statements,
      changeStatement(env.DB, userId, 'note', note.id, 'upsert', note.createdAt),
    )
  }
  await env.DB.batch(statements)
}
