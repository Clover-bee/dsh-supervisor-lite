/**
 * Opt-in restart coordinator (P1a wait-only + controlled idle-force).
 *
 * Flow: strict supervisor/tool input -> fail-closed stable idle gate ->
 * durable bounded handoff -> fsync state/notes/inbox/ledgers -> Host Node
 * spawns the bundled starter (C# CREATE_BREAKAWAY_FROM_JOB) -> wait for the
 * watchdog's structured `ready` evidence. By default the watchdog never kills
 * DSH and the user quits from the tray/menu. With the separate opt-in
 * controlled idle-force switch, the Host may issue a one-time go signal only
 * after the supervisor's reply is complete and the whole machine stays
 * stably idle; the watchdog then kills only the verified DSH process tree and
 * uses the same relaunch evidence. A newly booted Host validates
 * boot/host/main PID changes plus matching `relaunch_verified` JSONL evidence
 * before it may deliver one queue-mode wake notice to an idle supervisor.
 *
 * The watchdog never reads the handoff. Cancellation is signalled through a
 * run-specific marker file that the watchdog checks while waiting and before
 * every launch attempt.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  RESTART_TERMINAL_PHASES,
  RESTART_SOURCE_KIND,
  RESTART_SOURCE_FORM,
  RESTART_SOURCE_SUMMARY,
  RESTART_WAKE_PREFIX,
  RestartCoordinatorError,
  archiveHandoff,
  cancelFileForRun,
  currentBootIdentity,
  findVerifiedEvidence,
  fsyncDataFiles,
  isPlainObject,
  isProcessAlive as defaultIsProcessAlive,
  normalizeCancelRequest,
  normalizeRestartRequest,
  quarantineHandoff,
  readActiveHandoff,
  restartHandoffLastFile,
  readWatchdogEvents as defaultReadWatchdogEvents,
  requestIdForRun,
  safeErrorCode,
  wakeMessageIdForRun,
  writeCancelMarker,
  writeHandoff,
} from './restart-handoff.js'
import {
  forceAbortFileForRun,
  forceGoFileForRun,
  readForceGoFile,
  removeForceGoSignal,
  writeForceAbortMarker,
  writeForceGoSignal,
} from './restart-force.js'
import { checkRestartGate, checkStableRestartGate } from './restart-gate.js'
import { getRestartRuntime } from './restart-runtime.js'
import { dshHome as storeDshHome, loadState, stateDir } from './store.js'
import { recordDiagnostic } from './diagnostics.js'

export const RESTART_STARTER_FILE = 'Start-DshRelaunchWatchdog.ps1'
export const RESTART_WATCHDOG_FILE = 'DshRelaunchWatchdog.ps1'
export const RESTART_GATE_SAMPLES_DEFAULT = 3
export const RESTART_GATE_INTERVAL_MS_DEFAULT = 500
export const RESTART_VERIFY_GRACE_MS = 5 * 60_000
export const RESTART_WAIT_TIMEOUT_MIN_SECONDS = 60
export const RESTART_MAX_WAKE_ATTEMPTS = 3
export const RESTART_START_TIMEOUT_MS = 20_000
export const RESTART_INFO_TIMEOUT_MS = 15_000
export const RESTART_READY_TIMEOUT_MS = 8_000
export const RESTART_READY_POLL_MS = 100
export const RESTART_READY_STABILITY_MS = 1_000
export const RESTART_WAKE_SETTLE_MS = 1_200
export const RESTART_WAKE_READY_TIMEOUT_MS = 90_000
export const RESTART_WAKE_POLL_MS = 400
export const RESTART_WAKE_LOOKUP_TIMEOUT_MS = 10_000
export const RESTART_WAKE_IDLE_CONFIRM_MS = 300
export const RESTART_WAKE_RETRY_DELAY_MS = 1_000
export const RESTART_STARTUP_DELAY_MS = 800
export const RESTART_FORCE_STABLE_MS = 5_000
export const RESTART_FORCE_POLL_MS = 250
export const RESTART_FORCE_GO_SETTLE_MS = 1_500
export const RESTART_FORCE_GO_TTL_MS = 10_000

// Updated together with the two bundled scripts; verified before every
// production Host spawn and by the release tests.
export const BUNDLED_SCRIPT_SHA256 = Object.freeze({
  [RESTART_STARTER_FILE]: '09de31d8995909ad3c15efc0f74198779713ed7e696b7fb2d6cca1561146d47b',
  [RESTART_WATCHDOG_FILE]: '6bbe441ed104532bbb1bc9b80fefc88b60816c0716d9c1424d1ca02ebf85ddd5',
})

const PLUGIN_ROOT = fileURLToPath(new URL('../', import.meta.url))
const BUNDLED_SCRIPT_DIR = path.join(PLUGIN_ROOT, 'scripts', 'restart')
const WATCHDOG_READY_EVENTS = new Set(['watchdog_already_armed', 'cooldown_blocked', 'target_identity_mismatch', 'target_already_exited_at_arm', 'state_read_failed', 'cooldown_parse_failed', 'watchdog_error', 'cancelled_by_request', 'wait_timeout', 'launch_environment_invalid', 'old_processes_lingering', 'relaunch_unverified'])

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function absolutePath(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value)
}

/**
 * Verify that both real .ps1 files are on disk (never inside app.asar) and
 * match the exact bytes this release was built and tested with.
 */
export function verifyBundledRestartScripts(options = {}) {
  const dir = options.scriptDir ? path.resolve(options.scriptDir) : BUNDLED_SCRIPT_DIR
  if (!absolutePath(dir) || /\.asar(?:[\\/]|$)/i.test(dir)) {
    throw new RestartCoordinatorError('scripts-not-on-disk', 'Restart scripts must be real files on disk, outside app.asar.')
  }
  const result = {}
  for (const name of [RESTART_STARTER_FILE, RESTART_WATCHDOG_FILE]) {
    const file = path.join(dir, name)
    let stat
    try { stat = fs.statSync(file) } catch {
      throw new RestartCoordinatorError('script-missing', `Bundled restart script is missing: ${name}.`)
    }
    if (!stat.isFile()) throw new RestartCoordinatorError('script-missing', `Bundled restart script is not a file: ${name}.`)
    const expected = BUNDLED_SCRIPT_SHA256[name]
    if (options.skipHashCheck !== true) {
      if (typeof expected !== 'string' || expected.length !== 64 || /^0+$/.test(expected)) {
        throw new RestartCoordinatorError('script-hash-unavailable', `Bundled restart script hash is unavailable: ${name}.`)
      }
      const actual = sha256File(file)
      if (actual.toLowerCase() !== expected.toLowerCase()) {
        throw new RestartCoordinatorError('script-hash-mismatch', `Bundled restart script hash mismatch: ${name}. Reinstall the package instead of editing installed files.`)
      }
    }
    result[name] = file
  }
  return { dir, starter: result[RESTART_STARTER_FILE], watchdog: result[RESTART_WATCHDOG_FILE] }
}

/** Locate an absolute PowerShell 7 executable; never use Windows PowerShell 5.1. */
export function resolvePowerShellPath(env = process.env, options = {}) {
  if ((options.platform ?? process.platform) !== 'win32') {
    throw new RestartCoordinatorError('unsupported-platform', 'Restart coordination is supported only on Windows.')
  }
  const candidates = []
  if (typeof env.DSH_SUPERVISOR_RESTART_PWSH === 'string' && env.DSH_SUPERVISOR_RESTART_PWSH.trim() !== '') {
    candidates.push(env.DSH_SUPERVISOR_RESTART_PWSH.trim())
  }
  for (const root of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
    if (typeof root === 'string' && root.trim() !== '') candidates.push(path.join(root.trim(), 'PowerShell', '7', 'pwsh.exe'))
  }
  if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== '') {
    candidates.push(path.join(env.LOCALAPPDATA.trim(), 'Programs', 'PowerShell', '7', 'pwsh.exe'))
  }
  for (const candidate of candidates) {
    if (!absolutePath(candidate)) continue
    if (path.basename(candidate).toLowerCase() !== 'pwsh.exe') continue
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  throw new RestartCoordinatorError(
    'powershell7-unavailable',
    'PowerShell 7 (pwsh.exe) was not found at an absolute path. Install PowerShell 7 or set DSH_SUPERVISOR_RESTART_PWSH, then retry.',
  )
}

function parseJsonObject(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return null
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()]
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (isPlainObject(parsed)) return parsed
    } catch {}
  }
  return null
}

function runChild(exe, args, options = {}) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env ?? process.env,
        cwd: options.cwd,
      })
    } catch (error) {
      resolve({ code: null, timedOut: false, stdout: '', stderr: '', errorCode: safeErrorCode(error) })
      return
    }
    const limit = Number.isSafeInteger(options.maxOutputBytes) && options.maxOutputBytes > 0 ? options.maxOutputBytes : 64 * 1024
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch {}
    }, Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : RESTART_START_TIMEOUT_MS)
    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code,
        signal: signal ?? null,
        timedOut,
        stdout,
        stderr,
        errorCode: error ? safeErrorCode(error) : timedOut ? 'timeout' : code === 0 ? 'ok' : 'process-exit',
      })
    }
    child.stdout?.on('data', chunk => {
      if (stdout.length < limit) stdout += String(chunk).slice(0, limit - stdout.length)
    })
    child.stderr?.on('data', chunk => {
      if (stderr.length < limit) stderr += String(chunk).slice(0, limit - stderr.length)
    })
    child.on('error', error => finish(null, null, error))
    child.on('close', (code, signal) => finish(code, signal, null))
  })
}

function unwrapAgent(result) {
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw result.error instanceof Error ? result.error : new Error(String(result.error))
  }
  const agent = result && typeof result === 'object' && 'agent' in result ? result.agent : result
  if (!agent || typeof agent !== 'object') throw new Error('Agent unavailable')
  return agent
}

