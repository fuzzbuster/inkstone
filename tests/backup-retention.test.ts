import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { TargetRow } from '../src/worker/backup/engine'
import { retainSuccessfulBackup } from '../src/worker/backup/retention'
import type { BackupArchivePeriod } from '../src/shared/types'

let sqlite: DatabaseSync
let db: D1Database
const target = { id: 'target', user_id: 'user', type: 'webdav', config: '{"url":"https://dav.example.com/","prefix":"notes"}' } as TargetRow
function snapshot(date: number | string) {
  const createdAt = typeof date === 'number' ? new Date(Date.UTC(2026, 9, date)) : new Date(date)
  const stamp = createdAt.toISOString().replace(/^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)\.(\d+)Z$/, '$1$2$3-$4$5$6-$7')
  return { stamp, createdAt }
}
const policy = (retentionCount: number, archivePeriods: BackupArchivePeriod[] = []) => ({ retentionCount, archivePeriods })
const path = (day: number | string) => `backups/inkstone-backup-${snapshot(day).stamp}.zip`

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(SCHEMA_STATEMENTS.join(';'))
  sqlite.prepare('INSERT INTO backup_targets (id, user_id, type, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)')
    .run(target.id, target.user_id, target.type, 'Test', target.config)
  db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      let values: unknown[] = []
      const args = () => [Object.fromEntries(values.map((value, index) => [String(index + 1), value]))]
      const prepared = {
        bind(...bound: unknown[]) { values = bound; return prepared },
        async first() { return statement.get(...args() as never[]) ?? null },
        async all() { return { results: statement.all(...args() as never[]) } },
        async run() { return { meta: { changes: Number(statement.run(...args() as never[]).changes) } } },
      }
      return prepared
    },
  } as unknown as D1Database
})
afterEach(() => { sqlite.close(); vi.unstubAllGlobals() })

async function seed() {
  for (let day = 1; day <= 3; day++) await retainSuccessfulBackup(db, target, snapshot(day), policy(100), vi.fn())
}
const rows = () => sqlite.prepare('SELECT archive_path FROM backup_archives ORDER BY created_at').all().map(row => row.archive_path)

