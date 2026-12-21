import { describe, expect, it } from 'vitest'
import { backupHistoryLimit, backupIntervalMs } from './backup-schedule'
import { LIMITS, mergeSettings, mergeSettingsPatch } from './constants'

describe('backup policies', () => {
  it('preserves old defaults and accepts longer schedules and retention independently', () => {
    expect(mergeSettings({}).backup).toEqual({ schedule: 'sixHourly', retentionCount: 0, archivePeriods: [] })
    for (const schedule of ['weekly', 'monthly', 'yearly']) {
      const settings = mergeSettings({ backup: { schedule, retentionCount: 14 } })
      expect(settings.backup).toEqual({ schedule, retentionCount: 14, archivePeriods: [] })
      expect(mergeSettingsPatch(settings, { editor: { fontSize: 17 } }).backup).toEqual(settings.backup)
      expect(mergeSettingsPatch(settings, { backup: { schedule: 'off' } }).backup.retentionCount).toBe(14)
    }
    expect(mergeSettings({ backup: { retentionCount: '7' } }).backup.retentionCount).toBe(0)
    expect(mergeSettings({ backup: { retentionCount: -10 } }).backup.retentionCount).toBe(0)
    expect(mergeSettings({ backup: { retentionCount: 5000 } }).backup.retentionCount).toBe(1000)
  })

  it('stores custom counts and keeps only supported archive periods', () => {
    const original = mergeSettings({ backup: { retentionCount: 23, archivePeriods: ['yearly', 'invalid', 'weekly', 'yearly'] } })
    expect(original.backup).toEqual({ schedule: 'sixHourly', retentionCount: 23, archivePeriods: ['weekly', 'yearly'] })
    expect(mergeSettingsPatch(original, { backup: { retentionCount: 97 } }).backup)
      .toEqual({ schedule: 'sixHourly', retentionCount: 97, archivePeriods: ['weekly', 'yearly'] })
    expect(mergeSettingsPatch(original, { backup: { archivePeriods: [] } }).backup.archivePeriods).toEqual([])
  })

  it('uses the display policy by default and bounds an explicit history request', () => {
    expect(backupHistoryLimit(0)).toBe(12)
    expect(backupHistoryLimit(23)).toBe(23)
    expect(backupHistoryLimit(23, '5')).toBe(5)
    expect(backupHistoryLimit(23, '10000')).toBe(1000)
    expect(backupHistoryLimit(23, '-2')).toBe(23)
    expect(backupHistoryLimit(23, '3.5')).toBe(23)
  })

  it('applies the history limit for every supported retention count', () => {
    for (let retention = 0; retention <= LIMITS.backupRetentionMax; retention++) {
      const fallback = retention === 0 ? LIMITS.backupRunsVisible : retention
      for (const requested of [undefined, '', ' ', 'no', '-1', '0', '3.5', 'Infinity']) {
        expect(backupHistoryLimit(retention, requested)).toBe(fallback)
      }
      for (const limit of [1, 2, 999, 1000, 1001, Number.MAX_SAFE_INTEGER]) {
        expect(backupHistoryLimit(retention, String(limit))).toBe(Math.min(limit, LIMITS.backupRetentionMax))
      }
    }
  })

  it.each([
    ['weekly', '2026-01-31T12:34:56Z', '2026-02-07T12:34:56Z'],
    ['monthly', '2026-01-31T12:34:56Z', '2026-02-28T12:34:56Z'],
    ['monthly', '2024-01-31T12:34:56Z', '2024-02-29T12:34:56Z'],
    ['monthly', '2026-12-15T12:34:56Z', '2027-01-15T12:34:56Z'],
    ['yearly', '2024-02-29T12:34:56Z', '2025-02-28T12:34:56Z'],
    ['yearly', '2023-03-01T12:34:56Z', '2024-03-01T12:34:56Z'],
  ] as const)('uses calendar dates for %s from %s', (schedule, start, end) => {
    const anchor = Date.parse(start)
    expect(anchor + backupIntervalMs(schedule, anchor)).toBe(Date.parse(end))
  })
  it('disables automatic scheduling without disabling retention for manual backups', () => {
    expect(backupIntervalMs('off', Date.now())).toBe(0)
    expect(mergeSettings({ backup: { schedule: 'off', retentionCount: 7 } }).backup.retentionCount).toBe(7)
  })

  it('clamps calendar schedules across a complete Gregorian cycle', () => {
    const daysInMonth = (year: number, month: number) => {
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month]!
    }
    let cases = 0
    for (let year = 2000; year < 2400; year++) {
      for (let month = 0; month < 12; month++) {
        for (let day = 1; day <= daysInMonth(year, month); day++) {
          const anchor = Date.UTC(year, month, day, 12, 34, 56, 789)
          for (const [schedule, months] of [['monthly', 1], ['yearly', 12]] as const) {
            const targetMonth = (month + months) % 12
            const targetYear = year + Math.floor((month + months) / 12)
            const expected = Date.UTC(targetYear, targetMonth, Math.min(day, daysInMonth(targetYear, targetMonth)), 12, 34, 56, 789)
            const actual = anchor + backupIntervalMs(schedule, anchor)
            if (actual !== expected) expect(actual, `${schedule} from ${year}-${month + 1}-${day}`).toBe(expected)
            cases++
          }
        }
      }
    }
    expect(cases).toBe(2 * 146_097)
  })
})