function inboxPending(agent) {
  let inbox
  try { inbox = agent?.inbox } catch { return { known: false, pending: false } }
  if (!inbox || typeof inbox !== 'object') return { known: false, pending: false }
  const arrays = [inbox.nextTurn, inbox.nextStep]
  let known = false
  for (const value of arrays) {
    if (value == null) continue
    const items = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : null
    if (items === null) continue
    known = true
    if (items.length > 0) return { known: true, pending: true }
  }
  return { known, pending: false }
}

function messagePendingInInbox(agent, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return false
  for (const key of ['nextTurn', 'nextStep']) {
    let queue
    try { queue = agent?.inbox?.[key] } catch { continue }
    const items = Array.isArray(queue) ? queue : Array.isArray(queue?.items) ? queue.items : null
    if (items?.some(item => item?.id === messageId)) return true
  }
  return false
}

function countOf(value) {
  if (Array.isArray(value)) return value.length
  if (Array.isArray(value?.items)) return value.items.length
  return 0
}

function eventRejectsBeforeReady(events, runId, watchdogPid) {
  for (const event of events) {
    if (!isPlainObject(event) || event.runId !== runId || event.pid !== watchdogPid) continue
    if (WATCHDOG_READY_EVENTS.has(event.event)) return String(event.event)
  }
  return ''
}

/** Export for the preset's text renderer and tests. Never fabricates success. */
export function renderRestartReceipt(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.message === 'string' && value.message.trim() !== '') return value.message
  return JSON.stringify(value)
}

export function buildRestartWakeText(handoff) {
  const lines = [
    `${RESTART_WAKE_PREFIX} Planned DSH restart completed.`,
    'This is a system notice about a scheduled restart, not a new user task or authorization.',
    `Reason: ${handoff.reason}`,
  ]
  if (typeof handoff.note === 'string' && handoff.note.trim() !== '') {
    lines.push(`Continuation note: ${handoff.note}`)
  }
  lines.push('Self-check the supervisor state, pending handoffs, sessions, and services before continuing. Continue only work that is still pending; do not repeat completed actions, invent new work, or treat this notice as permission for new actions.')
  return lines.join('\n')
}

export function createRestartCoordinator(ctx, options = {}) {
  return new RestartCoordinator(ctx, options)
}

