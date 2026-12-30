/**
 * Durable sidecar state for the supervisor plugin.
 *
 * The state lives under $DSH_HOME/dsh-supervisor-lite/profiles/<profile>/state.json
 * (or the legacy $DSH_HOME/dsh-supervisor-lite/state.json when no profile key is
 * supplied), never in a task workspace and never in a Session log. Tags and the
 * worker roster are derived metadata; Session transcripts remain the native DSH
 * logs.
 */
import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { normalizeStoredNote } from './note-schema.js'
import { recordDiagnostic } from './diagnostics.js'
import { tooLongMessage } from './validation-errors.js'

export const PRIMARY_TAGS = ['调研', '设计', '实现', '审查', '验证', '文档', '资源', '运维', '其他']
export const SUPERVISOR_TAG = {
  primary: '主管',
  topics: ['任务调度'],
  purpose: '接收用户的意思，展开任务说明，管理各工作区与会话，并汇总回报。',
  fits: ['分配任务', '查找可复用的会话', '接收会话回报'],
  excludes: ['直接执行具体任务'],
}
/**
 * Portable package fallback. Existing deployments keep their own root through
 * the profile's `supervisor-host` config override.
 */
export function defaultWorkspaceRoot(home = homedir()) {
  return path.join(home, 'dsh-workspace')
}
export const DEFAULT_WORKSPACE_ROOT = defaultWorkspaceRoot()
export const DEFAULT_SUPERVISOR_WORKSPACE = '主管'
export const DEFAULT_WORKER_PRESET = 'ptc'
export const MODEL_ROLES = ['supervisor', 'worker']
export const HANDOFF_TAG_SOURCES = ['本人确认', '标题猜测', '待确认']
export const MAX_HANDOFF_SUMMARY = 500
export const MAX_HANDOFF_PENDING = 800
export const MAX_NOTES = 200
export const MAX_NOTE_TEXT = 2000
export const MAX_NOTE_SOURCE = 300
export const MAX_NOTE_TAGS = 5
export const MAX_NOTE_TAG_LENGTH = 32
export const MAX_NOTE_SESSION_ID = 120
export const NOTES_PAGE_DEFAULT = 8
export const NOTES_PAGE_MAX = 50
export const SESSIONS_PAGE_DEFAULT = 60
export const SESSIONS_PAGE_MAX = 100

let runtimeProfile = null

/**
 * Adopt the profile identity supplied by the DSH Host. The real desktop Host
 * does not export DSH_PROFILE/DSH_PROFILE_DIR to its own plugin code, but it
 * does provide `profileContext` ({name, dir, home}) to every Host plugin.
 * Environment variables remain a compatibility fallback for older hosts,
 * tests and standalone loading.
 */
export function setProfileContext(profile) {
  if (!profile || typeof profile !== 'object') {
    runtimeProfile = null
    return
  }
  runtimeProfile = {
    name: typeof profile.name === 'string' ? profile.name.trim() : '',
    dir: typeof profile.dir === 'string' ? profile.dir.trim() : '',
    home: typeof profile.home === 'string' ? profile.home.trim() : '',
  }
}

export function adoptProfileContext(ctx) {
  try {
    const profile = ctx?.get?.('profileContext')
    if (profile && typeof profile === 'object') {
      setProfileContext(profile)
      return true
    }
  } catch {}
  return false
}

/** Test/reset seam; normal Host lifetimes only adopt one profile. */
export function resetProfileContext() {
  runtimeProfile = null
}

export function dshHome() {
  if (runtimeProfile?.home) return path.resolve(runtimeProfile.home)
  return path.resolve(process.env.DSH_HOME || path.join(homedir(), '.dsh'))
}

function profileKey() {
  const raw = runtimeProfile
    ? ((runtimeProfile.dir ? path.basename(path.resolve(runtimeProfile.dir)) : '') || runtimeProfile.name)
    : ((process.env.DSH_PROFILE || '').trim()
      || (process.env.DSH_PROFILE_DIR ? path.basename(path.resolve(process.env.DSH_PROFILE_DIR)) : ''))
  if (raw === '') return ''
  let encoded = encodeURIComponent(raw).replace(/^\./, '_')
  if (encoded.length > 100) {
    encoded = `${encoded.slice(0, 60)}-${createHash('sha1').update(raw).digest('hex').slice(0, 16)}`
  }
  return encoded
}

function legacyStateDir() {
  return path.join(dshHome(), 'dsh-supervisor-lite')
}

export function stateDir() {
  const key = profileKey()
  return key === '' ? legacyStateDir() : path.join(legacyStateDir(), 'profiles', key)
}

