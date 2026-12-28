/**
 * Bounded local inbox for raw supervisor_report payloads.
 *
 * Stored next to the profile state as its own compact JSON file so reports do
 * not inflate (or get rewritten with) every state save. Callers mutate the
 * inbox only while holding the shared store state lock; readers use this
 * read-only cache, invalidated by file mtime/size across processes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { stateDir } from './store.js'

export const MAX_INBOX_REPORTS = 100
export const MAX_INBOX_REPORT_CHARS = 8000
export const MAX_INBOX_BYTES = 512 * 1024
export const REPORTS_PAGE_DEFAULT = 0
export const REPORTS_PAGE_MAX = 20
export const REPORT_LIST_DISPLAY_CHARS = 1200

export function inboxFile() {
  return path.join(stateDir(), 'inbox.json')
}

export function emptyInbox() {
  return {
    version: 1,
    updatedAt: 0,
    reports: [],
    evictedCount: 0,
    lastEvictedAt: null,
    lastEvictionReason: null,
  }
}

function normalizeInbox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyInbox()
  const inbox = emptyInbox()
  inbox.version = 1
  inbox.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0
  inbox.evictedCount = Number.isInteger(raw.evictedCount) && raw.evictedCount >= 0 ? raw.evictedCount : 0
  inbox.lastEvictedAt = Number.isFinite(Number(raw.lastEvictedAt)) && Number(raw.lastEvictedAt) > 0 ? Number(raw.lastEvictedAt) : null
  inbox.lastEvictionReason = typeof raw.lastEvictionReason === 'string' ? raw.lastEvictionReason : null
  if (Array.isArray(raw.reports)) {
    for (const item of raw.reports) {
      if (!item || typeof item !== 'object' || typeof item.reportId !== 'string' || item.reportId.trim() === '') continue
      const createdAt = Number(item.createdAt)
      if (!Number.isFinite(createdAt) || createdAt <= 0) continue
      const text = typeof item.text === 'string' ? item.text : ''
      inbox.reports.push({
        reportId: item.reportId,
        createdAt,
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
        sessionTitle: typeof item.sessionTitle === 'string' ? item.sessionTitle : '',
        text,
        originalChars: Number.isInteger(item.originalChars) && item.originalChars >= text.length ? item.originalChars : text.length,
        truncated: item.truncated === true,
      })
    }
  }
  return inbox
}

function parseInboxFile(file) {
  try {
    if (!fs.existsSync(file)) return null
    return normalizeInbox(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

let inboxCache = null

/** Test/restart seam: drop the read cache without touching disk. */
export function resetInboxCache() {
  inboxCache = null
}

/**
 * Read the inbox without mutating it. The returned object is shared with the
 * in-process cache: callers MUST treat it as read-only.
 */
export function loadInbox() {
  const file = inboxFile()
  let stat = null
  try { stat = fs.statSync(file) } catch {}
  if (stat && inboxCache && inboxCache.file === file
    && inboxCache.mtimeMs === stat.mtimeMs && inboxCache.size === stat.size) {
    return inboxCache.data
  }
  if (!stat && inboxCache && inboxCache.file === file && !inboxCache.exists) return inboxCache.data
  let data = stat ? parseInboxFile(file) : null
  if (!data) data = parseInboxFile(`${file}.bak`)
  if (!data) data = emptyInbox()
  inboxCache = {
    file,
    exists: Boolean(stat),
    mtimeMs: stat?.mtimeMs ?? 0,
    size: stat?.size ?? 0,
    data,
  }
  return data
}

function cloneInbox(inbox) {
  return JSON.parse(JSON.stringify(normalizeInbox(inbox)))
}

