/**
 * Controlled idle-force go/abort protocol.
 *
 * Kept in its own module so the coordinator can import force-protocol helpers
 * without changing shared runtime exports. The Host writes these files; only the external watchdog reads
 * them. They carry fixed identifiers/timestamps only, never reason/note text.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { RestartCoordinatorError, isPlainObject, requestIdForRun } from './restart-handoff.js'
import { stateDir } from './store.js'

export const RESTART_FORCE_GO_VERSION = 1
export const MAX_RESTART_FORCE_GO_BYTES = 4096
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Per-run one-time go signal for controlled idle-force (owned by the Host). */
export function forceGoFileForRun(runId, dir = stateDir()) {
  if (!RUN_ID_PATTERN.test(String(runId ?? ''))) {
    throw new RestartCoordinatorError('handoff-invalid', 'Restart run identity is invalid.')
  }
  return path.join(dir, `restart-force-${runId}.go`)
}

/** Per-run abort marker: cancels only controlled force, keeping the wait-only fallback. */
export function forceAbortFileForRun(runId, dir = stateDir()) {
  if (!RUN_ID_PATTERN.test(String(runId ?? ''))) {
    throw new RestartCoordinatorError('handoff-invalid', 'Restart run identity is invalid.')
  }
  return path.join(dir, `restart-force-${runId}.abort`)
}

/** Validate the strictly bounded go signal consumed only by the external watchdog. */
export function validateForceGo(raw) {
  if (!isPlainObject(raw)) throw new RestartCoordinatorError('force-go-invalid', 'Force go signal must be an object.')
  const allowed = new Set(['version', 'runId', 'requestId', 'mainPid', 'mainStartFileTimeUtc', 'sourceHostPid', 'createdAt', 'notBefore', 'expiresAt'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new RestartCoordinatorError('force-go-invalid', 'Force go signal contains an unknown field.')
  }
  if (raw.version !== RESTART_FORCE_GO_VERSION) throw new RestartCoordinatorError('force-go-invalid', 'Force go signal version is invalid.')
  if (!RUN_ID_PATTERN.test(String(raw.runId ?? ''))) throw new RestartCoordinatorError('force-go-invalid', 'Force go runId is invalid.')
  if (raw.requestId !== requestIdForRun(raw.runId)) throw new RestartCoordinatorError('force-go-invalid', 'Force go requestId does not match its runId.')
  if (!Number.isSafeInteger(raw.mainPid) || raw.mainPid <= 0 || raw.mainPid > 2147483647) {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go mainPid is invalid.')
  }
  if (typeof raw.mainStartFileTimeUtc !== 'string' || !/^\d{1,24}$/.test(raw.mainStartFileTimeUtc)) {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go main start time is invalid.')
  }
  if (raw.sourceHostPid !== undefined && (!Number.isSafeInteger(raw.sourceHostPid) || raw.sourceHostPid <= 0 || raw.sourceHostPid > 2147483647)) {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go host pid is invalid.')
  }
  for (const field of ['createdAt', 'notBefore', 'expiresAt']) {
    if (!Number.isSafeInteger(raw[field]) || raw[field] <= 0) {
      throw new RestartCoordinatorError('force-go-invalid', `Force go ${field} is invalid.`)
    }
  }
  if (!(raw.createdAt <= raw.notBefore && raw.notBefore < raw.expiresAt)) {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go timestamps are inconsistent.')
  }
  return raw
}

function atomicWriteJson(file, value, maxBytes) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go signal exceeds its bounded size.')
  }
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

/** Atomic durable one-time go signal for the controlled-force watchdog. */
export function writeForceGoSignal(dir, signal) {
  const normalized = validateForceGo({
    ...signal,
    version: RESTART_FORCE_GO_VERSION,
    requestId: requestIdForRun(signal.runId),
  })
  atomicWriteJson(forceGoFileForRun(normalized.runId, dir), normalized, MAX_RESTART_FORCE_GO_BYTES)
  return normalized
}

export function readForceGoFile(file) {
  if (!fs.existsSync(file)) return null
  let text
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_RESTART_FORCE_GO_BYTES) {
      throw new RestartCoordinatorError('force-go-invalid', 'Force go signal size is invalid.')
    }
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error instanceof RestartCoordinatorError) throw error
    throw new RestartCoordinatorError('force-go-invalid', 'Force go signal could not be read.')
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    throw new RestartCoordinatorError('force-go-invalid', 'Force go signal is not valid JSON.')
  }
  return validateForceGo(parsed)
}

/** Durable abort marker; it disables only controlled force, not the wait-only fallback. */
export function writeForceAbortMarker(dir, runId) {
  const file = forceAbortFileForRun(runId, dir)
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

export function removeForceGoSignal(dir, runId) {
  try {
    fs.rmSync(forceGoFileForRun(runId, dir), { force: true })
    return true
  } catch {
    return false
  }
}