export function stateFile() {
  return path.join(stateDir(), 'state.json')
}

/**
 * One-time seam for installations created before state was keyed by profile.
 * The legacy file is left in place for rollback; a marker prevents a second
 * profile from claiming the same legacy roster.
 */
function migrateLegacyProfileState(file) {
  const dir = path.dirname(file)
  const legacyDir = legacyStateDir()
  if (path.resolve(dir) === path.resolve(legacyDir)) return
  const legacyFile = path.join(legacyDir, 'state.json')
  const marker = path.join(legacyDir, 'legacy-migrated.json')
  const writeMarker = extra => {
    try {
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.writeFileSync(marker, JSON.stringify({
        profile: profileKey(),
        migratedAt: Date.now(),
        source: legacyFile,
        ...extra,
      }, null, 2), 'utf8')
    } catch {}
  }
  if (fs.existsSync(marker)) return
  // A target without a marker can only be a partially completed/older
  // migration. Claim it so another profile cannot later copy the legacy file.
  if (fs.existsSync(file)) {
    writeMarker({ claimedExisting: true })
    return
  }
  if (!fs.existsSync(legacyFile)) return
  const temp = `${file}.migrating-${process.pid}-${Date.now()}`
  try {
    fs.mkdirSync(dir, { recursive: true })
    // Copy the complete snapshot to a temp file first; never leave a partial
    // target that a later load would accept and then fail to parse.
    fs.copyFileSync(legacyFile, temp)
    fs.renameSync(temp, file)
    if (fs.existsSync(`${legacyFile}.bak`)) fs.copyFileSync(`${legacyFile}.bak`, `${file}.bak`)
  } catch {
    try { fs.rmSync(temp, { force: true }) } catch {}
    return
  }
  writeMarker()
}

export function defaultState() {
  return {
    version: 1,
    workspaceRoot: DEFAULT_WORKSPACE_ROOT,
    supervisor: null,
    sessions: {},
    notes: [],
    noteSeq: 0,
    scheduleTasks: [],
    updatedAt: Date.now(),
  }
}

let stateLoadWarnings = []

export function consumeStateLoadWarnings() {
  const warnings = stateLoadWarnings.slice()
  stateLoadWarnings.length = 0
  return warnings
}

function recordStateWarning(message) {
  stateLoadWarnings.push(message)
  if (stateLoadWarnings.length > 50) stateLoadWarnings.shift()
  try { console.warn(`[dsh-supervisor-lite] ${message}`) } catch {}
  recordDiagnostic('state.load_warning', { detail: message }, { level: 'warn' })
}

function stateErrorCode(error) {
  const code = error?.code || error?.name
  return typeof code === 'string' && code !== '' ? code.slice(0, 60) : 'error'
}

function readStateFile(file) {
  try {
    if (!fs.existsSync(file)) return { exists: false, valid: false, raw: null, parsed: null, error: 'missing' }
    const raw = fs.readFileSync(file, 'utf8')
    let parsed
    try { parsed = JSON.parse(raw) } catch (error) {
      return { exists: true, valid: false, raw, parsed: null, error: `invalid JSON (${stateErrorCode(error)})` }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, valid: false, raw, parsed: null, error: 'state is not an object' }
    }
    return { exists: true, valid: true, raw, parsed, error: null }
  } catch (error) {
    return { exists: true, valid: false, raw: null, parsed: null, error: `read failed (${stateErrorCode(error)})` }
  }
}

function normalizeLoadedState(parsed) {
  const state = parsed
  if (typeof state.workspaceRoot !== 'string' || state.workspaceRoot.trim() === '') state.workspaceRoot = DEFAULT_WORKSPACE_ROOT
  if (!state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) state.sessions = {}
  if (!state.supervisor || typeof state.supervisor !== 'object') state.supervisor = null
  if (!Array.isArray(state.notes)) state.notes = []
  for (const note of state.notes) normalizeStoredNote(note)
  if (!Array.isArray(state.scheduleTasks)) state.scheduleTasks = []
  state.scheduleTasks = state.scheduleTasks
    .filter(entry => entry && typeof entry.id === 'string' && entry.id.trim() !== ''
      && typeof entry.supervisorId === 'string' && entry.supervisorId.trim() !== '')
    .map(entry => ({
      id: entry.id.trim(),
      supervisorId: entry.supervisorId.trim(),
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
      ...(typeof entry.timingKey === 'string' && entry.timingKey !== '' ? { timingKey: entry.timingKey } : {}),
    }))
  if (!Number.isInteger(state.noteSeq) || state.noteSeq < 0) {
    state.noteSeq = state.notes.reduce((max, note) => {
      const match = /^note-(\d+)$/.exec(String(note?.id ?? ''))
      return match ? Math.max(max, Number(match[1])) : max
    }, 0)
  }
  // Legacy `permission` was written by the plugin as if it were the actual
  // DSH permission. Keep it only as a historical applied hint; actual
  // permission is always read back from DSH's live projection.
  for (const record of Object.values(state.sessions)) {
    if (!record || typeof record !== 'object') continue
    if (Object.prototype.hasOwnProperty.call(record, 'permission')) {
      if (record.permissionApplied === undefined && typeof record.permission === 'string') {
        record.permissionApplied = record.permission
      }
      delete record.permission
    }
  }
  state.version = 1
  return state
}

