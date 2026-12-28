/**
 * Read-only memory reminder for managed workers.
 *
 * A reminder is derived, never stored: a worker with a valid `lastReportAt`
 * but no handoff, or a valid handoff.updatedAt strictly older than that report,
 * is waiting for the supervisor to write/refresh its handoff. Calculations are
 * pure; no state, handoff or note is created, updated or removed here.
 */
import { readConfigValue } from './store.js'

export const DEFAULT_HANDOFF_REMINDER = true
const REMINDER_FLAG = Symbol.for('dsh-supervisor-lite.handoffReminder.v1')

export function resolveHandoffReminderSetting(config) {
  const raw = readConfigValue(config?.handoffReminder, DEFAULT_HANDOFF_REMINDER)
  return raw !== false
}

export function setHandoffReminderEnabled(enabled) {
  try {
    globalThis[REMINDER_FLAG] = enabled !== false
  } catch {}
}

export function isHandoffReminderEnabled() {
  try {
    return globalThis[REMINDER_FLAG] !== false
  } catch {
    return DEFAULT_HANDOFF_REMINDER
  }
}

function validTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function displayTitle(summary) {
  if (!summary) return ''
  if (typeof summary.title === 'string' && summary.title.trim() !== '') return summary.title.trim()
  const values = summary.projections?.values
  if (values && typeof values === 'object') {
    if (typeof values.title === 'string' && values.title.trim() !== '') return values.title.trim()
    for (const key of ['sessionTitle', 'displayTitle']) {
      const value = values[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      if (value && typeof value.title === 'string' && value.title.trim() !== '') return value.title.trim()
    }
  }
  return ''
}

/**
 * @returns 'missing' when a report exists without a handoff, 'stale' when a
 * valid handoff.updatedAt is strictly older than lastReportAt, else null.
 * Equal timestamps and invalid/absent timestamps never produce a reminder.
 */
export function handoffReminderReason(record) {
  const reportAt = record?.lastReportAt
  if (!validTimestamp(reportAt)) return null
  const handoff = record?.handoff
  if (handoff === undefined || handoff === null) return 'missing'
  if (typeof handoff !== 'object' || Array.isArray(handoff)) return null
  const updatedAt = handoff.updatedAt
  if (!validTimestamp(updatedAt)) return null
  return reportAt > updatedAt ? 'stale' : null
}

/**
 * Compute reminders for active, managed supervisor workers only.
 * Excludes non-workers, other supervisors' workers, archived sessions,
 * sessions missing from the live native snapshot, and blank shells. When the
 * live snapshot is unavailable no reminders are shown (the catalog already
 * warns that native status is unknown).
 */
export function collectHandoffReminders(state, nativeById, archived, options = {}) {
  const enabled = options.enabled === undefined ? isHandoffReminderEnabled() : options.enabled !== false
  const empty = { enabled, total: 0, items: [] }
  if (!enabled) return empty
  if (options.nativeAvailable === false) return { ...empty, unavailable: true }
  const supervisorId = state?.supervisor?.sessionId
  if (!supervisorId) return empty
  const archivedSet = archived instanceof Set ? archived : new Set(archived ?? [])
  const items = []
  for (const record of Object.values(state.sessions ?? {})) {
    if (!record || typeof record !== 'object') continue
    if (record.kind !== 'worker') continue
    if (String(record.supervisorId ?? '') !== String(supervisorId)) continue
    const id = String(record.sessionId ?? '')
    if (id === '' || id === String(supervisorId)) continue
    if (archivedSet.has(id)) continue
    const summary = typeof nativeById?.get === 'function'
      ? nativeById.get(id)
      : (Array.isArray(nativeById) ? nativeById.find(item => String(item.sessionId) === id) : undefined)
    if (!summary) continue
    if (summary.blank === true) continue
    if (summary.parentSessionId) continue
    if (summary.origin !== undefined && summary.origin !== null) continue
    const reason = handoffReminderReason(record)
    if (reason === null) continue
    const handoff = record.handoff && typeof record.handoff === 'object' ? record.handoff : null
    items.push({
      sessionId: id,
      title: (typeof record.title === 'string' && record.title.trim()) || displayTitle(summary) || id,
      reason,
      lastReportAt: record.lastReportAt,
      handoffUpdatedAt: handoff && validTimestamp(handoff.updatedAt) ? handoff.updatedAt : null,
    })
  }
  items.sort((left, right) => (right.lastReportAt - left.lastReportAt) || left.title.localeCompare(right.title, 'zh'))
  return { enabled: true, total: items.length, items }
}
