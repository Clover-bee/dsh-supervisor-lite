/**
 * Bounded, local diagnostics for unreliable-side-effect paths.
 *
 * The Host has no durable stdout log, so guard/window warnings, state-lock
 * retries and notification fallbacks previously vanished after the process
 * ended. This module writes a small JSONL journal in the profile-scoped state
 * directory. Records contain only timestamps, event names, status/codes and
 * small numeric or short identifier fields. Message bodies, prompts, notes,
 * credentials and arbitrary error messages must never be passed here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { stateDir } from './store.js'

export const DIAGNOSTICS_FILE = 'diagnostics.jsonl'
export const MAX_DIAGNOSTIC_BYTES = 256 * 1024
export const MAX_DIAGNOSTIC_LINES = 2000
const MAX_STRING = 180
const MAX_FIELDS = 24
const SAFE_EVENT = /^[a-z][a-z0-9_.-]{1,80}$/
const SAFE_LEVEL = new Set(['info', 'warn', 'error'])
const DENIED_KEY = /^(?:token|access_?token|refresh_?token|api_?key|secret|password|passwd|authorization|cookie|credentials?|content|text|body|message|prompt|args|arguments|tool_?input|input|output|summary|handoff|note|notes|stack|reason_?text)$/i
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/

export function diagnosticsFile(dir = stateDir()) {
  return path.join(dir, DIAGNOSTICS_FILE)
}

function cleanString(value) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_STRING)
}

function safeFields(fields) {
  const out = {}
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return out
  let count = 0
  for (const [key, value] of Object.entries(fields)) {
    if (count >= MAX_FIELDS) break
    if (!SAFE_KEY.test(key) || DENIED_KEY.test(key)) continue
    if (value === null || typeof value === 'boolean') {
      out[key] = value
      count++
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        out[key] = value
        count++
      }
    } else if (typeof value === 'string') {
      out[key] = cleanString(value)
      count++
    }
  }
  return out
}

/** Build one sanitized diagnostic record. */
export function diagnosticRecord(event, fields = {}, level = 'info') {
  const safeEvent = SAFE_EVENT.test(String(event)) ? String(event) : 'diagnostic.invalid_event'
  const safeLevel = SAFE_LEVEL.has(level) ? level : 'info'
  return {
    at: new Date().toISOString(),
    level: safeLevel,
    event: safeEvent,
    ...safeFields(fields),
  }
}

function rotateIfNeeded(file, nextBytes, options) {
  if (!fs.existsSync(file)) return
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : MAX_DIAGNOSTIC_BYTES
  const maxLines = Number.isFinite(options.maxLines) && options.maxLines > 0
    ? Math.floor(options.maxLines)
    : MAX_DIAGNOSTIC_LINES
  let old
  try { old = fs.readFileSync(file) } catch { return }
  if (old.length + nextBytes <= maxBytes) {
    let lines = 0
    for (const byte of old) if (byte === 10) lines++
    if (lines + 1 <= maxLines) return
  }
  const backup = `${file}.bak`
  try {
    fs.rmSync(backup, { force: true })
    fs.renameSync(file, backup)
  } catch {
    try {
      fs.copyFileSync(file, backup)
      fs.writeFileSync(file, '', 'utf8')
    } catch {}
  }
}

/**
 * Append one bounded diagnostic line. Never throws into the caller's business
 * path. Rotation keeps the current file and one `.bak`, each within the
 * configured byte/line limits.
 */
export function recordDiagnostic(event, fields = {}, options = {}) {
  try {
    const dir = options.dir || stateDir()
    fs.mkdirSync(dir, { recursive: true })
    const record = diagnosticRecord(event, fields, options.level)
    const line = `${JSON.stringify(record)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    if (bytes > MAX_DIAGNOSTIC_BYTES) return false
    const file = diagnosticsFile(dir)
    rotateIfNeeded(file, bytes, options)
    const fd = fs.openSync(file, 'a')
    try {
      fs.writeSync(fd, line, null, 'utf8')
      try { fs.fsyncSync(fd) } catch {}
    } finally {
      try { fs.closeSync(fd) } catch {}
    }
    return true
  } catch {
    return false
  }
}

function parseLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter(line => line.trim() !== '')
    .map(line => {
      try {
        const record = JSON.parse(line)
        if (!record || typeof record !== 'object' || Array.isArray(record)) return null
        return {
          at: typeof record.at === 'string' ? record.at : '',
          level: SAFE_LEVEL.has(record.level) ? record.level : 'info',
          event: SAFE_EVENT.test(String(record.event)) ? record.event : 'diagnostic.invalid_event',
          ...safeFields(record),
        }
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

/** Read a compact summary; main is used when present, `.bak` only as fallback. */
export function readDiagnosticsSummary(options = {}) {
  const dir = options.dir || stateDir()
  const file = diagnosticsFile(dir)
  const backup = `${file}.bak`
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 30
  let source = null
  let text = ''
  let bytes = 0
  for (const candidate of [file, backup]) {
    try {
      if (!fs.existsSync(candidate)) continue
      const raw = fs.readFileSync(candidate, 'utf8')
      if (raw.trim() === '') continue
      const parsed = parseLines(raw)
      if (parsed.length === 0) continue
      source = candidate
      text = raw
      bytes = Buffer.byteLength(raw, 'utf8')
      break
    } catch {}
  }
  const entries = source ? parseLines(text) : []
  const byLevel = {}
  const byEvent = {}
  for (const entry of entries) {
    byLevel[entry.level] = (byLevel[entry.level] ?? 0) + 1
    byEvent[entry.event] = (byEvent[entry.event] ?? 0) + 1
  }
  return {
    available: entries.length > 0,
    path: file,
    rotated: fs.existsSync(backup),
    bytes,
    lines: entries.length,
    byLevel,
    byEvent,
    recent: entries.slice(-limit),
  }
}
