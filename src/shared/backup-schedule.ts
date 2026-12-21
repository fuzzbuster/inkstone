import { BACKUP_INTERVALS, LIMITS } from './constants'
import type { BackupArchivePeriod, BackupSchedule } from './types'

export function backupIntervalMs(schedule: BackupSchedule, anchor: number): number {
  if (schedule !== 'monthly' && schedule !== 'yearly') return BACKUP_INTERVALS[schedule] ?? 0
  const date = new Date(anchor)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + (schedule === 'monthly' ? 1 : 12))
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, lastDay))
  return date.getTime() - anchor
}

export function backupArchivePeriodStart(period: BackupArchivePeriod, now: Date): number {
  const start = new Date(now)
  start.setUTCHours(0, 0, 0, 0)
  if (period === 'weekly') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7)
  else start.setUTCDate(1)
  if (period === 'yearly') start.setUTCMonth(0)
  return start.getTime()
}

export function backupHistoryLimit(retentionCount: number, requested?: string): number {
  const limit = Number(requested)
  return Number.isInteger(limit) && limit > 0
    ? Math.min(limit, LIMITS.backupRetentionMax)
    : retentionCount || LIMITS.backupRunsVisible
}
