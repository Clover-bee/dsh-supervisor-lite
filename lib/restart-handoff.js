/**
 * Bounded, profile-local handoff and evidence helpers for opt-in restart
 * coordination.
 *
 * The watchdog never reads this file. It only emits JSONL/state evidence with
 * the same runId. The new Host validates that evidence before it wakes the
 * canonical supervisor. No user paths, credentials, or arbitrary fields are
 * accepted from model arguments.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { stateDir } from './store.js'

export const RESTART_HANDOFF_VERSION = 1
export const RESTART_HANDOFF_FILE = 'restart-handoff.json'
export const RESTART_HANDOFF_LAST_FILE = 'restart-handoff.last.json'
export const RESTART_HANDOFF_QUARANTINE_FILE = 'restart-handoff.quarantine.json'
export const RESTART_HANDOFF_CANCEL_SUFFIX = '.cancel'
export const RESTART_REQUEST_ID_PREFIX = 'dsh-restart-wake:'
export const RESTART_SOURCE_KIND = 'supervisor-restart'
export const RESTART_SOURCE_FORM = 'notice'
export const RESTART_SOURCE_SUMMARY = 'Planned DSH restart completed'
export const RESTART_WAKE_PREFIX = '[Supervisor restart]'
export const MAX_RESTART_REASON = 240
export const MAX_RESTART_NOTE = 1000
export const MAX_RESTART_HANDOFF_BYTES = 16 * 1024

export const RESTART_HANDOFF_PHASES = Object.freeze([
  'prepared', 'armed', 'claimed', 'delivered', 'skipped', 'cancelled', 'expired', 'failed',
])
export const RESTART_TERMINAL_PHASES = new Set(['delivered', 'skipped', 'cancelled', 'expired', 'failed'])
export const RESTART_ACTIVE_PHASES = new Set(['prepared', 'armed', 'claimed'])

const HANDOFF_KEYS = new Set([
  'version', 'runId', 'requestId', 'phase',
  'targetSessionId', 'sourceBootId', 'sourceHostPid', 'sourceMainPid', 'sourceMainStartFileTimeUtc',
  'createdAt', 'updatedAt', 'waitExpiresAt', 'expiresAt', 'reason', 'note',
  'armedAt', 'watchdogPid', 'watchdogReadyAt', 'watchdogTransport', 'waitTimeoutSeconds', 'relaunchNewPid',
  'claimedAt', 'claimedByBootId', 'wakeAttempts', 'deliveredAt', 'deliveryMethod',
  'skippedAt', 'skipReasonCode', 'failedAt', 'failureCode', 'cancelledAt', 'cancelReasonCode', 'expiredAt',
])
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BOOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,95}$/
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f]/g
const MULTILINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const BOOT_SYMBOL = Symbol.for('dsh-supervisor-lite.restart.boot.v1')

/** Error whose code/message are safe to return to the model (never include input values). */
export class RestartCoordinatorError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RestartCoordinatorError'
    this.code = code
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanForDisplay(value, max = 40) {
  return String(value).replace(/[^\w.-]/g, '?').slice(0, max)
}

function cleanSingleLine(value, max) {
  return String(value).replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanMultiline(value, max) {
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL, '')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max)
}

/** Reject obvious credential material instead of storing or waking with it. */
export function containsCredentialLikeText(value) {
  const text = String(value ?? '')
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text)
    || /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/.test(text)
    || /(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|bearer|authorization)\s*[:=]\s*\S{4,}/i.test(text)
}

function normalizeText(value, field, max, multiline) {
  if (typeof value !== 'string') {
    throw new RestartCoordinatorError('invalid-arguments', `${field} must be a string.`)
  }
  const cleaned = multiline ? cleanMultiline(value, max + 1) : cleanSingleLine(value, max + 1)
  if (cleaned === '') {
    throw new RestartCoordinatorError('invalid-arguments', `${field} must not be empty.`)
  }
  if (cleaned.length > max) {
    throw new RestartCoordinatorError('invalid-arguments', `${field} must be at most ${max} characters.`)
  }
  if (containsCredentialLikeText(cleaned)) {
    throw new RestartCoordinatorError(
      'secret-rejected',
      `${field} appears to contain credential material. Remove passwords, tokens, keys, or secrets and retry.`,
    )
  }
  return cleaned
}

/**
 * Strict argument whitelist for supervisor_request_restart. There is no
 * command, executable, path, script, launch argument, timeout override, or
 * target field: all of those are fixed by the Host package.
 */
