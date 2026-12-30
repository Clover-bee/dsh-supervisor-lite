/**
 * Fail-closed, whole-machine idle gate for opt-in restart preparation.
 *
 * Only checks with fixed codes leave this module. No session titles, prompts,
 * paths, command lines, or other user text become diagnostics or tool output.
 * The supervisor's own in-flight tool turn is the one running state that is
 * intentionally ignored; its pending inbox and pending input are still checked.
 */
import fs from 'node:fs'
import path from 'node:path'
import { listPendingApprovals } from './approval.js'
import { stateDir } from './store.js'

export const RESTART_GATE_SAMPLES = 3
export const RESTART_GATE_INTERVAL_MS = 500
const CHECK_TIMEOUT_MS = 5000
const TERMINAL_JOB_STATUSES = new Set(['completed', 'killed', 'failed'])
const TERMINAL_TASK_STATUSES = new Set(['completed', 'deleted'])
const KNOWN_SCHEDULE_STATUSES = new Set(['active', 'paused', 'ended'])
const REQUIRED_SERVICES = ['agents', 'sessions', 'sessionController', 'jobs', 'schedule', 'agentTeams', 'pluginManager']

function getService(ctx, name) {
  try {
    const value = ctx?.get?.(name)
    if (value !== undefined && value !== null) return value
  } catch {}
  try { return ctx?.[name] } catch { return undefined }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function randomId() {
  try { return globalThis.crypto?.randomUUID?.() ?? 'rst' } catch { return 'rst' }
}

function sleep(ms, provided) {
  if (!(ms > 0)) return Promise.resolve()
  if (typeof provided === 'function') return Promise.resolve(provided(ms))
  return defaultSleep(ms)
}

async function withTimeout(promise, signal) {
  if (!signal) return await promise
  let timer
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), CHECK_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function arrayLength(value) {
  if (Array.isArray(value)) return value.length
  if (Array.isArray(value?.items)) return value.items.length
  return null
}

function inboxPending(agent) {
  let inbox
  try { inbox = agent?.inbox } catch { return { known: false, pending: false } }
  if (!inbox || typeof inbox !== 'object') return { known: false, pending: false }
  const turn = arrayLength(inbox.nextTurn)
  const step = arrayLength(inbox.nextStep)
  if (turn === null && step === null) return { known: false, pending: false }
  return { known: true, pending: (turn ?? 0) > 0 || (step ?? 0) > 0 }
}

/** One instantaneous gate sample. All blockers are fixed, content-free codes. */
export async function checkRestartGate(ctx, options = {}) {
  const blockers = new Set()
  const add = code => blockers.add(code)
  const supervisorId = typeof options.supervisorId === 'string' ? options.supervisorId : ''
  // The tool-time gate runs inside the supervisor's own tool turn, so that
  // one running state is expected. The idle-force watcher sets this false and
  // must see the canonical supervisor idle too.
  const ignoreSupervisorRunning = options.exemptSupervisorRunning !== false
  if (!supervisorId) add('supervisor-unavailable')

  // Re-read the canonical state before each sample: the supervisor can be
  // rebuilt or switched to read-only while the stable window is being sampled.
  let observedState = null
  if (typeof options.getState === 'function') {
    try {
      const fresh = options.getState()
      observedState = fresh && typeof fresh === 'object' ? fresh : null
      if (!fresh || fresh.supervisor?.sessionId !== supervisorId) add('supervisor-changed')
      else if (fresh.supervisorAuthority === 'readonly') add('supervisor-readonly')
    } catch {
      add('supervisor-state-unavailable')
    }
  }

  const services = {}
  for (const name of REQUIRED_SERVICES) {
    const service = getService(ctx, name)
    if (!service) add(`service-unavailable:${name}`)
    else services[name] = service
  }

  let agents = []
  let liveSessions = []
  let visibleItems = []
  if (services.agents) {
    try {
      agents = services.agents.list()
      if (!Array.isArray(agents)) throw new Error('invalid agent list')
    } catch {
      agents = []
      add('agents-list-unavailable')
    }
  }
  if (services.sessions) {
    try {
      liveSessions = services.sessions.list()
      if (!Array.isArray(liveSessions)) throw new Error('invalid session list')
    } catch {
      liveSessions = []
      add('sessions-list-unavailable')
    }
  }
  if (services.sessionController) {
    try {
      if (typeof services.sessionController.list !== 'function') throw new Error('missing list')
      const listed = await withTimeout(
        services.sessionController.list({}, AbortSignal.timeout(CHECK_TIMEOUT_MS)),
        AbortSignal.timeout(CHECK_TIMEOUT_MS),
      )
      if (Array.isArray(listed)) visibleItems = listed
      else if (Array.isArray(listed?.items)) visibleItems = listed.items
      else throw new Error('invalid visible session list')
    } catch {
      visibleItems = []
      add('session-list-unavailable')
    }
  }

  // A visible session marked running needs no live agent lookup. This catches
  // a turn that the live agent list has not surfaced yet.
  for (const item of visibleItems) {
    if (!item || typeof item !== 'object') continue
    const itemId = typeof item.sessionId === 'string' ? item.sessionId : item.id
    if (item.running === true && (itemId !== supervisorId || !ignoreSupervisorRunning)) add('session-running')
    if (arrayLength(item.queue) > 0) add('session-queue')
    if (arrayLength(item.pendingInput) > 0) add('session-pending-input')
  }

  const liveIds = new Set()
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string' || agent.id === '') {
      add('agent-identity-unknown')
      continue
    }
    liveIds.add(agent.id)
    const self = agent.id === supervisorId
    if (typeof agent.status !== 'string' || agent.status === '') {
      add('agent-status-unknown')
    } else if (agent.status === 'running') {
      if (!self || !ignoreSupervisorRunning) add('agent-running')
    } else if (agent.status !== 'idle') {
      add('agent-not-idle')
    }
    const pending = inboxPending(agent)
    if (!pending.known) add('agent-inbox-unknown')
    else if (pending.pending) add('agent-inbox-pending')
  }
  for (const session of liveSessions) {
    if (typeof session?.id === 'string' && session.id !== '') liveIds.add(session.id)
  }

  if (services.sessionController) {
    if (typeof services.sessionController.state !== 'function') {
      add('session-state-unavailable')
    } else {
      for (const id of liveIds) {
        try {
          const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
          const state = await withTimeout(services.sessionController.state({ sessionId: id }, signal), signal)
          if (!state || typeof state !== 'object') throw new Error('invalid state')
          if ((id !== supervisorId || !ignoreSupervisorRunning) && state.running === true) add('session-running')
          if (arrayLength(state.queue) > 0) add('session-queue')
          if (arrayLength(state.pendingInput) > 0) add('session-pending-input')
          if ((id !== supervisorId || !ignoreSupervisorRunning) && state.active !== true && state.running === true) add('session-running')
          if (state.active === true && typeof state.running !== 'boolean') add('session-state-unknown')
        } catch {
          add('session-state-unavailable')
        }
      }
    }
  }

  try {
    const pending = typeof options.listPendingApprovals === 'function'
      ? options.listPendingApprovals()
      : listPendingApprovals()
    if (!Array.isArray(pending)) add('pending-approvals-unknown')
    else if (pending.length > 0) add('pending-approval')
  } catch {
    add('pending-approvals-unavailable')
  }

  if (services.jobs) {
    try {
      if (typeof services.jobs.list !== 'function') throw new Error('missing list')
      const jobs = await withTimeout(services.jobs.list(), AbortSignal.timeout(CHECK_TIMEOUT_MS))
      if (!Array.isArray(jobs)) throw new Error('invalid job list')
      for (const job of jobs) {
        const status = typeof job?.status === 'string' ? job.status : ''
        if (status === '') add('job-status-unknown')
        else if (!TERMINAL_JOB_STATUSES.has(status)) add('job-active')
      }
    } catch {
      add('jobs-state-unavailable')
    }
  }

  if (services.schedule) {
    try {
      if (typeof services.schedule.list !== 'function') throw new Error('missing list')
      const listed = await withTimeout(
        services.schedule.list({ limit: 500 }),
        AbortSignal.timeout(CHECK_TIMEOUT_MS),
      )
      if (!listed || !Array.isArray(listed.items)) throw new Error('invalid schedule list')
      if (Number.isFinite(listed.total) && listed.total > listed.items.length) add('schedule-state-unknown')
      const scheduleNow = Date.now()
      const ownedScheduleIds = new Set((Array.isArray(observedState?.scheduleTasks) ? observedState.scheduleTasks : [])
        .filter(entry => entry && String(entry.supervisorId) === supervisorId && typeof entry.id === 'string' && entry.id !== '')
        .map(entry => entry.id))
      for (const item of listed.items) {
        if (!KNOWN_SCHEDULE_STATUSES.has(item?.status)) add('schedule-status-unknown')
        if (item?.status === 'active' || item?.executionActive === true) {
          // A future task owned by this supervisor is deferred safely across a
          // planned restart by DSH's durable Schedule service. It must not
          // block restart forever. Due/executing tasks and tasks targeting
          // other Sessions still block.
          const ownFuture = item?.status === 'active'
            && item?.executionActive !== true
            && ownedScheduleIds.has(String(item?.id ?? ''))
            && item?.target?.kind === 'session'
            && String(item?.target?.sessionId) === supervisorId
            && typeof item?.scheduledAt === 'string'
            && Number.isFinite(Date.parse(item.scheduledAt))
            && Date.parse(item.scheduledAt) > scheduleNow
          if (!ownFuture) add('schedule-active')
        }
      }
    } catch {
      add('schedule-state-unavailable')
    }
  }

  if (services.agentTeams) {
    const team = services.agentTeams
    // DSH's TeamTaskBoard.list() intentionally throws TEAM_DISABLED when the
    // caller's root has not opted into Agent Teams; it does not return [].
    // Ask the official isEnabled() first and never probe listTasks for a
    // Team-disabled tree. Only a real Team-enabled tree can own task work.
    if (typeof team.isEnabled !== 'function' || typeof team.listTasks !== 'function') {
      add('team-tasks-unavailable')
    } else {
      for (const agent of agents) {
        if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string') continue
        let enabled
        try {
          // isEnabled is synchronous in DSH 0.4.0-rc.1; await also tolerates an
          // async-compatible implementation without changing the contract.
          enabled = await team.isEnabled(agent)
        } catch {
          add('team-tasks-unavailable')
          break
        }
        if (enabled === false) continue
        if (enabled !== true) {
          // Unknown state is never fresh/idle evidence.
          add('team-tasks-unavailable')
          break
        }
        let tasks
        try {
          tasks = await team.listTasks(agent)
        } catch {
          add('team-tasks-unavailable')
          break
        }
        if (!Array.isArray(tasks)) {
          add('team-tasks-unavailable')
          break
        }
        for (const task of tasks) {
          const status = typeof task?.status === 'string' ? task.status : ''
          if (!['pending', 'in_progress', 'completed', 'deleted'].includes(status)) add('team-task-status-unknown')
          else if (!TERMINAL_TASK_STATUSES.has(status)) add('team-task-active')
        }
      }
    }
  }

  if (services.pluginManager) {
    for (const field of ['packageOperations', 'installs', 'packageLocks', 'operations']) {
      try {
        const value = services.pluginManager[field]
        if (value && typeof value.size === 'number' && value.size > 0) add('plugin-operation-active')
      } catch {}
    }
    let profileDir = ''
    try {
      const profile = getService(ctx, 'profileContext')
      profileDir = typeof profile?.dir === 'string' ? profile.dir : ''
    } catch {}
    if (profileDir === '') add('profile-context-unavailable')
    else {
      try {
        if (fs.existsSync(path.join(profileDir, 'package.json.lock'))) add('plugin-operation-lock')
      } catch {
        add('plugin-lock-state-unknown')
      }
    }
  }

  // The plugin's own state lock is a transient local write operation. A stale
  // lock still blocks rather than guessing that it is abandoned.
  try {
    const dir = options.dir || stateDir()
    if (fs.existsSync(path.join(dir, 'state.lock'))) add('supervisor-state-lock')
  } catch {
    add('supervisor-lock-state-unknown')
  }

  if (options.extraBlockers) {
    for (const code of options.extraBlockers) {
      if (typeof code === 'string' && code !== '') add(code)
    }
  }
  const sorted = [...blockers].sort()
  return { ok: sorted.length === 0, blockers: sorted, codes: sorted, checkedAt: Date.now(), checkId: randomId() }
}

/**
 * Require consecutive clean samples for a short stable window. A busy sample
 * returns immediately; only a clean first sample is followed by stability
 * waits. Tests inject samples/intervalMs/sleep to avoid real delays.
 */
export async function checkStableRestartGate(ctx, options = {}) {
  const samples = Number.isInteger(options.samples) && options.samples >= 1 ? options.samples : RESTART_GATE_SAMPLES
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs >= 0
    ? options.intervalMs
    : RESTART_GATE_INTERVAL_MS
  let last = null
  for (let index = 0; index < samples; index += 1) {
    last = await checkRestartGate(ctx, { ...options, extraBlockers: options.extraBlockers })
    if (!last.ok) return { ...last, samplesChecked: index + 1 }
    if (index < samples - 1) await sleep(intervalMs, options.sleep)
  }
  return { ...last, samplesChecked: samples }
}