describe('successful backup retention', () => {
  it('prunes tracked archives on Workerd D1 and leaves malformed filenames in place', async () => {
    const runtime = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: ['DB'],
    }))
    try {
      const database = await runtime.getD1Database('DB') as unknown as D1Database
      const schemas = SCHEMA_STATEMENTS.filter((statement) =>
        statement.startsWith('CREATE TABLE IF NOT EXISTS backup_targets') ||
        statement.startsWith('CREATE TABLE IF NOT EXISTS backup_archives'),
      )
      await database.batch(schemas.map((statement) => database.prepare(statement)))
      await database.prepare(
        'INSERT INTO backup_targets (id, user_id, type, name, config, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)',
      ).bind(target.id, target.user_id, target.type, 'Test', target.config).run()

      const remove = vi.fn(async (_path: string) => {})
      await retainSuccessfulBackup(database, target, snapshot(1), policy(1), remove)
      const malformed = path(1).replace('20261001', '2026x001')
      await database.prepare(
        'INSERT INTO backup_archives SELECT user_id, target_id, destination, ?1, 1 FROM backup_archives LIMIT 1',
      ).bind(malformed).run()
      await retainSuccessfulBackup(database, target, snapshot(2), policy(1, ['weekly']), remove)
      expect(remove.mock.calls.map(([deleted]) => deleted)).toEqual([path(1)])
      const remaining = await database.prepare('SELECT archive_path FROM backup_archives').all<{ archive_path: string }>()
      expect(remaining.results.map(({ archive_path }) => archive_path).sort()).toEqual([path(2), malformed].sort())
    } finally {
      await runtime.dispose()
    }
  })
  it('migrates an existing database additively and idempotently', () => {
    const statements = SCHEMA_STATEMENTS.filter(statement => statement.includes('backup_archives'))
    sqlite.exec('DROP TABLE backup_archives')
    sqlite.exec(statements.join(';'))
    sqlite.exec(statements.join(';'))
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM backup_targets').get()?.count).toBe(1)
    expect(rows()).toEqual([])
  })
  it('keeps unlimited backups without adding records or making delete requests', async () => {
    const remove = vi.fn()
    await seed()
    await retainSuccessfulBackup(db, target, snapshot(4), policy(0), remove)
    expect(remove).not.toHaveBeenCalled()
    expect(rows()).toEqual([path(1), path(2), path(3)])
  })
  it('keeps the latest successful copies and deletes only tracked excess archives', async () => {
    await seed()
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, target, snapshot(4), policy(2), remove)
    expect(remove.mock.calls.map(call => call[0])).toEqual([path(2), path(1)])
    expect(rows()).toEqual([path(3), path(4)])
    await retainSuccessfulBackup(db, target, snapshot(4), policy(2), remove)
    expect(remove).toHaveBeenCalledTimes(2)
  })
  it('preserves failed deletions for retry and never deletes the new successful archive', async () => {
    await seed()
    await expect(retainSuccessfulBackup(db, target, snapshot(4), policy(1), vi.fn(async () => { throw Error('HTTP 403') }))).rejects.toThrow('HTTP 403')
    expect(rows()).toEqual([path(1), path(2), path(3), path(4)])
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, target, snapshot(4), policy(1), remove)
    expect(rows()).toEqual([path(4)])
    expect(remove.mock.calls.map(call => call[0])).not.toContain(path(4))
  })
  it('keeps the latest successful copies before the current UTC week, month and year', async () => {
    const previousYear = '2025-12-31T23:59:59.999Z'
    const previousMonth = '2026-01-31T23:59:59.999Z'
    const previousWeek = '2026-02-08T23:59:59.999Z'
    const now = '2026-02-09T00:00:00.000Z'
    const between = ['2025-12-30T12:00:00.000Z', '2026-01-30T12:00:00.000Z', '2026-02-08T12:00:00.000Z']
    for (const date of [previousYear, previousMonth, previousWeek, ...between]) {
      await retainSuccessfulBackup(db, target, snapshot(date), policy(100), vi.fn())
    }
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, target, snapshot(now), policy(1, ['weekly', 'monthly', 'yearly']), remove)
    expect(rows()).toEqual([previousYear, previousMonth, previousWeek, now].map(path))
    expect(remove.mock.calls.map(([removed]) => removed)).toEqual(between.toReversed().map(path))

    await retainSuccessfulBackup(db, target, snapshot(now), policy(1, ['monthly']), remove)
    expect(rows()).toEqual([previousMonth, now].map(path))
  })
  it('retains a single archive when all three prior periods select the same success', async () => {
    const prior = '2025-12-31T23:59:59.999Z'
    const latest = '2026-01-05T00:00:00.000Z'
    const remove = vi.fn()
    await retainSuccessfulBackup(db, target, snapshot(prior), policy(1), remove)
    await retainSuccessfulBackup(db, target, snapshot(latest), policy(1, ['weekly', 'monthly', 'yearly']), remove)
    expect(rows()).toEqual([prior, latest].map(path))
    expect(remove).not.toHaveBeenCalled()
  })
  it('matches a set model for latest copies and every combination of calendar protections', async () => {
    const now = '2026-02-09T12:00:00.000Z'
    const prior = [
      '2025-12-29T00:00:00.000Z', '2025-12-30T00:00:00.000Z',
      '2026-01-15T00:00:00.000Z', '2026-01-31T00:00:00.000Z',
      '2026-02-05T00:00:00.000Z', '2026-02-08T00:00:00.000Z',
    ]
    const boundaries = [
      ['weekly', '2026-02-09T00:00:00.000Z'],
      ['monthly', '2026-02-01T00:00:00.000Z'],
      ['yearly', '2026-01-01T00:00:00.000Z'],
    ] as const
    const clear = sqlite.prepare('DELETE FROM backup_archives')
    for (const present of [15, 21, 63]) {
      const history = prior.filter((_, i) => present & (1 << i))
      for (const count of [1, 2, 4]) {
        for (let mask = 0; mask < 1 << boundaries.length; mask++) {
          clear.run()
          for (const date of history.toReversed()) {
            await retainSuccessfulBackup(db, target, snapshot(date), policy(100), vi.fn())
          }
          const selected = boundaries.filter((_, i) => mask & (1 << i))
          const all = [...history, now]
          const keep = new Set(all.slice(-count))
          for (const [, boundary] of selected) {
            const protectedDate = all.findLast(date => date < boundary)
            if (protectedDate) keep.add(protectedDate)
          }
          const remove = vi.fn(async (_path: string) => {})
          await retainSuccessfulBackup(db, target, snapshot(now), policy(count, selected.map(([period]) => period)), remove)
          expect(rows()).toEqual(all.filter(date => keep.has(date)).map(path))
          expect(remove.mock.calls.map(([removed]) => removed)).toEqual(all.filter(date => !keep.has(date)).toReversed().map(path))
        }
      }
    }
  })
  it('isolates destinations after a target path changes', async () => {
    await seed()
    const changed = { ...target, config: '{"url":"https://dav.example.com/","prefix":"new"}' }
    sqlite.prepare('UPDATE backup_targets SET config = ?').run(changed.config)
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, changed, snapshot(4), policy(1), remove)
    expect(remove).not.toHaveBeenCalled()
    expect(rows()).toEqual([path(1), path(2), path(3), path(4)])
  })
  it('does not clean up a target removed or changed during upload', async () => {
    await seed()
    sqlite.exec('DELETE FROM backup_targets')
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, target, snapshot(4), policy(1), remove)
    expect(remove).not.toHaveBeenCalled()
  })
  it('isolates users and targets and rejects unrelated recorded paths', async () => {
    await seed()
    const destination = sqlite.prepare('SELECT destination FROM backup_archives LIMIT 1').get()!.destination
    const insert = sqlite.prepare('INSERT INTO backup_archives VALUES (?, ?, ?, ?, 1)')
    insert.run('other-user', target.id, destination, path(1))
    insert.run(target.user_id, 'other-target', destination, path(1))
    insert.run(target.user_id, target.id, destination, 'backups/personal.zip')
    const remove = vi.fn(async (_path: string) => {})
    await retainSuccessfulBackup(db, target, snapshot(4), policy(1), remove)
    expect(remove.mock.calls.map(call => call[0])).toEqual([path(3), path(2), path(1)])
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM backup_archives').get()?.count).toBe(4)
  })
  it('bounds a large cleanup and continues on the next successful backup', async () => {
    await seed()
    const destination = sqlite.prepare('SELECT destination FROM backup_archives LIMIT 1').get()!.destination
    const insert = sqlite.prepare('INSERT INTO backup_archives VALUES (?, ?, ?, ?, ?)')
    for (let number = 1; number <= 60; number++) {
      insert.run(target.user_id, target.id, destination, `backups/inkstone-backup-20250901-${String(number).padStart(6, '0')}-000.zip`, number)
    }
    const remove = vi.fn(async (_path: string) => {})
    await expect(retainSuccessfulBackup(db, target, snapshot(4), policy(1), remove)).rejects.toThrow('continue')
    expect(remove).toHaveBeenCalledTimes(50)
    await retainSuccessfulBackup(db, target, snapshot(5), policy(1), remove)
    expect(rows()).toEqual([path(5)])
  })
})