export function normalizeRestartRequest(args) {
  if (!isPlainObject(args)) {
    throw new RestartCoordinatorError(
      'invalid-arguments',
      'supervisor_request_restart expects exactly one object with a reason and an optional note.',
    )
  }
  const allowed = new Set(['reason', 'note'])
  const unexpected = Object.keys(args).filter(key => !allowed.has(key))
  if (unexpected.length > 0) {
    throw new RestartCoordinatorError(
      'invalid-arguments',
      `Unsupported field(s): ${unexpected.map(key => cleanForDisplay(key)).join(', ')}. Only reason and optional note are accepted; commands, paths, and launch arguments are never accepted.`,
    )
  }
  if (!Object.prototype.hasOwnProperty.call(args, 'reason')) {
    throw new RestartCoordinatorError('invalid-arguments', 'reason is required and must be a short plain-text explanation.')
  }
  const reason = normalizeText(args.reason, 'reason', MAX_RESTART_REASON, false)
  let note = ''
  if (args.note !== undefined) {
    note = normalizeText(args.note, 'note', MAX_RESTART_NOTE, true)
  }
  return { reason, note }
}

/** supervisor_cancel_restart is intentionally argument-free. */
export function normalizeCancelRequest(args) {
  if (args === undefined || args === null) return {}
  if (!isPlainObject(args)) {
    throw new RestartCoordinatorError('invalid-arguments', 'supervisor_cancel_restart accepts no arguments.')
  }
  const keys = Object.keys(args)
  if (keys.length > 0) {
    throw new RestartCoordinatorError(
      'invalid-arguments',
      `supervisor_cancel_restart accepts no arguments (received: ${keys.map(key => cleanForDisplay(key)).join(', ')}).`,
    )
  }
  return {}
}

export function currentBootIdentity() {
  const hostPid = process.pid
  const existing = globalThis[BOOT_SYMBOL]
  if (existing && existing.hostPid === hostPid && typeof existing.bootId === 'string') return existing
  const identity = Object.freeze({ bootId: randomUUID(), hostPid, startedAt: Date.now() })
  globalThis[BOOT_SYMBOL] = identity
  return identity
}

/** Test seam. */
export function resetBootIdentityForTests() {
  try { delete globalThis[BOOT_SYMBOL] } catch {}
}

/** Test seam: make currentBootIdentity return a fixed value. */
export function setBootIdentityForTests(identity) {
  if (identity === null || identity === undefined) { resetBootIdentityForTests(); return }
  globalThis[BOOT_SYMBOL] = Object.freeze({
    bootId: String(identity.bootId),
    hostPid: Number(identity.hostPid),
    startedAt: Number(identity.startedAt ?? Date.now()),
  })
}

export function restartHandoffFile(dir = stateDir()) {
  return path.join(dir, RESTART_HANDOFF_FILE)
}

export function restartHandoffLastFile(dir = stateDir()) {
  return path.join(dir, RESTART_HANDOFF_LAST_FILE)
}

export function restartHandoffQuarantineFile(dir = stateDir()) {
  return path.join(dir, RESTART_HANDOFF_QUARANTINE_FILE)
}

export function requestIdForRun(runId) {
  return `${RESTART_REQUEST_ID_PREFIX}${runId}`
}

export function cancelFileForRun(runId, dir = stateDir()) {
  if (!RUN_ID_PATTERN.test(String(runId ?? ''))) {
    throw new RestartCoordinatorError('handoff-invalid', 'Restart run identity is invalid.')
  }
  return path.join(dir, `restart-handoff-${runId}${RESTART_HANDOFF_CANCEL_SUFFIX}`)
}

/** Stable UUID-shaped message id derived from the run's stable request id. */
export function wakeMessageIdForRun(runId) {
  const bytes = createHash('sha256').update(requestIdForRun(runId)).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function optionalCode(value, field) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !CODE_PATTERN.test(value)) {
    throw new RestartCoordinatorError('handoff-invalid', `${field} is invalid.`)
  }
  return value
}

function optionalInt(value, field, min, max) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RestartCoordinatorError('handoff-invalid', `${field} is invalid.`)
  }
  return value
}