function writeInboxFile(inbox) {
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = inboxFile()
  const json = JSON.stringify(inbox)
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    fs.writeFileSync(fd, json, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  try {
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`) } catch {}
    }
  } catch {}
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.writeFileSync(file, json, 'utf8')
    } finally {
      try { fs.unlinkSync(tmp) } catch {}
    }
    if (error?.code && !['EPERM', 'EEXIST', 'EBUSY', 'EACCES'].includes(error.code)) throw error
  }
  let stat = null
  try { stat = fs.statSync(file) } catch {}
  inboxCache = {
    file,
    exists: Boolean(stat),
    mtimeMs: stat?.mtimeMs ?? 0,
    size: stat?.size ?? json.length,
    data: inbox,
  }
}

export function inboxReportStatus(report, state) {
  const raw = state?.sessions?.[String(report?.sessionId ?? '')]?.handoff?.updatedAt
  const handoffUpdatedAt = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null
  const createdAt = Number(report?.createdAt)
  const processed = handoffUpdatedAt !== null && Number.isFinite(createdAt) && handoffUpdatedAt >= createdAt
  return { status: processed ? 'processed' : 'unprocessed', processed, handoffUpdatedAt }
}

function annotateReports(inbox, state) {
  return inbox.reports.map(report => {
    const info = inboxReportStatus(report, state)
    return {
      reportId: report.reportId,
      sessionId: report.sessionId,
      sessionTitle: report.sessionTitle,
      createdAt: report.createdAt,
      status: info.status,
      handoffUpdatedAt: info.handoffUpdatedAt,
      text: report.text,
      originalChars: report.originalChars,
      truncated: report.truncated,
    }
  })
}

export function inboxSummary(inbox, state) {
  const reports = annotateReports(inbox, state)
  const unprocessedCount = reports.filter(item => item.status === 'unprocessed').length
  return {
    total: reports.length,
    unprocessedCount,
    processedCount: reports.length - unprocessedCount,
    evictedCount: inbox.evictedCount,
    lastEvictedAt: inbox.lastEvictedAt,
    lastEvictionReason: inbox.lastEvictionReason,
    truncatedCount: reports.filter(item => item.truncated).length,
  }
}

export function listInboxReports(inbox, state, { limit = 0, offset = 0, reportId = null } = {}) {
  const summary = inboxSummary(inbox, state)
  const annotated = annotateReports(inbox, state)
    .sort((a, b) => b.createdAt - a.createdAt || String(b.reportId).localeCompare(String(a.reportId)))
  if (reportId !== null && reportId !== undefined) {
    const found = annotated.filter(item => item.reportId === reportId)
    return {
      ...summary,
      items: found.slice(0, 1),
      offset: 0,
      limit: 1,
      hasMore: false,
      reportId,
      matched: found.length,
    }
  }
  const items = annotated.slice(offset, offset + limit)
  return {
    ...summary,
    items,
    offset,
    limit,
    hasMore: offset + items.length < annotated.length,
  }
}

function clipReport(text) {
  const original = String(text ?? '')
  if (original.length <= MAX_INBOX_REPORT_CHARS) {
    return { text: original, originalChars: original.length, truncated: false }
  }
  return {
    text: `${original.slice(0, MAX_INBOX_REPORT_CHARS)}\n… (report too long; kept the first ${MAX_INBOX_REPORT_CHARS} of ${original.length} characters)`,
    originalChars: original.length,
    truncated: true,
  }
}

function trimInbox(inbox, state, now) {
  const countBytes = () => Buffer.byteLength(JSON.stringify(inbox), 'utf8')
  let evicted = 0
  while (inbox.reports.length > MAX_INBOX_REPORTS || countBytes() > MAX_INBOX_BYTES) {
    if (inbox.reports.length <= 1) break
    const annotated = inbox.reports.map(report => ({ report, info: inboxReportStatus(report, state) }))
    const reason = inbox.reports.length > MAX_INBOX_REPORTS ? 'count' : 'bytes'
    let victimIndex = -1
    // Preserve recent unprocessed reports: evict the oldest processed report
    // first, otherwise the oldest report overall (never the newest alone).
    for (let index = 0; index < annotated.length; index++) {
      if (!annotated[index].info.processed) continue
      if (victimIndex < 0 || annotated[index].report.createdAt < annotated[victimIndex].report.createdAt) victimIndex = index
    }
    if (victimIndex < 0) {
      for (let index = 0; index < annotated.length; index++) {
        if (victimIndex < 0 || annotated[index].report.createdAt < annotated[victimIndex].report.createdAt) victimIndex = index
      }
    }
    if (victimIndex < 0) break
    inbox.reports.splice(victimIndex, 1)
    inbox.evictedCount = (Number.isInteger(inbox.evictedCount) ? inbox.evictedCount : 0) + 1
    inbox.lastEvictedAt = now
    inbox.lastEvictionReason = reason
    evicted++
  }
  return evicted
}

/**
 * Append one report. MUST be called while the shared state lock is held (the
 * core report handler already runs under it), so state and inbox report order
 * stay serialized across processes.
 */
export function appendInboxReport(state, { sessionId, sessionTitle, text, now = Date.now(), reportId = null } = {}) {
  // The state lock serializes writers, but another process may have updated
  // inbox.json before we acquired it. Force a fresh stat/read before cloning.
  resetInboxCache()
  const inbox = cloneInbox(loadInbox())
  const requestedId = typeof reportId === 'string' ? reportId.trim() : ''
  if (requestedId !== '') {
    const existing = inbox.reports.find(item => item.reportId === requestedId)
    if (existing) return { report: existing, evicted: 0, duplicate: true }
  }
  const clipped = clipReport(text)
  const report = {
    reportId: requestedId !== '' ? requestedId : `report-${randomUUID()}`,
    createdAt: now,
    sessionId: String(sessionId ?? ''),
    sessionTitle: String(sessionTitle ?? ''),
    ...clipped,
  }
  inbox.reports.push(report)
  const evicted = trimInbox(inbox, state, now)
  inbox.updatedAt = now
  writeInboxFile(inbox)
  return { report, evicted, duplicate: false }
}
