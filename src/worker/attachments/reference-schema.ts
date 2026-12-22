export const ATTACHMENT_REFERENCE_SOURCES = ['notes', 'note_versions'] as const
export type AttachmentReferenceSource = typeof ATTACHMENT_REFERENCE_SOURCES[number]

export function pendingReferenceIndex(source: AttachmentReferenceSource): string {
  return `idx_${source}_attachment_refs_pending`
}

export function unindexedReferences(source: AttachmentReferenceSource): string {
  return source === 'notes' ? 'attachment_refs_hash IS NOT content_hash' : 'attachment_refs_ready = 0'
}

export const ATTACHMENT_REFERENCE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS attachment_references (
    user_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    source_table TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (user_id, attachment_id, source_table, source_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_attachment_references_source
    ON attachment_references(source_table, source_id)`,
  `CREATE TRIGGER IF NOT EXISTS trg_notes_attachment_refs_invalidate AFTER UPDATE OF content_hash ON notes
    WHEN OLD.content_hash IS NOT NEW.content_hash
    BEGIN
      DELETE FROM attachment_references WHERE source_table = 'notes' AND source_id = OLD.id;
      UPDATE notes SET attachment_refs_hash = NULL WHERE id = NEW.id AND attachment_refs_hash IS NOT NULL;
    END`,
  ...ATTACHMENT_REFERENCE_SOURCES.flatMap((source) => [
    `CREATE INDEX IF NOT EXISTS ${pendingReferenceIndex(source)}
      ON ${source}(user_id, id) WHERE ${unindexedReferences(source)}`,
    `CREATE TRIGGER IF NOT EXISTS trg_${source}_attachment_refs_delete AFTER DELETE ON ${source}
      BEGIN
        DELETE FROM attachment_references WHERE source_table = '${source}' AND source_id = OLD.id;
      END`,
  ]),
]