/** Validate a handoff read from disk; unknown or dangerous fields are rejected. */
export function validateHandoff(raw) {
  if (!isPlainObject(raw)) throw new RestartCoordinatorError('handoff-invalid', 'Handoff must be an object.')
  for (const key of Object.keys(raw)) {
    if (!HANDOFF_KEYS.has(key)) throw new RestartCoordinatorError('handoff-invalid', 'Handoff contains an unknown field.')
  }
  if (raw.version !== RESTART_HANDOFF_VERSION) throw new RestartCoordinatorError('handoff-invalid', 'Unsupported handoff version.')
  if (!RUN_ID_PATTERN.test(String(raw.runId ?? ''))) throw new RestartCoordinatorError('handoff-invalid', 'Handoff runId is invalid.')
  if (raw.requestId !== requestIdForRun(raw.runId)) throw new RestartCoordinatorError('handoff-invalid', 'Handoff requestId does not match its runId.')
  if (!RESTART_HANDOFF_PHASES.includes(raw.phase)) throw new RestartCoordinatorError('handoff-invalid', 'Handoff phase is invalid.')
  for (const [field, pattern] of [['targetSessionId', SESSION_ID_PATTERN], ['sourceBootId', BOOT_ID_PATTERN]]) {
    if (typeof raw[field] !== 'string' || !pattern.test(raw[field])) {
      throw new RestartCoordinatorError('handoff-invalid', `Handoff ${field} is invalid.`)
    }
  }
  for (const field of ['sourceHostPid', 'sourceMainPid']) {
    if (!Number.isSafeInteger(raw[field]) || raw[field] <= 0 || raw[field] > 2147483647) {
      throw new RestartCoordinatorError('handoff-invalid', `Handoff ${field} is invalid.`)
    }
  }
  if (typeof raw.sourceMainStartFileTimeUtc !== 'string' || !/^\d{1,24}$/.test(raw.sourceMainStartFileTimeUtc)) {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff main start time is invalid.')
  }
  for (const field of ['createdAt', 'updatedAt', 'waitExpiresAt', 'expiresAt']) {
    if (!Number.isSafeInteger(raw[field]) || raw[field] <= 0) {
      throw new RestartCoordinatorError('handoff-invalid', `Handoff ${field} is invalid.`)
    }
  }
  if (!(raw.createdAt <= raw.updatedAt && raw.waitExpiresAt > raw.createdAt && raw.expiresAt >= raw.waitExpiresAt)) {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff timestamps are inconsistent.')
  }
  const reason = normalizeText(raw.reason, 'reason', MAX_RESTART_REASON, false)
  if (reason !== raw.reason) throw new RestartCoordinatorError('handoff-invalid', 'Handoff reason is not normalized.')
  let note = ''
  if (raw.note !== '') note = normalizeText(raw.note, 'note', MAX_RESTART_NOTE, true)
  if (note !== raw.note) throw new RestartCoordinatorError('handoff-invalid', 'Handoff note is not normalized.')
  optionalInt(raw.watchdogPid, 'watchdogPid', 1, 2147483647)
  optionalInt(raw.wakeAttempts, 'wakeAttempts', 0, 3)
  optionalInt(raw.waitTimeoutSeconds, 'waitTimeoutSeconds', 1, 86400)
  optionalInt(raw.relaunchNewPid, 'relaunchNewPid', 1, 2147483647)
  for (const field of ['armedAt', 'watchdogReadyAt', 'claimedAt', 'deliveredAt', 'skippedAt', 'failedAt', 'cancelledAt', 'expiredAt']) {
    optionalInt(raw[field], field, 0, Number.MAX_SAFE_INTEGER)
  }
  if (raw.watchdogTransport !== undefined && !['Breakaway', 'Wmi'].includes(raw.watchdogTransport)) {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff watchdog transport is invalid.')
  }
  if (raw.claimedByBootId !== undefined && (typeof raw.claimedByBootId !== 'string' || !BOOT_ID_PATTERN.test(raw.claimedByBootId))) {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff claim ownership is invalid.')
  }
  if (raw.deliveryMethod !== undefined && !['notification', 'prompt-fallback', 'already-delivered'].includes(raw.deliveryMethod)) {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff delivery method is invalid.')
  }
  for (const field of ['skipReasonCode', 'failureCode', 'cancelReasonCode']) optionalCode(raw[field], field)
  return raw
}

function atomicWriteJson(file, value, maxBytes = MAX_RESTART_HANDOFF_BYTES) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) throw new RestartCoordinatorError('handoff-too-large', 'Handoff exceeds its bounded size.')
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(temp) } catch {}
    throw error
  }
}

export function writeHandoff(dir, handoff) {
  const normalized = validateHandoff({
    ...handoff,
    version: RESTART_HANDOFF_VERSION,
    requestId: requestIdForRun(handoff.runId),
  })
  atomicWriteJson(restartHandoffFile(dir), normalized)
  return normalized
}

export function readHandoffFile(file) {
  if (!fs.existsSync(file)) return { exists: false, handoff: null }
  let text
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_RESTART_HANDOFF_BYTES) {
      throw new RestartCoordinatorError('handoff-invalid', 'Handoff size is invalid.')
    }
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error instanceof RestartCoordinatorError) throw error
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff could not be read.')
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    throw new RestartCoordinatorError('handoff-invalid', 'Handoff is not valid JSON.')
  }
  return { exists: true, handoff: validateHandoff(parsed) }
}