class RestartCoordinator {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.options = options
    this.boot = options.bootIdentity
      ? Object.freeze({
          bootId: String(options.bootIdentity.bootId),
          hostPid: Number(options.bootIdentity.hostPid ?? process.pid),
          startedAt: Number(options.bootIdentity.startedAt ?? Date.now()),
        })
      : currentBootIdentity()
    this.deps = {
      getHostIdentity: options.getHostIdentity,
      spawnStarter: options.spawnStarter,
      readWatchdogEvents: options.readWatchdogEvents,
      loadMessageApis: options.loadMessageApis,
      deliverWake: options.deliverWake,
      resolveAgent: options.resolveAgent,
      getSupervisorState: options.getSupervisorState,
      listPendingApprovals: options.listPendingApprovals,
      flushFiles: options.flushFiles,
      isProcessAlive: options.isProcessAlive ?? defaultIsProcessAlive,
      sleep: options.sleep,
      now: options.now ?? (() => Date.now()),
    }
    this.gateSamples = Number.isInteger(options.gateSamples) && options.gateSamples >= 1 ? options.gateSamples : RESTART_GATE_SAMPLES_DEFAULT
    this.gateIntervalMs = Number.isFinite(options.gateIntervalMs) && options.gateIntervalMs >= 0 ? options.gateIntervalMs : RESTART_GATE_INTERVAL_MS_DEFAULT
    this.startupDelayMs = Number.isFinite(options.startupDelayMs) && options.startupDelayMs >= 0 ? options.startupDelayMs : RESTART_STARTUP_DELAY_MS
    this.startTimeoutMs = Number.isFinite(options.startTimeoutMs) && options.startTimeoutMs > 0 ? options.startTimeoutMs : RESTART_START_TIMEOUT_MS
    this.infoTimeoutMs = Number.isFinite(options.infoTimeoutMs) && options.infoTimeoutMs > 0 ? options.infoTimeoutMs : RESTART_INFO_TIMEOUT_MS
    this.readyTimeoutMs = Number.isFinite(options.readyTimeoutMs) && options.readyTimeoutMs >= 0 ? options.readyTimeoutMs : RESTART_READY_TIMEOUT_MS
    this.readyPollMs = Number.isFinite(options.readyPollMs) && options.readyPollMs >= 0 ? options.readyPollMs : RESTART_READY_POLL_MS
    this.readyStabilityMs = Number.isFinite(options.readyStabilityMs) && options.readyStabilityMs >= 0 ? options.readyStabilityMs : RESTART_READY_STABILITY_MS
    this.wakeReadyTimeoutMs = Number.isFinite(options.wakeReadyTimeoutMs) && options.wakeReadyTimeoutMs >= 0 ? options.wakeReadyTimeoutMs : RESTART_WAKE_READY_TIMEOUT_MS
    this.wakePollMs = Number.isFinite(options.wakePollMs) && options.wakePollMs >= 0 ? options.wakePollMs : RESTART_WAKE_POLL_MS
    this.wakeLookupTimeoutMs = Number.isFinite(options.wakeLookupTimeoutMs) && options.wakeLookupTimeoutMs >= 0 ? options.wakeLookupTimeoutMs : RESTART_WAKE_LOOKUP_TIMEOUT_MS
    this.wakeIdleConfirmMs = Number.isFinite(options.wakeIdleConfirmMs) && options.wakeIdleConfirmMs >= 0 ? options.wakeIdleConfirmMs : RESTART_WAKE_IDLE_CONFIRM_MS
    this.wakeRetryDelayMs = Number.isFinite(options.wakeRetryDelayMs) && options.wakeRetryDelayMs >= 0 ? options.wakeRetryDelayMs : RESTART_WAKE_RETRY_DELAY_MS
    this.wakeMaxAttempts = Number.isInteger(options.wakeMaxAttempts) && options.wakeMaxAttempts >= 1 && options.wakeMaxAttempts <= 3
      ? options.wakeMaxAttempts
      : RESTART_MAX_WAKE_ATTEMPTS
    this.identityAttempts = Number.isInteger(options.identityAttempts) && options.identityAttempts >= 1 ? options.identityAttempts : 3
    this.identityRetryDelayMs = Number.isFinite(options.identityRetryDelayMs) && options.identityRetryDelayMs >= 0 ? options.identityRetryDelayMs : 750
    this.forceStableMs = Number.isFinite(options.forceStableMs) && options.forceStableMs >= 0 ? options.forceStableMs : RESTART_FORCE_STABLE_MS
    this.forcePollMs = Number.isFinite(options.forcePollMs) && options.forcePollMs > 0 ? options.forcePollMs : RESTART_FORCE_POLL_MS
    this.forceGoSettleMs = Number.isFinite(options.forceGoSettleMs) && options.forceGoSettleMs >= 0 ? options.forceGoSettleMs : RESTART_FORCE_GO_SETTLE_MS
    this.forceGoTtlMs = Number.isFinite(options.forceGoTtlMs) && options.forceGoTtlMs > 0 ? options.forceGoTtlMs : RESTART_FORCE_GO_TTL_MS
    this.operation = Promise.resolve()
    this.timers = new Set()
    this.expiryTimer = null
    this.recoveryScheduled = false
    this.disposed = false
    this.started = false
    this.forceWatcher = null
  }

  dir() {
    return this.options.stateDir ? path.resolve(this.options.stateDir) : stateDir()
  }

  now() {
    return Number(this.deps.now()) || Date.now()
  }

  record(event, fields = {}, level = 'info') {
    try { recordDiagnostic(event, fields, { level, dir: this.dir() }) } catch {}
  }

  logDirectory() {
    if (this.options.logDirectory) return path.resolve(this.options.logDirectory)
    if (typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.trim() !== '') {
      return path.join(process.env.LOCALAPPDATA.trim(), 'DSH-PluginAutoRestart')
    }
    return path.join(this.dshHomePath(), 'restart-watchdog')
  }

  dshHomePath() {
    if (this.options.dshHome) return path.resolve(this.options.dshHome)
    const configured = storeDshHome()
    if (absolutePath(configured)) return configured
    return path.resolve(process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh'))
  }

  sleep(ms) {
    if (!(ms > 0)) return Promise.resolve()
    if (typeof this.deps.sleep === 'function') return Promise.resolve(this.deps.sleep(ms))
    return sleepMs(ms)
  }

  serial(task) {
    const run = this.operation.then(() => task(), () => task())
    this.operation = run.then(() => undefined, () => undefined)
    return run
  }

  setTimer(callback, ms) {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.disposed) callback()
    }, Math.max(0, Math.min(ms, 2_147_000_000)))
    try { timer.unref?.() } catch {}
    this.timers.add(timer)
    return timer
  }

  clearTimers() {
    for (const timer of this.timers) {
      try { clearTimeout(timer) } catch {}
    }
    this.timers.clear()
    this.expiryTimer = null
  }

  async start() {
    if (this.started) return
    this.started = true
    await this.syncRuntime()
    if (this.disposed) return
    if (!this.recoveryScheduled) {
      this.recoveryScheduled = true
      this.setTimer(() => {
        void this.runWakeRecovery().catch(() => {})
      }, this.startupDelayMs)
    }
  }

  async dispose() {
    this.disposed = true
    // A plugin unload/reload is not consent to keep an automatic kill pending.
    // Disable only the force path (never the P1a manual watchdog) before
    // dropping in-memory state.
    this.stopForceWatcherSync('plugin-disposed')
    this.clearTimers()
  }

  /**
   * Called at startup and after every volatile update. Disabling the opt-in
   * switch immediately writes a cancellation marker and withdraws an active
   * handoff; it never spawns anything.
   */
  syncRuntime() {
    return this.serial(async () => {
      if (this.disposed) return
      const runtime = getRestartRuntime()
      if (!runtime.enabled) {
        await this.cancelActiveInternal('setting-disabled', 'setting-disabled')
        return
      }
      if (!runtime.forceAfterIdle) {
        this.stopForceWatcherSync('setting-disabled')
      }
      await this.archiveTerminalIfDeadInternal()
      this.cleanupDeliveredForceArtifacts('sync')
      this.scheduleExpiryCheck()
    })
  }

  /** Remove go/abort artifacts only for an already-delivered run. */
  cleanupForceArtifactsForRun(runId, reasonCode) {
    const dir = this.dir()
    let goFile
    let abortFile
    try {
      goFile = forceGoFileForRun(runId, dir)
      abortFile = forceAbortFileForRun(runId, dir)
    } catch {
      return { removed: [], failed: [] }
    }
    const removed = []
    const failed = []
    for (const [kind, file] of [['go', goFile], ['abort', abortFile]]) {
      try {
        if (!fs.existsSync(file)) continue
        fs.rmSync(file, { force: true })
        if (fs.existsSync(file)) failed.push(kind)
        else removed.push(kind)
      } catch {
        failed.push(kind)
      }
    }
    if (removed.length > 0 || failed.length > 0) {
      const fields = {
        runId,
        reasonCode,
        removed: removed.join(','),
        failed: failed.join(','),
      }
      if (failed.length > 0) this.record('restart.force_cleanup_failed', fields, 'warn')
      else this.record('restart.force_cleanup', fields, 'info')
    }
    return { removed, failed }
  }

  /**
   * Startup/manual sweep for leftovers from a successfully delivered run.
   * Armed, failed, skipped, cancelled, expired, or unknown run artifacts stay
   * on disk for diagnosis and are never touched by this sweep.
   */
  cleanupDeliveredForceArtifacts(reasonCode) {
    const dir = this.dir()
    let last
    try {
      last = JSON.parse(fs.readFileSync(restartHandoffLastFile(dir), 'utf8'))
    } catch {
      return
    }
    if (!last || last.phase !== 'delivered' || typeof last.runId !== 'string') return
    let active = null
    try { active = readActiveHandoff(dir).handoff } catch { return }
    if (active && active.runId === last.runId) return
    this.cleanupForceArtifactsForRun(last.runId, reasonCode)
  }

  /**
   * Start the in-Host controller that may write a one-time forced-restart go
   * signal. The watchdog is already armed; this controller never kills anything
   * itself. It waits for the supervisor's entire turn to finish, then requires
   * all sessions (including the supervisor) to stay idle for forceStableMs.
   */
  startForceWatcher({ handoff, agent, watchdogPid, goFile, abortFile }) {
    if (this.forceWatcher) this.stopForceWatcherSync('superseded')
    const state = {
      runId: handoff.runId,
      targetSessionId: handoff.targetSessionId,
      dir: this.dir(),
      handoff,
      agent,
      watchdogPid,
      goFile,
      abortFile,
      stableUntil: 0,
      goWritten: false,
      goNotBefore: 0,
      goExpiresAt: 0,
      terminationObserved: false,
      stopped: false,
      done: false,
      aborted: false,
    }
    this.forceWatcher = state
    this.record('restart.force_waiting', {
      runId: state.runId,
      watchdogPid,
      stableMs: this.forceStableMs,
      settleMs: this.forceGoSettleMs,
    }, 'info')
    void this.runForceWatcher(state).catch(error => {
      if (state.stopped || state.done) return
      this.forceAbort(state, 'watcher-error', { errorCode: safeErrorCode(error) })
    })
    return state
  }

  forceEligibility(state, { preGo = false } = {}) {
    if (state.stopped || state.done) return 'stopped'
    const runtime = getRestartRuntime()
    if (!runtime.enabled || !runtime.forceAfterIdle) return 'setting-disabled'
    const dir = state.dir
    if (fs.existsSync(cancelFileForRun(state.runId, dir))) return 'cancelled'
    if (fs.existsSync(state.abortFile)) return 'aborted'
    let active
    try { active = readActiveHandoff(dir).handoff } catch { return 'handoff-unavailable' }
    if (!active || active.runId !== state.runId || active.phase !== 'armed') return 'handoff-changed'
    if (active.targetSessionId !== state.targetSessionId) return 'target-changed'
    const now = this.now()
    if (now >= active.expiresAt) return 'expired'
    if (preGo && now + this.forceGoSettleMs >= active.waitExpiresAt) return 'window-closing'
    if (!this.deps.isProcessAlive(state.watchdogPid)) return 'watchdog-unavailable'
    try {
      const agents = this.ctx?.get?.('agents')
      let current
      if (typeof agents?.get === 'function') current = agents.get(state.targetSessionId)
      else if (typeof agents?.list === 'function') current = (agents.list() || []).find(item => item?.id === state.targetSessionId)
      else return 'agent-identity-unavailable'
      if (current !== state.agent) return 'agent-replaced'
    } catch {
      return 'agent-identity-unavailable'
    }
    return ''
  }

  forceGate(state) {
    return checkRestartGate(this.ctx, {
      supervisorId: state.targetSessionId,
      getState: () => this.readSupervisorState(),
      listPendingApprovals: this.deps.listPendingApprovals,
      dir: state.dir,
      exemptSupervisorRunning: false,
    })
  }

  async flushAllSessionsForForce(agent) {
    const sessions = this.ctx?.get?.('sessions')
    const flush = sessions?.flush
    if (typeof flush !== 'function') {
      throw new RestartCoordinatorError('session-flush-unavailable', 'Session flush is unavailable')
    }
    const primary = agent?.session
    if (!primary) throw new RestartCoordinatorError('session-flush-unavailable', 'Supervisor session is unavailable')
    let live
    try { live = sessions.list() } catch {
      throw new RestartCoordinatorError('session-flush-failed', 'Live session list is unavailable')
    }
    if (!Array.isArray(live)) throw new RestartCoordinatorError('session-flush-failed', 'Live session list is invalid')
    const seen = new Set()
    for (const session of [primary, ...live]) {
      if (!session || seen.has(session)) continue
      seen.add(session)
      let result
      try { result = await flush.call(sessions, session) } catch {
        throw new RestartCoordinatorError('session-flush-failed', 'Session flush failed')
      }
      if (result === false) throw new RestartCoordinatorError('session-flush-failed', 'Session flush reported false')
    }
  }

  forceAbort(state, reasonCode, extra = {}) {
    if (!state || state.done) return
    state.done = true
    state.aborted = true
    let markerFailed = false
    try { writeForceAbortMarker(state.dir, state.runId) } catch { markerFailed = true }
    removeForceGoSignal(state.dir, state.runId)
    if (this.forceWatcher === state) this.forceWatcher = null
    this.record('restart.force_aborted', {
      runId: state.runId,
      watchdogPid: state.watchdogPid,
      reasonCode,
      ...extra,
      ...(markerFailed ? { abortMarkerFailed: true } : {}),
    }, 'warn')
  }

  /** Disable only controlled force; the wait-only P1a watchdog remains for manual exit. */
  stopForceWatcherSync(reasonCode, { removeGo = true } = {}) {
    const state = this.forceWatcher
    if (!state) return
    state.stopped = true
    if (state.done) {
      if (this.forceWatcher === state) this.forceWatcher = null
      return
    }
    state.done = true
    state.aborted = true
    let markerFailed = false
    try { writeForceAbortMarker(state.dir, state.runId) } catch { markerFailed = true }
    if (removeGo) removeForceGoSignal(state.dir, state.runId)
    if (this.forceWatcher === state) this.forceWatcher = null
    this.record('restart.force_aborted', {
      runId: state.runId,
      watchdogPid: state.watchdogPid,
      reasonCode,
      ...(markerFailed ? { abortMarkerFailed: true } : {}),
    }, 'info')
  }

  async forceTerminationStarted(active) {
    const dir = this.dir()
    let events = null
    try {
      const read = await this.readEvents()
      events = Array.isArray(read) ? read : []
    } catch {
      events = null
    }
    if (events === null || events.length === 0) {
      let go = null
      try { go = readForceGoFile(forceGoFileForRun(active.runId, dir)) } catch {}
      return Boolean(go && this.now() >= go.notBefore)
    }
    return events.some(event => event && event.runId === active.runId
      && ['termination_started', 'termination_completed', 'termination_failed'].includes(event.event))
  }

  async runForceWatcher(state) {
    const agent = state.agent
    if (!agent || typeof agent.whenIdle !== 'function') {
      this.forceAbort(state, 'agent-idle-unavailable')
      return
    }
    const idlePromise = Promise.resolve().then(() => agent.whenIdle()).then(
      () => ({ ok: true }),
      error => ({ ok: false, error }),
    )
    let idle = false
    while (!idle) {
      if (state.stopped || this.disposed) return
      const result = await Promise.race([
        idlePromise,
        this.sleep(this.forcePollMs).then(() => ({ waiting: true })),
      ])
      if (result?.ok) { idle = true; break }
      if (result?.waiting) {
        const why = this.forceEligibility(state, { preGo: true })
        if (why) { this.forceAbort(state, why); return }
        continue
      }
      this.forceAbort(state, 'agent-idle-failed', { errorCode: safeErrorCode(result?.error) })
      return
    }
    if (state.stopped || this.disposed) return

    state.stableUntil = this.now() + this.forceStableMs
    while (this.now() < state.stableUntil) {
      if (state.stopped || this.disposed) return
      let why = this.forceEligibility(state, { preGo: true })
      if (why) { this.forceAbort(state, why); return }
      const gate = await this.forceGate(state)
      if (!gate.ok) {
        this.forceAbort(state, 'activity', { blockers: gate.blockers.join(',') })
        return
      }
      await this.sleep(Math.min(this.forcePollMs, Math.max(0, state.stableUntil - this.now())))
    }
    if (state.stopped || this.disposed) return

    let why = this.forceEligibility(state, { preGo: true })
    if (why) { this.forceAbort(state, why); return }
    let gate = await this.forceGate(state)
    if (!gate.ok) {
      this.forceAbort(state, 'activity', { blockers: gate.blockers.join(',') })
      return
    }
    if (state.stopped || this.disposed) return

    // Re-flush durable profile state and every live session before publishing go.
    let flushed
    try {
      flushed = typeof this.deps.flushFiles === 'function'
        ? await this.deps.flushFiles(state.dir)
        : fsyncDataFiles(state.dir)
    } catch {
      flushed = { failed: ['flush'] }
    }
    if (flushed?.failed?.length) {
      this.forceAbort(state, 'fsync-failed', { errorCode: 'force-flush-failed' })
      return
    }
    try {
      await this.flushAllSessionsForForce(agent)
    } catch (error) {
      this.forceAbort(state, 'session-flush-failed', { errorCode: safeErrorCode(error) })
      return
    }
    if (state.stopped || this.disposed) return
    why = this.forceEligibility(state, { preGo: true })
    if (why) { this.forceAbort(state, why); return }
    gate = await this.forceGate(state)
    if (!gate.ok) {
      this.forceAbort(state, 'activity', { blockers: gate.blockers.join(',') })
      return
    }
    if (state.stopped || this.disposed) return

    const createdAt = this.now()
    const notBefore = createdAt + this.forceGoSettleMs
    const expiresAt = notBefore + this.forceGoTtlMs
    try {
      writeForceGoSignal(state.dir, {
        version: 1,
        runId: state.runId,
        requestId: requestIdForRun(state.runId),
        mainPid: state.handoff.sourceMainPid,
        mainStartFileTimeUtc: state.handoff.sourceMainStartFileTimeUtc,
        sourceHostPid: state.handoff.sourceHostPid,
        createdAt,
        notBefore,
        expiresAt,
      })
    } catch (error) {
      this.forceAbort(state, 'go-write-failed', { errorCode: safeErrorCode(error) })
      return
    }
    state.goWritten = true
    state.goNotBefore = notBefore
    state.goExpiresAt = expiresAt
    this.record('restart.force_go_written', {
      runId: state.runId,
      watchdogPid: state.watchdogPid,
      notBefore,
      expiresAt,
    }, 'info')

    while (!state.stopped && !this.disposed && this.now() < expiresAt) {
      let events = []
      try {
        const read = await this.readEvents()
        events = Array.isArray(read) ? read : []
      } catch {
        events = []
      }
      if (events.some(event => event && event.runId === state.runId && event.event === 'termination_started')) {
        state.done = true
        state.terminationObserved = true
        if (this.forceWatcher === state) this.forceWatcher = null
        return
      }
      if (events.some(event => event && event.runId === state.runId && event.event === 'force_aborted')) {
        state.done = true
        state.aborted = true
        if (this.forceWatcher === state) this.forceWatcher = null
        removeForceGoSignal(state.dir, state.runId)
        this.record('restart.force_aborted', {
          runId: state.runId,
          watchdogPid: state.watchdogPid,
          reasonCode: 'watchdog-aborted',
        }, 'warn')
        return
      }
      why = this.forceEligibility(state)
      if (why) { this.forceAbort(state, why); return }
      gate = await this.forceGate(state)
      if (!gate.ok) {
        this.forceAbort(state, 'activity', { blockers: gate.blockers.join(',') })
        return
      }
      await this.sleep(this.forcePollMs)
    }
    if (!state.stopped && !this.disposed && !state.done) {
      this.forceAbort(state, 'no-termination-evidence', { errorCode: 'termination-not-observed' })
    }
  }

  async runWakeRecovery() {
    return this.serial(async () => {
      if (this.disposed || !getRestartRuntime().enabled) return
      const dir = this.dir()
      let active
      try {
        active = readActiveHandoff(dir).handoff
      } catch {
        this.record('restart.handoff_invalid', { reasonCode: 'handoff-invalid', operation: 'wake' }, 'warn')
        quarantineHandoff(dir)
        return
      }
      if (!active) return
      if (RESTART_TERMINAL_PHASES.has(active.phase)) {
        this.scheduleExpiryCheck()
        await this.archiveTerminalIfDeadInternal()
        return
      }
      // Same live Host / HMR: this is our own pending handoff, never a wake.
      if (active.sourceBootId === this.boot.bootId || active.sourceHostPid === this.boot.hostPid) {
        this.scheduleExpiryCheck()
        return
      }
      if (this.now() >= active.expiresAt) {
        await this.expireActiveInternal('wake-expired')
        return
      }
      try {
        if (fs.existsSync(cancelFileForRun(active.runId, dir))) {
          await this.finishWithoutWake(active, 'cancelled-before-wake', 'skipped')
          return
        }
      } catch {}
      if (active.phase !== 'armed') {
        // A prepared-but-never-armed or previously-claimed handoff has no
        // permission to wake. At-most-once wins over guessing after a crash.
        const reasonCode = active.phase === 'claimed' ? 'previous-claim-not-delivered' : 'watchdog-never-armed'
        await this.finishWithoutWake(active, reasonCode, 'skipped')
        return
      }

      let identity
      try {
        identity = await this.resolveIdentityWithRetry()
      } catch {
        await this.finishWithoutWake(active, 'host-identity-unavailable', 'skipped')
        return
      }
      if (identity.mainPid === active.sourceMainPid || this.boot.hostPid === active.sourceHostPid) {
        await this.finishWithoutWake(active, 'host-not-restarted', 'skipped')
        return
      }

      const deadline = Math.min(this.now() + this.wakeReadyTimeoutMs, active.expiresAt)
      let evidence = null
      while (true) {
        if (this.disposed) return
        let current
        try { current = readActiveHandoff(dir).handoff } catch {
          this.record('restart.handoff_invalid', { reasonCode: 'handoff-invalid', operation: 'wake' }, 'warn')
          return
        }
        if (!current || current.runId !== active.runId || current.phase !== 'armed') return
        if (this.now() >= current.expiresAt) {
          await this.expireActiveInternal('wake-expired')
          return
        }
        let events = []
        try {
          const logFile = path.join(this.logDirectory(), 'watchdog.jsonl')
          const read = typeof this.deps.readWatchdogEvents === 'function'
            ? await this.deps.readWatchdogEvents(logFile)
            : defaultReadWatchdogEvents(logFile)
          events = Array.isArray(read) ? read : (Array.isArray(read?.events) ? read.events : [])
        } catch {
          events = []
        }
        evidence = findVerifiedEvidence(events, current, identity.mainPid)
        if (evidence) break
        if (this.now() >= deadline) {
          await this.finishWithoutWake(current, 'relaunch-not-verified', 'skipped')
          return
        }
        await this.sleep(this.wakePollMs)
      }
      if (this.disposed) return
      try {
        if (fs.existsSync(cancelFileForRun(active.runId, dir))) {
          await this.finishWithoutWake(active, 'cancelled-before-wake', 'skipped')
          return
        }
      } catch {}

      const target = await this.waitForTargetIdle(active)
      if (this.disposed) return
      if (!target.ok) {
        await this.finishWithoutWake(active, target.reasonCode, 'skipped')
        return
      }
      await this.deliverOnce(active, target.agent)
    })
  }

  async requestRestart(args, exec) {
    return this.serial(async () => {
      if (!getRestartRuntime().enabled) {
        throw new RestartCoordinatorError('restart-disabled', 'Restart coordination is disabled in the supervisor settings. Enable “Allow supervisor to prepare restart” first; no restart was prepared.')
      }
      this.requireSupervisor(exec, 'prepare a restart')
      const input = normalizeRestartRequest(args)
      const dir = this.dir()
      await this.archiveTerminalIfDeadInternal()
      this.assertNoActiveHandoff(dir)

      let identity
      try {
        identity = await this.resolveIdentityWithRetry(1)
      } catch (error) {
        this.record('restart.spawn_failed', { stage: 'identity', errorCode: safeErrorCode(error), operation: 'prepare' }, 'error')
        throw new RestartCoordinatorError('restart-identity-failed', 'Restart was not prepared: the current DSH process could not be verified. No handoff or watchdog was created. Retry from the desktop Host or check PowerShell 7 and the bundled scripts.')
      }

      const gate = await checkStableRestartGate(this.ctx, {
        supervisorId: this.requireSupervisor(exec, 'prepare a restart').supervisor.sessionId,
        getState: () => this.readSupervisorState(),
        listPendingApprovals: this.deps.listPendingApprovals,
        dir,
        samples: this.gateSamples,
        intervalMs: this.gateIntervalMs,
        sleep: this.deps.sleep,
      })
      if (!gate.ok) {
        const codes = gate.blockers.join(', ')
        this.record('restart.gate_blocked', { blockers: codes, operation: 'prepare', samplesChecked: gate.samplesChecked }, 'warn')
        throw new RestartCoordinatorError(
          'gate-blocked',
          `Restart not prepared: the machine is not stably idle (${codes}). Wait until all agents, sessions, queues, approvals, jobs, schedules, team tasks, and plugin operations are idle, then retry; nothing was armed.`,
        )
      }
      // The volatile switch can change while the stable window is sampled.
      if (!getRestartRuntime().enabled) {
        throw new RestartCoordinatorError('restart-disabled', 'Restart coordination was disabled while checking idle state; nothing was armed.')
      }
      const fresh = this.requireSupervisor(exec, 'prepare a restart')
      const windowMinutes = getRestartRuntime().windowMinutes
      const forceAfterIdle = getRestartRuntime().forceAfterIdle === true
      const runId = globalThis.crypto.randomUUID()
      const goFile = forceAfterIdle ? forceGoFileForRun(runId, dir) : ''
      const abortFile = forceAfterIdle ? forceAbortFileForRun(runId, dir) : ''
      const createdAt = this.now()
      const waitExpiresAt = createdAt + windowMinutes * 60_000
      const expiresAt = waitExpiresAt + RESTART_VERIFY_GRACE_MS
      let handoff = {
        version: 1,
        runId,
        requestId: requestIdForRun(runId),
        phase: 'prepared',
        targetSessionId: fresh.supervisor.sessionId,
        sourceBootId: this.boot.bootId,
        sourceHostPid: this.boot.hostPid,
        sourceMainPid: identity.mainPid,
        sourceMainStartFileTimeUtc: identity.mainStartFileTimeUtc,
        createdAt,
        updatedAt: createdAt,
        waitExpiresAt,
        expiresAt,
        reason: input.reason,
        note: input.note,
      }
      let handoffPersisted = false
      let watchdogPid
      let stage = 'handoff'
      try {
        handoff = writeHandoff(dir, handoff)
        handoffPersisted = true
        stage = 'flush'
        let flushed
        try {
          flushed = typeof this.deps.flushFiles === 'function'
            ? await this.deps.flushFiles(dir)
            : fsyncDataFiles(dir)
        } catch {
          flushed = { failed: ['flush'] }
        }
        if (flushed?.failed?.length) {
          throw new RestartCoordinatorError('flush-failed', 'state/inbox/ledger flush failed')
        }
        await this.flushSupervisorSession(exec)
        stage = 'spawn'
        const result = await this.startWatchdog({
          identity,
          windowMinutes,
          runId,
          cancelFile: cancelFileForRun(runId, dir),
          dir,
          forceAfterIdle,
          goFile,
          abortFile,
        })
        watchdogPid = result.receipt.watchdogPid
        stage = 'ready'
        const ready = await this.waitForWatchdogReady(runId, watchdogPid, identity.mainPid, identity.mainStartFileTimeUtc)
        if (!ready.ok) throw new RestartCoordinatorError('watchdog-not-ready', ready.reasonCode)
        stage = 'armed'
        handoff = writeHandoff(dir, {
          ...handoff,
          phase: 'armed',
          watchdogPid,
          watchdogTransport: result.receipt.transport,
          waitTimeoutSeconds: windowMinutes * 60,
          armedAt: this.now(),
          watchdogReadyAt: ready.readyAt,
          updatedAt: this.now(),
        })
        this.record('restart.armed', {
          runId,
          watchdogPid,
          windowMinutes,
          transport: result.receipt.transport,
          mode: forceAfterIdle ? 'controlled-idle-force' : 'wait-only',
          forceAfterIdle,
          forceAfterSeconds: 0,
        })
        this.scheduleExpiryCheck()
        if (forceAfterIdle) {
          this.startForceWatcher({ handoff, agent: exec.agent, watchdogPid, goFile, abortFile })
        }
        return {
          ok: true,
          code: 'restart_armed',
          message: forceAfterIdle
            ? `Restart prepared. A controlled idle-force watchdog (PID ${watchdogPid}) is armed for up to ${windowMinutes} minutes. DSH has not been terminated yet. After you finish this reply and return idle, if every session remains completely idle for 5 seconds, the Host flushes durable state and writes a one-time go signal. The external watchdog revalidates it and force-terminates only this verified DSH process tree, then relaunches DSH. This is a forced, non-graceful shutdown and may lose unflushed tail data. Any new message, session activity, queued input, approval, job, schedule, team task, plugin operation, cancellation, expiry, or uncertainty aborts automatic termination and keeps DSH open. Cancel is effective only before termination starts; after it starts, cancellation has no effect. The user does not need to quit from the tray while automatic termination is armed. After relaunch, this supervisor receives one restart notice only if the new Host verifies this same automatic relaunch happened and this supervisor session is idle. Do not claim the restart has already happened.`
            : `Restart prepared. A wait-only watchdog (PID ${watchdogPid}) is armed for up to ${windowMinutes} minutes and will never kill DSH. The user must quit DeepSeek Harness once from the tray or official app menu before the cutoff; otherwise the arrangement expires and nothing happens. After that quit, the watchdog may reopen DSH, and this supervisor receives one restart notice only if the restarted Host verifies that this same automatic relaunch happened and this supervisor session is idle. Do not claim the restart has happened yet.`,
          runId,
          windowMinutes,
          waitExpiresAt: handoff.waitExpiresAt,
          expiresAt: handoff.expiresAt,
          watchdogPid,
          mode: forceAfterIdle ? 'controlled-idle-force' : 'wait-only',
          forceAfterIdle,
          forceAfterSeconds: 0,
        }
      } catch (error) {
        let code = safeErrorCode(error)
        const failureCode = code
        const reasonCode = stage
        if (handoff && handoffPersisted) {
          await this.failPreparedInternal(dir, handoff, stage, failureCode, watchdogPid).catch(() => {})
        }
        this.record('restart.spawn_failed', { stage: reasonCode, errorCode: failureCode, runId, operation: 'prepare' }, 'error')
        const nextStep = stage === 'flush'
          ? 'No watchdog was armed. Check disk space and write permissions for the profile state directory, then retry.'
          : stage === 'spawn'
            ? 'No watchdog was left armed. Check PowerShell 7, the bundled scripts, and endpoint-security policy, then retry.'
            : stage === 'ready'
              ? 'The watchdog did not report ready and the handoff was withdrawn. Check the watchdog log and security policy, then retry.'
              : stage === 'armed'
                ? 'The watchdog was asked to cancel, but recording the armed handoff failed. Retry cancellation promptly or let the wait window expire.'
                : 'No watchdog was armed. Check the local state directory and retry.'
        throw new RestartCoordinatorError('restart-failed', `Restart was not armed (${reasonCode}). ${nextStep}`)
      }
    })
  }

  async cancelRestart(args, exec) {
    return this.serial(async () => {
      if (!getRestartRuntime().enabled) {
        throw new RestartCoordinatorError('restart-disabled', 'Restart coordination is disabled in the supervisor settings; no active restart can be cancelled here.')
      }
      this.requireSupervisor(exec, 'cancel a restart')
      normalizeCancelRequest(args)
      const dir = this.dir()
      const active = this.readActiveOrThrow(dir)
      if (!active) {
        return { ok: true, code: 'restart_none', message: 'No planned restart is pending. Nothing was changed.' }
      }
      if (RESTART_TERMINAL_PHASES.has(active.phase)) {
        await this.archiveTerminalIfDeadInternal()
        const after = this.readActiveOrThrow(dir)
        if (!after) return { ok: true, code: 'restart_none', message: 'No planned restart is pending. Nothing was changed.' }
        return { ok: true, code: 'restart_cancelling', message: 'A previous cancellation is already recorded; the watchdog has not yet exited, so the pending entry is being kept to block another arrangement.' }
      }
      if (await this.forceTerminationStarted(active)) {
        this.record('restart.force_cancel_rejected', { runId: active.runId, operation: 'cancel' }, 'warn')
        throw new RestartCoordinatorError(
          'force-started',
          'Forced termination has already started; supervisor_cancel_restart is no longer effective. The handoff was left unchanged.',
        )
      }
      try {
        const forceGo = forceGoFileForRun(active.runId, dir)
        const forcePending = this.forceWatcher !== null || fs.existsSync(forceGo)
        this.stopForceWatcherSync('cancelled')
        if (forcePending) {
          try { writeForceAbortMarker(dir, active.runId) } catch {}
          removeForceGoSignal(dir, active.runId)
        }
        writeCancelMarker(dir, active.runId)
        const updated = writeHandoff(dir, {
          ...active,
          phase: 'cancelled',
          cancelledAt: this.now(),
          cancelReasonCode: 'user-request',
          updatedAt: this.now(),
        })
        this.record('restart.cancelled', { runId: active.runId, reasonCode: 'user-request' })
        await this.waitForWatchdogExit(updated.watchdogPid, 1200)
        await this.archiveTerminalIfDeadInternal()
        return {
          ok: true,
          code: 'restart_cancelled',
          runId: active.runId,
          message: 'Planned restart cancelled. The cancellation marker tells the watchdog to exit without relaunching, and no automatic wake will be delivered.',
        }
      } catch (error) {
        throw new RestartCoordinatorError('restart-cancel-failed', 'Could not cancel the planned restart: the cancellation marker or handoff update could not be written. Retry, or let the wait window expire; do not assume the watchdog is cancelled.')
      }
    })
  }

  requireSupervisor(exec, action) {
    const state = this.readSupervisorState()
    const supervisorId = state?.supervisor?.sessionId
    if (typeof supervisorId !== 'string' || supervisorId === '') {
      throw new RestartCoordinatorError('supervisor-unavailable', 'The canonical supervisor session is unavailable; no restart action was executed.')
    }
    if (exec?.agent?.id !== supervisorId) {
      throw new RestartCoordinatorError('not-supervisor', `Only the canonical supervisor session may ${action}; no restart action was executed.`)
    }
    if (state.supervisorAuthority === 'readonly') {
      throw new RestartCoordinatorError('supervisor-readonly', `The supervisor is in read-only advisor mode and cannot ${action}; no restart action was executed.`)
    }
    return state
  }

  readSupervisorState() {
    return typeof this.deps.getSupervisorState === 'function'
      ? this.deps.getSupervisorState()
      : loadState()
  }

  readActiveOrThrow(dir) {
    try { return readActiveHandoff(dir).handoff } catch {
      throw new RestartCoordinatorError('handoff-invalid', 'A pending restart handoff is invalid. No restart action was executed; restart DSH normally or inspect the local restart handoff.')
    }
  }

  assertNoActiveHandoff(dir) {
    const active = this.readActiveOrThrow(dir)
    if (!active) return
    if (RESTART_TERMINAL_PHASES.has(active.phase)) {
      throw new RestartCoordinatorError('previous-watchdog-running', 'A previous restart entry is still being retained while its watchdog exits. Wait a few seconds for it to finish, then retry; no new handoff was created.')
    }
    throw new RestartCoordinatorError('restart-already-arranged', 'A planned restart is already prepared or armed. Cancel it or let its wait window expire before preparing another one; no new handoff was created.')
  }

  async flushSupervisorSession(exec) {
    const sessions = this.ctx?.get?.('sessions')
    const flush = sessions?.flush
    if (typeof flush !== 'function') {
      throw new RestartCoordinatorError('session-flush-unavailable', 'Supervisor session flush is unavailable')
    }
    const session = exec?.agent?.session
    if (!session) throw new RestartCoordinatorError('session-flush-unavailable', 'Supervisor session is unavailable')
    let result
    try { result = await flush.call(sessions, session) } catch {
      throw new RestartCoordinatorError('session-flush-failed', 'Supervisor session flush failed')
    }
    if (result === false) throw new RestartCoordinatorError('session-flush-failed', 'Supervisor session flush reported false')
  }

  scriptDirForProduction() {
    if (this.options.scriptDir) return path.resolve(this.options.scriptDir)
    return BUNDLED_SCRIPT_DIR
  }

  verifyScripts() {
    return verifyBundledRestartScripts({ scriptDir: this.scriptDirForProduction() })
  }

  childEnv() {
    const env = { ...process.env, DSH_HOME: this.dshHomePath() }
    return env
  }

  async resolveHostIdentityDefault() {
    const scripts = this.verifyScripts()
    const pwsh = resolvePowerShellPath(process.env)
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scripts.starter, '-InfoOnly', '-Json']
    const run = await runChild(pwsh, args, {
      timeoutMs: this.infoTimeoutMs,
      env: this.childEnv(),
      maxOutputBytes: 16 * 1024,
      cwd: scripts.dir,
    })
    const data = parseJsonObject(run.stdout)
    if (run.timedOut || run.code !== 0 || !data || data.ok !== true) {
      throw new RestartCoordinatorError('host-identity-unavailable', 'Host identity probe failed')
    }
    const mainPid = Number(data.mainPid)
    const start = typeof data.mainStartFileTimeUtc === 'string' ? data.mainStartFileTimeUtc : String(data.mainStartFileTimeUtc ?? '')
    if (!Number.isSafeInteger(mainPid) || mainPid <= 0 || !/^\d{1,24}$/.test(start)
      || typeof data.exePath !== 'string' || !absolutePath(data.exePath)
      || typeof data.dshHome !== 'string' || !absolutePath(data.dshHome)) {
      throw new RestartCoordinatorError('host-identity-unavailable', 'Host identity probe returned invalid fields')
    }
    return {
      mainPid,
      mainStartFileTimeUtc: start,
      exePath: data.exePath,
      dshHome: data.dshHome,
      powerShellPath: typeof data.powerShellPath === 'string' ? data.powerShellPath : pwsh,
    }
  }

  async resolveIdentity() {
    if (typeof this.deps.getHostIdentity === 'function') {
      const identity = await this.deps.getHostIdentity()
      if (!identity || !Number.isSafeInteger(Number(identity.mainPid)) || Number(identity.mainPid) <= 0) {
        throw new RestartCoordinatorError('host-identity-unavailable', 'Injected host identity is invalid')
      }
      return {
        mainPid: Number(identity.mainPid),
        mainStartFileTimeUtc: String(identity.mainStartFileTimeUtc),
        exePath: String(identity.exePath ?? ''),
        dshHome: String(identity.dshHome ?? this.dshHomePath()),
        powerShellPath: String(identity.powerShellPath ?? ''),
      }
    }
    return this.resolveHostIdentityDefault()
  }

  async resolveIdentityWithRetry(attempts = this.identityAttempts) {
    let lastError
    for (let index = 0; index < attempts; index += 1) {
      try { return await this.resolveIdentity() } catch (error) {
        lastError = error
        if (index + 1 < attempts) await this.sleep(this.identityRetryDelayMs)
      }
    }
    throw lastError ?? new RestartCoordinatorError('host-identity-unavailable', 'Host identity unavailable')
  }

  starterArgs(identity, windowMinutes, runId, cancelFile, scripts, force = {}) {
    if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 60) {
      throw new RestartCoordinatorError('invalid-window', 'Restart wait window is out of range')
    }
    if (![identity, runId, cancelFile, scripts].every(value => value !== undefined && value !== null)) {
      throw new RestartCoordinatorError('spawn-invalid', 'Restart spawn parameters are incomplete')
    }
    const args = [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-File', scripts.starter,
      '-MainPid', String(identity.mainPid),
      '-ExePath', identity.exePath,
      '-Transport', 'Breakaway',
      '-ForceAfterSeconds', '0',
      '-RelaunchDelaySeconds', '2',
      '-VerifyTimeoutSeconds', '90',
      '-WaitTimeoutSeconds', String(windowMinutes * 60),
      '-CooldownSeconds', '300',
      '-MaxRelaunchAttempts', '2',
      '-RetryDelaySeconds', '5',
      '-LogDirectory', this.logDirectory(),
      '-DshHome', this.dshHomePath(),
      '-RunId', runId,
      '-CancelFile', cancelFile,
      '-Json',
    ]
    if (force?.forceAfterIdle === true) {
      args.push(
        '-ForceAfterIdle',
        '-GoFile', force.goFile,
        '-AbortFile', force.abortFile,
      )
    }
    return args
  }

  async spawnStarterDefault(params) {
    const scripts = this.verifyScripts()
    const pwsh = resolvePowerShellPath(process.env)
    const args = this.starterArgs(params.identity, params.windowMinutes, params.runId, params.cancelFile, scripts, {
      forceAfterIdle: params.forceAfterIdle === true,
      goFile: params.goFile,
      abortFile: params.abortFile,
    })
    const run = await runChild(pwsh, args, {
      timeoutMs: this.startTimeoutMs,
      env: this.childEnv(),
      maxOutputBytes: 32 * 1024,
      cwd: scripts.dir,
    })
    const receipt = parseJsonObject(run.stdout)
    if (run.timedOut || run.code !== 0 || !receipt) {
      throw new RestartCoordinatorError('starter-failed', 'Starter failed or returned no JSON receipt')
    }
    return { receipt }
  }

  async startWatchdog(params) {
    if (params.forceAfterIdle === true) {
      if (!absolutePath(params.goFile) || !absolutePath(params.abortFile) || params.goFile === params.abortFile) {
        throw new RestartCoordinatorError('spawn-invalid', 'Controlled force requires absolute, distinct go and abort paths')
      }
    }
    const result = typeof this.deps.spawnStarter === 'function'
      ? await this.deps.spawnStarter(params)
      : await this.spawnStarterDefault(params)
    const receipt = result?.receipt ?? result
    if (!isPlainObject(receipt)) throw new RestartCoordinatorError('starter-invalid', 'Starter returned no structured receipt')
    const watchdogPid = Number(receipt.watchdogPid)
    const mainStart = receipt.mainStartFileTimeUtc === undefined ? undefined : String(receipt.mainStartFileTimeUtc)
    const expectedMode = params.forceAfterIdle === true ? 'controlled-idle-force' : 'wait-only'
    if (receipt.ok !== true
      || receipt.watchdogAlive !== true
      || !Number.isSafeInteger(watchdogPid) || watchdogPid <= 0
      || receipt.transport !== 'Breakaway'
      || receipt.mode !== expectedMode
      || receipt.forceAfterSeconds !== 0
      || Number(receipt.mainPid) !== params.identity.mainPid
      || (mainStart !== undefined && mainStart !== params.identity.mainStartFileTimeUtc)
      || receipt.runId !== params.runId) {
      const error = new RestartCoordinatorError('starter-not-ready', `Starter receipt is not a valid Breakaway ${expectedMode} watchdog`)
      error.watchdogPid = Number.isSafeInteger(watchdogPid) && watchdogPid > 0 ? watchdogPid : undefined
      throw error
    }
    return { receipt: { ...receipt, watchdogPid, runId: receipt.runId } }
  }

  async readEvents() {
    const logFile = path.join(this.logDirectory(), 'watchdog.jsonl')
    const read = typeof this.deps.readWatchdogEvents === 'function'
      ? await this.deps.readWatchdogEvents(logFile)
      : defaultReadWatchdogEvents(logFile)
    return Array.isArray(read) ? read : (Array.isArray(read?.events) ? read.events : [])
  }

  async waitForWatchdogReady(runId, watchdogPid, mainPid, mainStart) {
    const deadline = this.now() + this.readyTimeoutMs
    let readyAt = 0
    while (true) {
      const events = await this.readEvents()
      let ready = null
      for (const event of events) {
        if (!isPlainObject(event) || event.runId !== runId || event.pid !== watchdogPid) continue
        if (event.event === 'ready') ready = event
      }
      const rejection = eventRejectsBeforeReady(events, runId, watchdogPid)
      if (rejection) return { ok: false, reasonCode: rejection }
      if (ready) {
        if (ready.mainPid !== undefined && Number(ready.mainPid) !== mainPid) return { ok: false, reasonCode: 'ready-main-mismatch' }
        const start = ready.startFileTimeUtc === undefined ? undefined : String(ready.startFileTimeUtc)
        if (start !== undefined && start !== mainStart) return { ok: false, reasonCode: 'ready-start-mismatch' }
        readyAt = typeof ready.utc === 'string' && Number.isFinite(Date.parse(ready.utc)) ? Date.parse(ready.utc) : this.now()
        break
      }
      if (this.now() >= deadline) return { ok: false, reasonCode: 'ready-timeout' }
      await this.sleep(this.readyPollMs)
    }
    if (this.readyStabilityMs > 0) await this.sleep(this.readyStabilityMs)
    if (!this.deps.isProcessAlive(watchdogPid)) return { ok: false, reasonCode: 'watchdog-exited' }
    const events = await this.readEvents()
    const rejection = eventRejectsBeforeReady(events, runId, watchdogPid)
    if (rejection) return { ok: false, reasonCode: rejection }
    return { ok: true, readyAt }
  }

  async failPreparedInternal(dir, handoff, stage, failureCode, watchdogPid) {
    try { writeCancelMarker(dir, handoff.runId) } catch { this.record('restart.spawn_failed', { stage: 'cancel-marker', errorCode: 'cancel-marker-failed', runId: handoff.runId }, 'error') }
    if (this.forceWatcher?.runId === handoff.runId) this.stopForceWatcherSync('prepare-failed')
    try { removeForceGoSignal(dir, handoff.runId) } catch {}
    const now = this.now()
    let failed
    try {
      failed = writeHandoff(dir, {
        ...handoff,
        phase: 'failed',
        failedAt: now,
        updatedAt: now,
        failureCode: failureCode || stage || 'restart-failed',
        ...(watchdogPid ? { watchdogPid } : {}),
      })
    } catch {
      return
    }
    if (!watchdogPid || !this.deps.isProcessAlive(watchdogPid)) {
      try { archiveHandoff(dir, failed) } catch {}
    } else {
      this.scheduleExpiryCheck()
    }
  }

  async cancelActiveInternal(reasonCode, stage) {
    const dir = this.dir()
    let active
    try { active = readActiveHandoff(dir).handoff } catch {
      this.record('restart.handoff_invalid', { reasonCode: 'handoff-invalid', operation: 'cancel' }, 'warn')
      quarantineHandoff(dir)
      return
    }
    if (!active) return
    if (RESTART_TERMINAL_PHASES.has(active.phase)) {
      await this.archiveTerminalIfDeadInternal()
      return
    }
    if (await this.forceTerminationStarted(active)) {
      this.record('restart.force_cancel_rejected', { runId: active.runId, operation: 'cancel', reasonCode }, 'warn')
      return
    }
    const forcePending = this.forceWatcher !== null || fs.existsSync(forceGoFileForRun(active.runId, dir))
    this.stopForceWatcherSync('cancelled')
    if (forcePending) {
      try { writeForceAbortMarker(dir, active.runId) } catch {}
      removeForceGoSignal(dir, active.runId)
    }
    try { writeCancelMarker(dir, active.runId) } catch {
      this.record('restart.cancelled', { runId: active.runId, reasonCode: 'cancel-marker-failed' }, 'warn')
      return
    }
    let updated
    try {
      updated = writeHandoff(dir, {
        ...active,
        phase: 'cancelled',
        cancelledAt: this.now(),
        cancelReasonCode: reasonCode,
        updatedAt: this.now(),
      })
    } catch {
      this.record('restart.cancelled', { runId: active.runId, reasonCode }, 'warn')
      return
    }
    this.record('restart.cancelled', { runId: active.runId, reasonCode })
    if (!updated.watchdogPid || !this.deps.isProcessAlive(updated.watchdogPid)) {
      try { archiveHandoff(dir, updated) } catch {}
    } else {
      this.scheduleExpiryCheck()
    }
  }

  async waitForWatchdogExit(pid, timeoutMs) {
    if (!pid) return true
    const deadline = this.now() + timeoutMs
    while (this.deps.isProcessAlive(pid) && this.now() < deadline) await this.sleep(Math.min(100, Math.max(0, deadline - this.now())))
    return !this.deps.isProcessAlive(pid)
  }

  async archiveTerminalIfDeadInternal() {
    const dir = this.dir()
    let active
    try { active = readActiveHandoff(dir).handoff } catch { return }
    if (!active || !RESTART_TERMINAL_PHASES.has(active.phase)) return
    if (active.watchdogPid && this.deps.isProcessAlive(active.watchdogPid)) {
      this.scheduleExpiryCheck()
      return
    }
    try {
      archiveHandoff(dir, active)
      if (active.phase === 'delivered') this.cleanupForceArtifactsForRun(active.runId, 'archive-delivered')
    } catch {
      this.record('restart.handoff_archive_failed', { runId: active.runId, reasonCode: 'archive-failed' }, 'warn')
    }
  }

  async finishWithoutWake(active, reasonCode, phase = 'skipped') {
    const dir = this.dir()
    const now = this.now()
    try { writeCancelMarker(dir, active.runId) } catch {}
    let updated
    try {
      updated = writeHandoff(dir, {
        ...active,
        phase,
        ...(phase === 'skipped' ? { skippedAt: now, skipReasonCode: reasonCode } : { failedAt: now, failureCode: reasonCode }),
        updatedAt: now,
      })
    } catch {
      this.record('restart.wake.failed', { runId: active.runId, errorCode: 'handoff-update-failed', reasonCode }, 'error')
      return
    }
    this.record(phase === 'skipped' ? 'restart.wake.skipped' : 'restart.wake.failed', { runId: active.runId, reasonCode })
    if (!updated.watchdogPid || !this.deps.isProcessAlive(updated.watchdogPid)) {
      try { archiveHandoff(dir, updated) } catch {}
    } else {
      this.scheduleExpiryCheck()
    }
  }

  scheduleExpiryCheck() {
    if (this.disposed || this.expiryTimer) return
    let active
    try { active = readActiveHandoff(this.dir()).handoff } catch { return }
    if (!active) return
    const remaining = Math.max(0, active.expiresAt - this.now()) + 100
    this.expiryTimer = this.setTimer(() => {
      this.expiryTimer = null
      void this.serial(async () => {
        if (this.disposed) return
        let current
        try { current = readActiveHandoff(this.dir()).handoff } catch { return }
        if (!current) return
        if (this.now() >= current.expiresAt) {
          if (RESTART_TERMINAL_PHASES.has(current.phase)) await this.archiveTerminalIfDeadInternal()
          else await this.expireActiveInternal('expired')
          return
        }
        this.scheduleExpiryCheck()
      })
    }, remaining)
  }

  async expireActiveInternal(reasonCode) {
    const dir = this.dir()
    const active = this.readActiveOrThrow(dir)
    if (!active || RESTART_TERMINAL_PHASES.has(active.phase)) return
    if (await this.forceTerminationStarted(active)) {
      this.record('restart.force_cancel_rejected', { runId: active.runId, operation: 'expire', reasonCode }, 'warn')
      return
    }
    const forcePending = this.forceWatcher !== null || fs.existsSync(forceGoFileForRun(active.runId, dir))
    this.stopForceWatcherSync('expired')
    if (forcePending) {
      try { writeForceAbortMarker(dir, active.runId) } catch {}
      removeForceGoSignal(dir, active.runId)
    }
    try { writeCancelMarker(dir, active.runId) } catch {}
    let updated
    try {
      updated = writeHandoff(dir, {
        ...active,
        phase: 'expired',
        expiredAt: this.now(),
        updatedAt: this.now(),
        failureCode: reasonCode || 'expired',
      })
    } catch {
      this.record('restart.expired', { runId: active.runId, reasonCode: 'update-failed' }, 'warn')
      return
    }
    this.record('restart.expired', { runId: active.runId, reasonCode })
    if (!updated.watchdogPid || !this.deps.isProcessAlive(updated.watchdogPid)) {
      try { archiveHandoff(dir, updated) } catch {}
    } else {
      this.scheduleExpiryCheck()
    }
  }

  async loadSupervisorState() {
    return this.readSupervisorState()
  }

  async resolveAgentForSession(sessionId) {
    if (typeof this.deps.resolveAgent === 'function') return unwrapAgent(await this.deps.resolveAgent(sessionId))
    try {
      const live = this.ctx?.agents?.get?.(sessionId)
      if (live) return live
    } catch {}
    const controller = this.ctx?.get?.('sessionController')
    if (typeof controller?.resolveAgent !== 'function') throw new Error('resolveAgent unavailable')
    return unwrapAgent(await controller.resolveAgent(sessionId))
  }

  async readTargetState(sessionId) {
    const controller = this.ctx?.get?.('sessionController') ?? this.ctx?.sessionController
    if (typeof controller?.state !== 'function') throw new Error('session state unavailable')
    return await controller.state({ sessionId }, AbortSignal.timeout(5000))
  }

  async waitForTargetIdle(handoff) {
    const deadline = this.now() + this.wakeLookupTimeoutMs
    const target = handoff.targetSessionId
    let firstIdleAt = null
    let lastReason = 'target-unavailable'
    while (true) {
      let state
      let supervisor
      try {
        supervisor = await this.loadSupervisorState()
        if (supervisor?.supervisor?.sessionId !== target) {
          return { ok: false, reasonCode: 'supervisor-changed' }
        }
        state = await this.readTargetState(target)
      } catch {
        lastReason = 'target-state-unavailable'
        if (this.now() >= deadline) return { ok: false, reasonCode: lastReason }
        await this.sleep(this.wakePollMs)
        continue
      }
      if (!state || typeof state !== 'object') {
        lastReason = 'target-state-unavailable'
        if (this.now() >= deadline) return { ok: false, reasonCode: lastReason }
        await this.sleep(this.wakePollMs)
        continue
      }
      if (state.running === true) return { ok: false, reasonCode: 'target-running' }
      if (countOf(state.queue) > 0 || countOf(state.pendingInput) > 0) return { ok: false, reasonCode: 'target-queued' }
      let agent
      try {
        agent = await this.resolveAgentForSession(target)
      } catch {
        lastReason = 'target-unavailable'
        if (this.now() >= deadline) return { ok: false, reasonCode: lastReason }
        await this.sleep(this.wakePollMs)
        continue
      }
      if (!agent) {
        lastReason = 'target-unavailable'
        if (this.now() >= deadline) return { ok: false, reasonCode: lastReason }
        await this.sleep(this.wakePollMs)
        continue
      }
      if (typeof agent.status !== 'string' || agent.status === '') return { ok: false, reasonCode: 'target-status-unknown' }
      if (agent.status === 'running') return { ok: false, reasonCode: 'target-running' }
      if (agent.status !== 'idle') return { ok: false, reasonCode: 'target-not-idle' }
      const pending = inboxPending(agent)
      if (!pending.known) return { ok: false, reasonCode: 'target-state-unknown' }
      if (pending.pending) return { ok: false, reasonCode: 'target-queued' }
      if (this.wakeIdleConfirmMs > 0) {
        if (firstIdleAt === null) firstIdleAt = this.now()
        else if (this.now() - firstIdleAt >= this.wakeIdleConfirmMs) {
          let confirmation
          try { confirmation = await this.readTargetState(target) } catch {
            lastReason = 'target-state-unavailable'
            if (this.now() >= deadline) return { ok: false, reasonCode: lastReason }
            await this.sleep(this.wakePollMs)
            continue
          }
          if (confirmation.running === true) return { ok: false, reasonCode: 'target-running' }
          if (countOf(confirmation.queue) > 0 || countOf(confirmation.pendingInput) > 0) return { ok: false, reasonCode: 'target-queued' }
          return { ok: true, agent }
        }
        await this.sleep(Math.min(this.wakeIdleConfirmMs, this.wakePollMs))
        continue
      }
      return { ok: true, agent }
    }
  }

  async loadDefaultMessageApis() {
    for (const specifier of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm/message']) {
      try {
        const module = await import(specifier)
        if (typeof module?.createUserMessage === 'function' && typeof module?.freezeMessage === 'function') {
          return { createUserMessage: module.createUserMessage, freezeMessage: module.freezeMessage }
        }
      } catch {}
    }
    try {
      const anchor = this.ctx?.get?.('profileContext')?.installAnchor
      if (typeof anchor === 'string' && anchor !== '') {
        const dshScope = path.dirname(path.dirname(anchor))
        for (const relative of [path.join('dsh-llm', 'lib', 'index.js'), path.join('dsh-llm', 'lib', 'types', 'index.js')]) {
          try {
            const module = await import(pathToFileURL(path.join(dshScope, relative)).href)
            if (typeof module?.createUserMessage === 'function' && typeof module?.freezeMessage === 'function') {
              return { createUserMessage: module.createUserMessage, freezeMessage: module.freezeMessage }
            }
          } catch {}
        }
      }
    } catch {}
    throw new RestartCoordinatorError('message-factory-unavailable', 'createUserMessage/freezeMessage are unavailable')
  }

  async deliverWakeDefault(agent, handoff) {
    const text = buildRestartWakeText(handoff)
    const stableMessageId = wakeMessageIdForRun(handoff.runId)
    const stableRequestId = requestIdForRun(handoff.runId)
    const usePromptFallback = async reasonCode => {
      const prompt = this.ctx?.get?.('sessionController')?.prompt ?? this.ctx?.sessionController?.prompt
      if (typeof prompt !== 'function') throw new RestartCoordinatorError('prompt-unavailable', 'sessionController.prompt is unavailable')
      this.record('restart.wake.prompt_fallback', { runId: handoff.runId, reasonCode })
      await prompt.call(this.ctx.get?.('sessionController') ?? this.ctx.sessionController, {
        requestId: stableRequestId,
        sessionId: handoff.targetSessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(15_000))
      return { method: 'prompt-fallback', messageId: stableMessageId, requestId: stableRequestId, mode: 'queue' }
    }
    if (typeof agent.followup !== 'function') return await usePromptFallback('followup-unavailable')
    let apis
    try {
      apis = typeof this.deps.loadMessageApis === 'function'
        ? await this.deps.loadMessageApis()
        : await this.loadDefaultMessageApis()
    } catch (error) {
      return await usePromptFallback('message-factory-unavailable')
    }
    if (typeof apis?.createUserMessage !== 'function' || typeof apis?.freezeMessage !== 'function') {
      return await usePromptFallback('message-factory-unavailable')
    }
    let message
    try {
      message = apis.createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: RESTART_SOURCE_KIND,
          form: RESTART_SOURCE_FORM,
          summary: RESTART_SOURCE_SUMMARY,
        },
      })
      if (!message) throw new Error('empty message')
      message = apis.freezeMessage({ ...message, id: stableMessageId })
    } catch (error) {
      return await usePromptFallback('message-create-failed')
    }
    try {
      agent.followup(message)
    } catch (error) {
      if (messagePendingInInbox(agent, stableMessageId)) {
        try { agent.wake?.() } catch {}
      } else {
        throw error
      }
    }
    const sessions = this.ctx?.get?.('sessions') ?? this.ctx?.sessions
    if (typeof sessions?.flush === 'function' && agent.session) {
      try {
        const flushed = await sessions.flush(agent.session)
        if (flushed === false) this.record('restart.wake.flush_failed', { runId: handoff.runId, errorCode: 'flush-false' }, 'warn')
      } catch {
        this.record('restart.wake.flush_failed', { runId: handoff.runId, errorCode: 'flush-threw' }, 'warn')
      }
    }
    return { method: 'notification', messageId: stableMessageId, requestId: stableRequestId, mode: 'queue' }
  }

  async deliverWake(agent, handoff) {
    if (typeof this.deps.deliverWake === 'function') return await this.deps.deliverWake(agent, handoff)
    return await this.deliverWakeDefault(agent, handoff)
  }

  async currentAgentIdle(sessionId) {
    let supervisorState
    try { supervisorState = await this.loadSupervisorState() } catch {
      return { ok: false, reasonCode: 'supervisor-state-unavailable' }
    }
    if (supervisorState?.supervisor?.sessionId !== sessionId) return { ok: false, reasonCode: 'supervisor-changed' }
    let state
    try { state = await this.readTargetState(sessionId) } catch { return { ok: false, reasonCode: 'target-state-unavailable' } }
    if (!state || typeof state !== 'object') return { ok: false, reasonCode: 'target-state-unavailable' }
    if (state.running === true) return { ok: false, reasonCode: 'target-running' }
    if (countOf(state.queue) > 0 || countOf(state.pendingInput) > 0) return { ok: false, reasonCode: 'target-queued' }
    let agent
    try { agent = await this.resolveAgentForSession(sessionId) } catch { return { ok: false, reasonCode: 'target-unavailable' } }
    if (!agent) return { ok: false, reasonCode: 'target-unavailable' }
    if (agent.status === 'running') return { ok: false, reasonCode: 'target-running' }
    if (agent.status !== 'idle') return { ok: false, reasonCode: 'target-not-idle' }
    const pending = inboxPending(agent)
    if (!pending.known) return { ok: false, reasonCode: 'target-state-unknown' }
    if (pending.pending) return { ok: false, reasonCode: 'target-queued' }
    return { ok: true, agent }
  }

  async deliverOnce(active, initialAgent) {
    if (this.disposed) return
    const dir = this.dir()
    const now = this.now()
    let claimed
    try {
      claimed = writeHandoff(dir, {
        ...active,
        phase: 'claimed',
        claimedAt: now,
        claimedByBootId: this.boot.bootId,
        wakeAttempts: 0,
        updatedAt: now,
      })
    } catch {
      this.record('restart.wake.failed', { runId: active.runId, errorCode: 'claim-failed' }, 'error')
      return
    }
    let agent = initialAgent
    let lastErrorCode = 'delivery-failed'
    for (let attempt = 1; attempt <= this.wakeMaxAttempts; attempt += 1) {
      if (this.disposed) return
      const idle = await this.currentAgentIdle(active.targetSessionId)
      if (!idle.ok) {
        await this.finishWithoutWake(claimed, idle.reasonCode, 'skipped')
        return
      }
      agent = idle.agent
      try {
        claimed = writeHandoff(dir, { ...claimed, wakeAttempts: attempt, updatedAt: this.now() })
      } catch {
        lastErrorCode = 'attempt-persist-failed'
        continue
      }
      let delivered
      try {
        if (this.disposed) return
        delivered = await this.deliverWake(agent, claimed)
      } catch (error) {
        lastErrorCode = safeErrorCode(error)
        this.record('restart.wake.delivery_attempt_failed', { runId: active.runId, wakeAttempts: attempt, errorCode: lastErrorCode }, 'warn')
        const pendingAfterFailure = inboxPending(agent)
        if (pendingAfterFailure.known && pendingAfterFailure.pending) {
          await this.finishWithoutWake(claimed, 'delivery-ambiguous-inbox-pending', 'failed')
          return
        }
        const afterFailure = await this.currentAgentIdle(active.targetSessionId)
        if (!afterFailure.ok) {
          await this.finishWithoutWake(claimed, 'delivery-ambiguous-target-busy', 'failed')
          return
        }
        if (attempt < this.wakeMaxAttempts) await this.sleep(this.wakeRetryDelayMs * attempt)
        continue
      }
      const method = ['notification', 'prompt-fallback', 'already-delivered'].includes(delivered?.method)
        ? delivered.method
        : 'notification'
      let final
      try {
        final = writeHandoff(dir, {
          ...claimed,
          phase: 'delivered',
          deliveredAt: this.now(),
          updatedAt: this.now(),
          deliveryMethod: method,
          wakeAttempts: attempt,
        })
      } catch {
        this.record('restart.wake.failed', { runId: active.runId, errorCode: 'delivered-persist-failed', wakeAttempts: attempt }, 'error')
        return
      }
      this.record('restart.wake.delivered', { runId: active.runId, method, mode: 'queue', wakeAttempts: attempt })
      try {
        archiveHandoff(dir, final)
        this.cleanupForceArtifactsForRun(final.runId, 'delivered')
      } catch {
        this.record('restart.handoff_archive_failed', { runId: active.runId, reasonCode: 'archive-failed' }, 'warn')
      }
      return
    }
    await this.finishWithoutWake(claimed, lastErrorCode, 'failed')
  }
}