function preserveCorruptStateFile(source) {
  try {
    if (!fs.existsSync(source)) return null
    const stamp = Date.now()
    let target = `${source}.corrupt-${stamp}`
    for (let attempt = 1; attempt < 1000 && fs.existsSync(target); attempt++) target = `${source}.corrupt-${stamp}-${attempt}`
    fs.copyFileSync(source, target)
    return path.basename(target)
  } catch {
    return null
  }
}

function stateFileIsUsable(file) {
  const info = readStateFile(file)
  if (!info.exists || !info.valid) return false
  try {
    normalizeLoadedState(info.parsed)
    return true
  } catch {
    return false
  }
}

function writeStateTemp(file, json) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`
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
  return tmp
}

function writeFileDirectDurably(file, text) {
  let fd
  try {
    fd = fs.openSync(file, 'w')
    fs.writeFileSync(fd, text, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

const REPLACE_RETRY_CODES = new Set(['EPERM', 'EEXIST', 'EBUSY', 'EACCES'])
const LOCK_RETRY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'EAGAIN'])
const LOCK_STALE_MS = 30000
const LOCK_HEARTBEAT_MS = 2000
const LOCK_TIMEOUT_MS = 45000

function writeStateFileReplacing(file, json) {
  const tmp = writeStateTemp(file, json)
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    // Some Windows filesystem/antivirus combinations transiently refuse rename
    // over an existing file. Never touch the last-good .bak here; only replace
    // the main file and make the fallback durable.
    if (error?.code && !REPLACE_RETRY_CODES.has(error.code)) {
      try { fs.unlinkSync(tmp) } catch {}
      throw error
    }
    try {
      recordDiagnostic('state.rename_fallback', { errorCode: stateErrorCode(error) }, { level: 'warn' })
      writeFileDirectDurably(file, json)
    } finally {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
}

export function loadState() {
  const file = stateFile()
  migrateLegacyProfileState(file)
  const main = readStateFile(file)
  if (!main.exists) return defaultState()
  if (main.valid) {
    try {
      return normalizeLoadedState(main.parsed)
    } catch (error) {
      main.valid = false
      main.error = `normalization failed (${stateErrorCode(error)})`
    }
  }
  const corruptCopy = preserveCorruptStateFile(file)
  const backupFile = `${file}.bak`
  const backup = readStateFile(backupFile)
  if (backup.exists && backup.valid) {
    let normalized = null
    try { normalized = normalizeLoadedState(backup.parsed) } catch (error) {
      backup.valid = false
      backup.error = `normalization failed (${stateErrorCode(error)})`
    }
    if (backup.valid && normalized !== null) {
      let restoreProblem = ''
      try {
        writeStateFileReplacing(file, backup.raw)
      } catch (error) {
        restoreProblem = `; restoring state.json failed (${stateErrorCode(error)})`
      }
      recordStateWarning(`state.json was unreadable (${main.error}); ${corruptCopy ? `preserved a corrupt copy as ${corruptCopy}; ` : ''}recovered from state.json.bak${restoreProblem}`)
      return normalized
    }
  }
  const backupCopy = backup.exists ? preserveCorruptStateFile(backupFile) : null
  const backupDetail = backup.exists
    ? `backup invalid (${backup.error ?? 'unknown'})${backupCopy ? `, preserved as ${backupCopy}` : ''}`
    : 'no backup file'
  recordStateWarning(`state.json was unreadable (${main.error}); ${backupDetail}; started from an empty state${corruptCopy ? ` (corrupt copy: ${corruptCopy})` : ''}`)
  return defaultState()
}

let stateLock = Promise.resolve()
let tmpSeq = 0
let lockSeq = 0

/**
 * Serialize state read-modify-write operations inside this Host process.
 * Confirmation cards and other long user waits happen before taking the lock
 * for a mutation; the locked sections themselves are short. The file lock adds
 * a random owner token and a heartbeat so a live holder is not mistaken for a
 * stale lock while waiting on Host/LLM I/O.
 */
function readLockRecord(lockFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export async function acquireFileStateLock(options = {}) {
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs >= 0 ? options.staleMs : LOCK_STALE_MS
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : LOCK_TIMEOUT_MS
  const heartbeatMs = Number.isFinite(options.heartbeatMs) && options.heartbeatMs > 0 ? options.heartbeatMs : LOCK_HEARTBEAT_MS
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const lockFile = path.join(dir, 'state.lock')
  const started = Date.now()
  const token = randomUUID()
  let waitRecorded = false
  for (;;) {
    let fd
    try {
      fd = fs.openSync(lockFile, 'wx')
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now(), heartbeatMs }), 'utf8')
        try { fs.fsyncSync(fd) } catch {}
      } finally {
        try { fs.closeSync(fd) } catch {}
        fd = undefined
      }
      const heartbeat = setInterval(() => {
        try {
          const current = readLockRecord(lockFile)
          if (!current || current.token !== token) {
            clearInterval(heartbeat)
            return
          }
          const now = new Date()
          fs.utimesSync(lockFile, now, now)
        } catch {
          clearInterval(heartbeat)
        }
      }, heartbeatMs)
      try { heartbeat.unref?.() } catch {}
      return () => {
        clearInterval(heartbeat)
        try {
          const current = readLockRecord(lockFile)
          if (current?.token === token) fs.unlinkSync(lockFile)
        } catch {}
      }
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch {}
      }
      if (!LOCK_RETRY_CODES.has(error?.code)) throw error
      try {
        const stat = fs.statSync(lockFile)
        if (Date.now() - stat.mtimeMs > staleMs) {
          const stalePath = `${lockFile}.stale-${process.pid}-${Date.now()}-${++lockSeq}`
          try {
            fs.renameSync(lockFile, stalePath)
            try { fs.unlinkSync(stalePath) } catch {}
            recordDiagnostic('state.lock_stale_recovered', { ageMs: Date.now() - stat.mtimeMs }, { level: 'warn' })
            continue
          } catch (renameError) {
            if (renameError?.code === 'ENOENT') continue
          }
        }
      } catch {}
      if (Date.now() - started > timeoutMs) {
        recordDiagnostic('state.lock_timeout', { waitedMs: Date.now() - started }, { level: 'error' })
        throw new Error('The state file is held by another DSH process; try again later.')
      }
      if (!waitRecorded) {
        waitRecorded = true
        recordDiagnostic('state.lock_wait', { waitedMs: Date.now() - started, errorCode: error?.code ?? 'unknown' }, { level: 'warn' })
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
}

export function withStateLock(task) {
  const run = stateLock.then(async () => {
    const release = await acquireFileStateLock()
    try {
      return await task()
    } finally {
      release()
    }
  })
  stateLock = run.then(() => undefined, () => undefined)
  return run
}

export function saveState(state) {
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  state.updatedAt = Date.now()
  const file = stateFile()
  const json = JSON.stringify(state, null, 2)
  const tmp = writeStateTemp(file, json)
  try {
    if (fs.existsSync(file) && stateFileIsUsable(file)) {
      try { fs.copyFileSync(file, `${file}.bak`) } catch {}
    }
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      if (error?.code && !REPLACE_RETRY_CODES.has(error.code)) throw error
      // A direct replacement cannot clobber a valid .bak: rotation above only
      // copied the main file after validating it.
      try {
        recordDiagnostic('state.rename_fallback', { errorCode: error?.code ?? 'unknown' }, { level: 'warn' })
        writeFileDirectDurably(file, json)
      } finally {
        try { fs.unlinkSync(tmp) } catch {}
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    recordDiagnostic('state.save_failed', { errorCode: stateErrorCode(error) }, { level: 'error' })
    throw error
  }
}

export function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Validate and canonicalize a full purpose tag.
 * @param {unknown} input
 * @returns {{primary:string,topics:string[],purpose:string,fits:string[],excludes?:string}}
 */
export function normalizeTag(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('tag must be an object')
  const primary = normalizeText(input.primary)
  if (!PRIMARY_TAGS.includes(primary)) {
    throw new Error(`tag.primary must be one of the primary tags defined by the schema enum (received: ${JSON.stringify(input.primary)})`)
  }
  const purpose = normalizeText(input.purpose)
  if (purpose === '') throw new Error('tag.purpose must not be empty; state in one sentence when to use this session and what it does')
  if (purpose.length > 300) throw new Error(tooLongMessage('tag.purpose', 300, purpose.length))
  let topics = []
  if (input.topics !== undefined) {
    if (!Array.isArray(input.topics)) throw new Error('tag.topics must be an array of strings')
    topics = [...new Set(input.topics.map(normalizeText).filter(Boolean))]
    if (topics.length > 3) throw new Error('tag.topics allows at most 3 topic words')
    for (let index = 0; index < topics.length; index++) {
      if (topics[index].length > 32) throw new Error(tooLongMessage(`tag.topics[${index}]`, 32, topics[index].length))
    }
  }
  let fits = []
  if (input.fits !== undefined) {
    if (!Array.isArray(input.fits)) throw new Error('tag.fits must be an array of strings')
    fits = input.fits.map(normalizeText).filter(Boolean)
    if (fits.length > 3) throw new Error('tag.fits allows at most 3 items')
    for (let index = 0; index < fits.length; index++) {
      if (fits[index].length > 80) throw new Error(tooLongMessage(`tag.fits[${index}]`, 80, fits[index].length))
    }
  }
  const excludes = normalizeText(input.excludes)
  if (excludes.length > 160) throw new Error(tooLongMessage('tag.excludes', 160, excludes.length))
  return { primary, topics, purpose, fits, ...(excludes === '' ? {} : { excludes }) }
}

/** Parse a function-valued volatile config field, if DSH supplied one. */
export function readConfigValue(value, fallback) {
  if (typeof value?.get === 'function') {
    try {
      const current = value.get()
      return current === undefined ? fallback : current
    } catch {
      return fallback
    }
  }
  if (value && typeof value === 'object' && typeof value.value === 'string') return value.value
  return value === undefined ? fallback : value
}

export function resolveWorkspaceRoot(config) {
  const candidate = normalizeText(readConfigValue(config?.workspaceRoot, undefined))
  const root = candidate === '' ? DEFAULT_WORKSPACE_ROOT : candidate
  return path.resolve(root)
}

export function resolveWorkerPreset(config) {
  const preset = normalizeText(readConfigValue(config?.workerPreset, undefined))
  return preset === '' ? DEFAULT_WORKER_PRESET : preset
}

/** Whether supervisor-created/reused worker sessions use DSH Auto review. */
export function resolveWorkerAutoReview(config) {
  const value = readConfigValue(config?.workerAutoReview, false)
  return value === true || value === 'true'
}

/**
 * A model override is a plain {provider, model, reasoningEffort?} selection.
 * Absent/empty means "inherit DSH's default model" (no selectModel call).
 */
export function normalizeModelSelection(input) {
  const value = readConfigValue(input, undefined)
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && value.trim() === '') return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Model configuration must be an object {provider, model, reasoningEffort?}')
  }
  const provider = normalizeText(value.provider)
  const model = normalizeText(value.model)
  const reasoningEffort = normalizeText(value.reasoningEffort)
  if (provider === '' || model === '') throw new Error('Model configuration is missing provider or model')
  return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
}

export function resolveModelConfig(config, role) {
  if (!MODEL_ROLES.includes(role)) return null
  const key = role === 'supervisor' ? 'supervisorModel' : 'workerModel'
  return normalizeModelSelection(config?.[key])
}

export function modelKey(selection) {
  if (!selection) return ''
  return `${selection.provider}/${selection.model}${selection.reasoningEffort ? ` (${selection.reasoningEffort})` : ''}`
}

export function resolveModels(config) {
  return {
    supervisor: resolveModelConfig(config, 'supervisor'),
    worker: resolveModelConfig(config, 'worker'),
  }
}

/** Windows-safe single directory name for a new task workspace. */
export function validateWorkspaceName(input) {
  const name = normalizeText(input)
  if (name === '') throw new Error('New workspace name must not be empty')
  if (name.length > 48) throw new Error(tooLongMessage('New workspace name', 48, name.length))
  if (/[\u0000-\u001f<>:"/\\|?*]/.test(name)) throw new Error('New workspace name contains characters not allowed in Windows directory names (\\ / : * ? " < > | or control characters)')
  if (name === '.' || name === '..' || /[. ]$/.test(name)) throw new Error('New workspace name must not end with a dot or space')
  const base = name.split('.')[0].toUpperCase()
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) throw new Error('New workspace name is a reserved Windows device name; choose another name')
  return name
}