export function readActiveHandoff(dir) {
  return readHandoffFile(restartHandoffFile(dir))
}

export function archiveHandoff(dir, handoff) {
  validateHandoff(handoff)
  atomicWriteJson(restartHandoffLastFile(dir), handoff)
  try { fs.unlinkSync(restartHandoffFile(dir)) } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

export function quarantineHandoff(dir) {
  const active = restartHandoffFile(dir)
  if (!fs.existsSync(active)) return false
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.renameSync(active, restartHandoffQuarantineFile(dir))
    return true
  } catch {
    return false
  }
}

/** Durable cancellation marker; never removed while a watchdog might observe it. */
export function writeCancelMarker(dir, runId) {
  const file = cancelFileForRun(runId, dir)
  fs.mkdirSync(dir, { recursive: true })
  let fd
  try {
    fd = fs.openSync(file, 'a', 0o600)
    fs.writeSync(fd, `${JSON.stringify({ runId, requestedAt: Date.now() })}\n`, null, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
  return file
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Flush state, inbox, and both delivery ledgers (plus their .bak siblings when
 * present) to disk before arming. Returns the fixed base names that failed.
 */
export function fsyncDataFiles(dir, names = null) {
  const fixed = names ?? [
    'state.json', 'state.json.bak',
    'inbox.json', 'inbox.json.bak',
    'report-deliveries.json', 'report-deliveries.json.bak',
    'message-deliveries.json', 'message-deliveries.json.bak',
  ]
  const synced = []
  const failed = []
  for (const name of fixed) {
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) continue
    let fd
    try {
      // Windows FlushFileBuffers requires a writable handle; a read-only
      // handle fails with EPERM even when the file itself is healthy.
      fd = fs.openSync(file, 'r+')
      fs.fsyncSync(fd)
      synced.push(name)
    } catch {
      failed.push(name)
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    }
  }
  return { synced, failed }
}

/** Read a bounded tail of watchdog.jsonl and parse complete JSONL records. */
export function readWatchdogEvents(file, maxBytes = 256 * 1024) {
  if (!fs.existsSync(file)) return { exists: false, events: [], bytes: 0 }
  let stat
  try { stat = fs.statSync(file) } catch { return { exists: false, events: [], bytes: 0 } }
  if (!stat.isFile()) return { exists: false, events: [], bytes: 0 }
  const start = Math.max(0, stat.size - Math.max(1024, maxBytes))
  let fd
  let buffer
  try {
    fd = fs.openSync(file, 'r')
    buffer = Buffer.alloc(stat.size - start)
    fs.readSync(fd, buffer, 0, buffer.length, start)
  } catch {
    return { exists: true, events: [], bytes: 0 }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
  let text = buffer.toString('utf8')
  if (start > 0) {
    const newline = text.indexOf('\n')
    if (newline >= 0) text = text.slice(newline + 1)
  }
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const value = JSON.parse(line)
      if (isPlainObject(value)) events.push(value)
    } catch {}
  }
  return { exists: true, events, bytes: buffer.length }
}

/** Find the newest relaunch_verified evidence matching this exact run/Host pair. */
export function findVerifiedEvidence(events, handoff, newMainPid) {
  let found = null
  for (const event of events) {
    if (!isPlainObject(event) || event.event !== 'relaunch_verified') continue
    if (event.runId !== handoff.runId) continue
    if (event.mainPid !== handoff.sourceMainPid) continue
    if (event.newPid !== newMainPid) continue
    if (handoff.watchdogPid !== undefined && event.pid !== handoff.watchdogPid) continue
    if (typeof event.utc === 'string') {
      const timestamp = Date.parse(event.utc)
      if (Number.isFinite(timestamp) && timestamp < handoff.createdAt - 5000) continue
    }
    found = event
  }
  return found
}

/** Find a watchdog lifecycle event (ready/rejection) for the given run. */
export function findWatchdogEvent(events, runId, watchdogPid, names) {
  const wanted = new Set(Array.isArray(names) ? names : [names])
  let found = null
  for (const event of events) {
    if (!isPlainObject(event)) continue
    if (event.runId !== runId) continue
    if (watchdogPid !== undefined && event.pid !== watchdogPid) continue
    if (wanted.has(event.event)) found = event
  }
  return found
}

export function safeErrorCode(error) {
  const raw = error?.code || error?.name || 'error'
  return typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(raw) ? raw.toLowerCase() : 'error'
}
