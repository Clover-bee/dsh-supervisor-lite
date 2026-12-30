import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Config } from '../lib/config.js'
import * as store from '../lib/store.js'
import * as runtimeModule from '../lib/restart-runtime.js'
import * as handoffModule from '../lib/restart-handoff.js'
import * as forceModule from '../lib/restart-force.js'
import * as coordinatorModule from '../lib/restart-coordinator.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restart-force-'))
const fixedNow = Date.now()
let checks = 0

async function check(name, fn) {
  try {
    await fn()
    checks += 1
    console.log(`ok ${checks} - ${name}`)
  } catch (error) {
    console.error(`FAIL - ${name}`)
    throw error
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function dirSet(name) {
  const base = path.join(root, name)
  const dir = path.join(base, 'state')
  const logDir = path.join(base, 'logs')
  const profileDir = path.join(base, 'profile')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  fs.mkdirSync(profileDir, { recursive: true })
  return { base, dir, logDir, profileDir }
}

function makeWorld(dirs) {
  const world = {
    supervisorId: 'sup',
    authority: 'full',
    agents: [
      { id: 'sup', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
      { id: 'w1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
    ],
    sessions: [{ id: 'sup' }, { id: 'w1' }],
    visible: [{ sessionId: 'sup', running: false }, { sessionId: 'w1', running: false }],
    states: {
      sup: { active: true, running: false, queue: [], pendingInput: [] },
      w1: { active: true, running: false, queue: [], pendingInput: [] },
    },
    jobs: [],
    schedule: [],
    tasks: { sup: [], w1: [] },
    teamEnabled: false,
    pendingApprovals: [],
    packageOperations: new Set(),
    installs: new Map(),
    missing: [],
    listErrors: {},
    promptCalls: [],
    flushCalls: [],
    profileDir: dirs.profileDir,
  }
  world.agents[0].session = world.sessions[0]
  world.agents[1].session = world.sessions[1]
  return world
}

function makeGateContext(world) {
  const missing = new Set(world.missing)
  const services = {
    agents: { list() { if (world.listErrors.agents) throw new Error('agents'); return world.agents } },
    sessions: {
      list() { if (world.listErrors.sessions) throw new Error('sessions'); return world.sessions },
      async flush(session) {
        world.flushCalls.push(session)
        if (world.listErrors.flush) throw new Error('flush')
        return world.flushResult === undefined ? true : world.flushResult
      },
    },
    sessionController: {
      async list() {
        if (world.listErrors.visible) throw new Error('visible')
        return { items: world.visible }
      },
      async state(request) {
        if (world.listErrors.state) throw new Error('state')
        const state = world.states[request.sessionId]
        if (!state) throw new Error('missing state')
        return state
      },
      async resolveAgent(sessionId) {
        const found = world.agents.find(agent => agent.id === sessionId)
        if (!found) throw new Error('missing agent')
        return found
      },
      async prompt(request) {
        world.promptCalls.push(request)
        return { accepted: true }
      },
    },
    jobs: { async list() { if (world.listErrors.jobs) throw new Error('jobs'); return world.jobs } },
    schedule: {
      async list() {
        if (world.listErrors.schedule) throw new Error('schedule')
        return { items: world.schedule, total: world.schedule.length }
      },
    },
    agentTeams: {
      isEnabled() {
        if (world.listErrors.teamEnabled) throw new Error('isEnabled')
        return world.teamEnabled !== false
      },
      listTasks(agent) {
        if (world.teamEnabled === false) {
          const error = new Error('TEAM_DISABLED')
          error.code = 'TEAM_DISABLED'
          throw error
        }
        return world.tasks[agent.id] ?? []
      },
    },
    pluginManager: { packageOperations: world.packageOperations, installs: world.installs },
    profileContext: { dir: world.profileDir },
  }
  const ctx = {
    get(name) {
      if (missing.has(name)) return undefined
      return services[name]
    },
  }
  ctx.agents = services.agents
  ctx.sessions = services.sessions
  ctx.sessionController = services.sessionController
  return ctx
}

function readDiagnostics(dir) {
  const file = path.join(dir, 'diagnostics.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

function makeHarness(dirs, world, options = {}) {
  const identity = options.identity ?? {
    mainPid: 1111,
    mainStartFileTimeUtc: '134429190971494597',
    exePath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    dshHome: root,
    powerShellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  }
  const events = options.events ?? []
  const alive = options.alive ?? new Set([4321])
  const spawnCalls = []
  const flushFileCalls = []
  const harness = { events, alive, spawnCalls, flushFileCalls, world, dirs, identity }
  const ctx = makeGateContext(world)
  harness.ctx = ctx
  harness.coordinator = coordinatorModule.createRestartCoordinator(ctx, {
    stateDir: dirs.dir,
    logDirectory: dirs.logDir,
    bootIdentity: { bootId: 'boot-a', hostPid: 1000, startedAt: 1 },
    getHostIdentity: async () => identity,
    getSupervisorState: () => ({ supervisor: { sessionId: 'sup' }, supervisorAuthority: 'full' }),
    listPendingApprovals: () => world.pendingApprovals,
    flushFiles: options.flushFiles ?? (async () => {
      flushFileCalls.push({ goPresent: fs.readdirSync(dirs.dir).some(name => name.endsWith('.go')) })
      return { synced: [], failed: [] }
    }),
    spawnStarter: async params => {
      spawnCalls.push(params)
      events.push({
        utc: new Date().toISOString(), event: 'ready', runId: params.runId, pid: 4321,
        mainPid: identity.mainPid, startFileTimeUtc: identity.mainStartFileTimeUtc,
      })
      return {
        receipt: {
          ok: true, watchdogPid: 4321, watchdogAlive: true, transport: 'Breakaway',
          mainPid: identity.mainPid, mainStartFileTimeUtc: identity.mainStartFileTimeUtc,
          mode: params.forceAfterIdle ? 'controlled-idle-force' : 'wait-only',
          forceAfterSeconds: 0, runId: params.runId,
        },
      }
    },
    deliverWake: options.deliverWake ?? (async (agent, handoff) => ({
      method: 'notification',
      messageId: handoffModule.wakeMessageIdForRun(handoff.runId),
      requestId: handoff.requestId,
      mode: 'queue',
    })),
    readWatchdogEvents: async () => events,
    isProcessAlive: pid => alive.has(pid),
    now: options.now,
    gateSamples: 1,
    gateIntervalMs: 0,
    readyTimeoutMs: 300,
    readyPollMs: 5,
    readyStabilityMs: 0,
    startupDelayMs: 3_600_000,
    identityAttempts: 1,
    identityRetryDelayMs: 0,
    infoTimeoutMs: 1000,
    startTimeoutMs: 1000,
    forceStableMs: options.forceStableMs ?? 25,
    forcePollMs: options.forcePollMs ?? 5,
    forceGoSettleMs: options.forceGoSettleMs ?? 0,
    forceGoTtlMs: options.forceGoTtlMs ?? 1500,
    wakeReadyTimeoutMs: options.wakeReadyTimeoutMs ?? 80,
    wakePollMs: options.wakePollMs ?? 5,
    wakeLookupTimeoutMs: options.wakeLookupTimeoutMs ?? 80,
    wakeIdleConfirmMs: options.wakeIdleConfirmMs ?? 0,
    wakeRetryDelayMs: options.wakeRetryDelayMs ?? 0,
    wakeMaxAttempts: options.wakeMaxAttempts ?? 3,
  })
  harness.execSup = { agent: world.agents[0] }
  harness.dispose = () => harness.coordinator.dispose()
  return harness
}

function armDeferredIdle(harness) {
  const idle = deferred()
  harness.world.agents[0].whenIdle = () => idle.promise
  harness.idle = idle
}

function makeHandoffFixture(dirs, overrides = {}) {
  const runId = overrides.runId ?? globalThis.crypto.randomUUID()
  const now = Date.now()
  return handoffModule.writeHandoff(dirs.dir, {
    version: 1,
    runId,
    requestId: handoffModule.requestIdForRun(runId),
    phase: 'armed',
    targetSessionId: 'sup',
    sourceBootId: 'boot-old',
    sourceHostPid: 2000,
    sourceMainPid: 1111,
    sourceMainStartFileTimeUtc: '134429190971494597',
    createdAt: now - 1000,
    updatedAt: now - 500,
    waitExpiresAt: now + 900_000,
    expiresAt: now + 1_200_000,
    reason: 'Delivered cleanup fixture',
    note: '',
    armedAt: now - 900,
    watchdogPid: 4321,
    watchdogTransport: 'Breakaway',
    watchdogReadyAt: now - 800,
    waitTimeoutSeconds: 900,
    ...overrides,
  })
}

function makeGoSignal(runId) {
  const now = Date.now()
  return {
    version: 1,
    runId,
    requestId: handoffModule.requestIdForRun(runId),
    mainPid: 1111,
    mainStartFileTimeUtc: '134429190971494597',
    sourceHostPid: 1000,
    createdAt: now - 1000,
    notBefore: now - 500,
    expiresAt: now + 60_000,
  }
}

function goFiles(dirs) {
  return fs.readdirSync(dirs.dir).filter(name => /^restart-force-.*\.go$/.test(name))
}

function forceDiag(dir, event) {
  return readDiagnostics(dir).filter(item => item.event === event)
}

runtimeModule.resetRestartRuntimeForTests()

await check('force config is default off, master-gated, and round-trips through the surface', async () => {
  const config = Config({})
  assert.equal(store.readConfigValue(config.restartCoordinator, null), false)
  assert.equal(store.readConfigValue(config.restartForceAfterIdle, null), false)
  assert.equal(runtimeModule.DEFAULT_RESTART_FORCE_AFTER_IDLE, false)
  runtimeModule.resetRestartRuntimeForTests()
  assert.equal(runtimeModule.getRestartRuntime().forceAfterIdle, false)
  runtimeModule.applyRestartRuntimeFromConfig({ restartCoordinator: false, restartForceAfterIdle: true, restartWindowMinutes: 15 })
  assert.equal(runtimeModule.getRestartRuntime().forceAfterIdle, false, 'force must not arm while the master switch is off')
  runtimeModule.applyRestartRuntimeFromConfig({ restartCoordinator: true, restartForceAfterIdle: false, restartWindowMinutes: 15 })
  assert.equal(runtimeModule.getRestartRuntime().forceAfterIdle, false)
  runtimeModule.applyRestartRuntimeFromConfig({ restartCoordinator: true, restartForceAfterIdle: true, restartWindowMinutes: 15 })
  assert.equal(runtimeModule.getRestartRuntime().forceAfterIdle, true)
  runtimeModule.resetRestartRuntimeForTests()
  assert.equal(runtimeModule.getRestartRuntime().forceAfterIdle, false)
})

await check('force go/abort files and strict go validation reject unsafe or malformed signals', async () => {
  const dirs = dirSet('protocol')
  const runId = '11111111-2222-4333-8444-555555555555'
  const goFile = forceModule.forceGoFileForRun(runId, dirs.dir)
  const abortFile = forceModule.forceAbortFileForRun(runId, dirs.dir)
  assert.equal(path.basename(goFile), `restart-force-${runId}.go`)
  assert.equal(path.basename(abortFile), `restart-force-${runId}.abort`)
  const signal = {
    version: 1,
    runId,
    requestId: handoffModule.requestIdForRun(runId),
    mainPid: 1111,
    mainStartFileTimeUtc: '134429190971494597',
    sourceHostPid: 1000,
    createdAt: fixedNow,
    notBefore: fixedNow + 1500,
    expiresAt: fixedNow + 11500,
  }
  const written = forceModule.writeForceGoSignal(dirs.dir, signal)
  assert.deepEqual(written, signal)
  assert.deepEqual(forceModule.readForceGoFile(goFile), signal)
  assert.equal(JSON.stringify(written).includes('reason'), false)
  assert.equal(JSON.stringify(written).includes('note'), false)
  for (const mutate of [
    raw => ({ ...raw, extra: true }),
    raw => ({ ...raw, version: 2 }),
    raw => ({ ...raw, requestId: `dsh-restart-wake:${'0'.repeat(8)}-2222-4333-8444-555555555555` }),
    raw => ({ ...raw, mainPid: 0 }),
    raw => ({ ...raw, mainStartFileTimeUtc: 'not-digits' }),
    raw => ({ ...raw, sourceHostPid: 0 }),
    raw => ({ ...raw, createdAt: raw.notBefore + 1 }),
    raw => ({ ...raw, notBefore: raw.createdAt - 1 }),
    raw => ({ ...raw, expiresAt: raw.notBefore }),
  ]) {
    assert.throws(() => forceModule.validateForceGo(mutate(signal)), error => error.code === 'force-go-invalid')
  }
  assert.equal(forceModule.readForceGoFile(path.join(dirs.dir, 'missing.go')), null)
  fs.writeFileSync(goFile, 'x'.repeat(4097))
  assert.throws(() => forceModule.readForceGoFile(goFile), error => error.code === 'force-go-invalid')
  const abortWritten = forceModule.writeForceAbortMarker(dirs.dir, runId)
  assert.equal(abortWritten, abortFile)
  assert.match(fs.readFileSync(abortFile, 'utf8'), new RegExp(runId))
  assert.equal(forceModule.removeForceGoSignal(dirs.dir, runId), true)
  assert.equal(fs.existsSync(goFile), false)
})

await check('force arm waits for supervisor idle, stable full-host idle, flushes before go, and emits exact fields', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('happy')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 35, forceGoSettleMs: 0, forceGoTtlMs: 3000 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Scheduled maintenance', note: 'Continue after wake.' }, h.execSup)
    assert.equal(result.ok, true)
    assert.equal(result.code, 'restart_armed')
    assert.equal(result.mode, 'controlled-idle-force')
    assert.equal(result.forceAfterIdle, true)
    assert.match(result.message, /controlled idle-force/i)
    assert.match(result.message, /non-graceful/i)
    assert.match(result.message, /may lose unflushed tail data/i)
    assert.match(result.message, /does not need to quit from the tray/i)
    assert.match(result.message, /Cancel is effective only before termination starts/i)
    assert.doesNotMatch(result.message, /DSH has been terminated|restart (already )?(completed|happened)/i)
    assert.equal(h.spawnCalls.length, 1)
    const params = h.spawnCalls[0]
    assert.equal(params.forceAfterIdle, true)
    assert.equal(path.isAbsolute(params.goFile), true)
    assert.equal(path.isAbsolute(params.abortFile), true)
    assert.notEqual(params.goFile, params.abortFile)
    const args = h.coordinator.starterArgs(h.identity, 15, result.runId, params.cancelFile, {
      starter: 'C:\\x\\Start-DshRelaunchWatchdog.ps1', watchdog: 'C:\\x\\DshRelaunchWatchdog.ps1', dir: 'C:\\x',
    }, { forceAfterIdle: true, goFile: params.goFile, abortFile: params.abortFile })
    assert.equal(args.includes('-ForceAfterIdle'), true)
    assert.equal(args[args.indexOf('-GoFile') + 1], params.goFile)
    assert.equal(args[args.indexOf('-AbortFile') + 1], params.abortFile)
    assert.equal(args.filter(item => item === '-Json').length, 1)
    const waitOnlyArgs = h.coordinator.starterArgs(h.identity, 15, result.runId, params.cancelFile, {
      starter: 'C:\\x\\Start-DshRelaunchWatchdog.ps1', watchdog: 'C:\\x\\DshRelaunchWatchdog.ps1', dir: 'C:\\x',
    }, { forceAfterIdle: false })
    assert.equal(waitOnlyArgs.includes('-ForceAfterIdle'), false)
    assert.equal(waitOnlyArgs.includes('-GoFile'), false)
    assert.equal(waitOnlyArgs.includes('-AbortFile'), false)

    await sleep(70)
    assert.equal(goFiles(dirs).length, 0, 'idle promise is still unresolved, so no go may be written')
    assert.ok(forceDiag(dirs.dir, 'restart.force_waiting').length >= 1)
    assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 0)
    assert.equal(fs.readdirSync(dirs.dir).some(name => name.endsWith('.abort')), false)

    const flushesBeforeIdle = h.flushFileCalls.length
    assert.ok(flushesBeforeIdle >= 1)
    assert.equal(h.flushFileCalls.every(item => item.goPresent === false), true)
    h.idle.resolve()
    await waitFor(() => goFiles(dirs).length === 1, 'go written after idle')
    const go = forceModule.readForceGoFile(params.goFile)
    assert.equal(go.version, 1)
    assert.equal(go.runId, result.runId)
    assert.equal(go.requestId, handoffModule.requestIdForRun(result.runId))
    assert.equal(go.mainPid, h.identity.mainPid)
    assert.equal(go.mainStartFileTimeUtc, h.identity.mainStartFileTimeUtc)
    assert.equal(go.sourceHostPid, 1000)
    assert.equal(go.createdAt <= go.notBefore && go.notBefore < go.expiresAt, true)
    assert.deepEqual(Object.keys(go).sort(), [
      'createdAt', 'expiresAt', 'mainPid', 'mainStartFileTimeUtc', 'notBefore', 'requestId', 'runId', 'sourceHostPid', 'version',
    ])
    assert.equal(h.flushFileCalls.length > flushesBeforeIdle, true, 'force path must fsync again before go')
    assert.equal(h.flushFileCalls.every(item => item.goPresent === false), true, 'no flush may happen after go writing')
    assert.ok(world.flushCalls.length >= 3, `expected initial plus all-session flushes, got ${world.flushCalls.length}`)
    assert.deepEqual([...new Set(world.flushCalls.map(item => item.id))].sort(), ['sup', 'w1'])
    const fileHandoff = handoffModule.readActiveHandoff(dirs.dir).handoff
    assert.equal(fileHandoff.phase, 'armed')
    assert.equal(forceDiag(dirs.dir, 'restart.armed')[0].mode, 'controlled-idle-force')
    assert.equal(forceDiag(dirs.dir, 'restart.armed')[0].forceAfterIdle, true)
    assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 1)
    assert.equal(forceDiag(dirs.dir, 'restart.force_aborted').length, 0)

    h.events.push({ utc: new Date().toISOString(), event: 'termination_started', runId: result.runId, pid: 4321 })
    await waitFor(() => h.coordinator.forceWatcher === null, 'force watcher clears on termination_started')
    const diag = readDiagnostics(dirs.dir)
    assert.equal(diag.some(item => item.event === 'restart.force_aborted'), false)
    assert.equal(JSON.stringify(diag).includes('Continue after wake.'), false)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('force never writes go while the supervisor reply is still running', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('not-idle')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 20, forceGoSettleMs: 0, forceGoTtlMs: 300 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Wait for idle' }, h.execSup)
    await sleep(100)
    assert.equal(goFiles(dirs).length, 0)
    assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 0)
    assert.equal(forceDiag(dirs.dir, 'restart.force_aborted').length, 0)
    assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.runId, result.runId)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('new activity during the idle wait aborts force without cancelling the wait-only fallback', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('activity')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 60, forceGoSettleMs: 0, forceGoTtlMs: 1000 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Check abort on activity' }, h.execSup)
    world.agents[1].status = 'running'
    h.idle.resolve()
    await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'activity abort diagnostic')
    const aborted = forceDiag(dirs.dir, 'restart.force_aborted')[0]
    assert.equal(aborted.reasonCode, 'activity')
    assert.match(String(aborted.blockers), /agent-running|session-running/)
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
    assert.deepEqual(goFiles(dirs), [])
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(result.runId, dirs.dir)), false)
    const active = handoffModule.readActiveHandoff(dirs.dir).handoff
    assert.equal(active.phase, 'armed')
    assert.equal(active.runId, result.runId)
    assert.equal(forceDiag(dirs.dir, 'restart.cancelled').length, 0)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('new activity during go settle removes go and aborts force before the watchdog may act', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('settle-abort')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 20, forceGoSettleMs: 700, forceGoTtlMs: 2500 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Check settle abort' }, h.execSup)
    h.idle.resolve()
    await waitFor(() => goFiles(dirs).length === 1, 'go written into settle window')
    const go = forceModule.readForceGoFile(h.spawnCalls[0].goFile)
    assert.equal(go.notBefore > Date.now(), true, 'test needs the go settle window')
    world.agents[1].status = 'running'
    await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'settle abort')
    const aborted = forceDiag(dirs.dir, 'restart.force_aborted')[0]
    assert.equal(aborted.reasonCode, 'activity')
    assert.deepEqual(goFiles(dirs), [])
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(result.runId, dirs.dir)), false)
    assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.phase, 'armed')
    assert.equal(forceDiag(dirs.dir, 'restart.cancelled').length, 0)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('cancel remains valid after go is written and before termination_started', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('cancel-before')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 20, forceGoSettleMs: 900, forceGoTtlMs: 2500 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Check pre-start cancel' }, h.execSup)
    h.idle.resolve()
    await waitFor(() => goFiles(dirs).length === 1, 'go written before cancel')
    assert.equal(h.events.some(item => item.event === 'termination_started'), false)
    const cancelled = await h.coordinator.cancelRestart({}, h.execSup)
    assert.equal(cancelled.code, 'restart_cancelled')
    assert.equal(cancelled.runId, result.runId)
    const active = handoffModule.readActiveHandoff(dirs.dir).handoff
    assert.equal(active.phase, 'cancelled')
    assert.equal(active.cancelReasonCode, 'user-request')
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(result.runId, dirs.dir)), true)
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
    assert.deepEqual(goFiles(dirs), [])
    assert.equal(h.events.some(item => item.event === 'termination_started'), false)
    assert.equal(JSON.stringify(goFiles(dirs)).includes('termination'), false)
    assert.equal(forceDiag(dirs.dir, 'restart.force_aborted').some(item => item.reasonCode === 'cancelled'), true)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('cancel is rejected once termination_started exists and leaves the armed handoff untouched', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('cancel-after')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 20, forceGoSettleMs: 0, forceGoTtlMs: 5000 })
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Check post-start cancel' }, h.execSup)
    h.idle.resolve()
    await waitFor(() => goFiles(dirs).length === 1, 'go written before cancel rejection')
    h.events.push({ utc: new Date().toISOString(), event: 'termination_started', runId: result.runId, pid: 4321 })
    await assert.rejects(
      () => h.coordinator.cancelRestart({}, h.execSup),
      error => error.code === 'force-started' && /no longer effective/i.test(error.message),
    )
    const active = handoffModule.readActiveHandoff(dirs.dir).handoff
    assert.equal(active.phase, 'armed')
    assert.equal(active.runId, result.runId)
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(result.runId, dirs.dir)), false)
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), false)
    await waitFor(() => h.coordinator.forceWatcher === null, 'watcher exits after termination evidence')
    assert.equal(forceDiag(dirs.dir, 'restart.force_cancel_rejected').length >= 1, true)
    assert.equal(forceDiag(dirs.dir, 'restart.force_aborted').length, 0)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('a go signal with no termination evidence is aborted and removed before any claim of restart', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('no-evidence')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world, { forceStableMs: 15, forceGoSettleMs: 0, forceGoTtlMs: 120 })
  armDeferredIdle(h)
  try {
    await h.coordinator.requestRestart({ reason: 'Check missing termination evidence' }, h.execSup)
    h.idle.resolve()
    await waitFor(() => goFiles(dirs).length === 1, 'go written before evidence timeout')
    await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'missing-evidence abort', 3000)
    const aborted = forceDiag(dirs.dir, 'restart.force_aborted')[0]
    assert.equal(aborted.reasonCode, 'no-termination-evidence')
    assert.deepEqual(goFiles(dirs), [])
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
    assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.phase, 'armed')
    assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 1)
    assert.equal(h.events.some(item => item.event === 'termination_started'), false)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('fsync or session flush failure aborts before go and never claims termination', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  {
    const dirs = dirSet('flush-fail')
    const world = makeWorld(dirs)
    let calls = 0
    const h = makeHarness(dirs, world, {
      forceStableMs: 20,
      flushFiles: async () => {
        calls += 1
        if (calls === 1) return { synced: [], failed: [] }
        return { synced: [], failed: ['state.json'] }
      },
    })
    armDeferredIdle(h)
    try {
      await h.coordinator.requestRestart({ reason: 'Check fsync failure' }, h.execSup)
      h.idle.resolve()
      await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'fsync abort')
      assert.equal(forceDiag(dirs.dir, 'restart.force_aborted')[0].reasonCode, 'fsync-failed')
      assert.deepEqual(goFiles(dirs), [])
      assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
      assert.equal(world.flushCalls.length, 1, 'force all-session flush must not run after failed data fsync')
      assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.phase, 'armed')
      assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 0)
    } finally {
      await h.dispose()
    }
  }
  {
    const dirs = dirSet('session-flush-fail')
    const world = makeWorld(dirs)
    const h = makeHarness(dirs, world, { forceStableMs: 20 })
    armDeferredIdle(h)
    try {
      await h.coordinator.requestRestart({ reason: 'Check session flush failure' }, h.execSup)
      world.flushResult = false
      h.idle.resolve()
      await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'session flush abort')
      assert.equal(forceDiag(dirs.dir, 'restart.force_aborted')[0].reasonCode, 'session-flush-failed')
      assert.deepEqual(goFiles(dirs), [])
      assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
      assert.equal(world.flushCalls.length >= 2, true)
      assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.phase, 'armed')
      assert.equal(forceDiag(dirs.dir, 'restart.force_go_written').length, 0)
    } finally {
      await h.dispose()
    }
  }
  runtimeModule.resetRestartRuntimeForTests()
})

await check('turning the force opt-in off aborts only force and leaves the wait-only arrangement armed', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('setting-off')
  const world = makeWorld(dirs)
  const h = makeHarness(dirs, world)
  armDeferredIdle(h)
  try {
    const result = await h.coordinator.requestRestart({ reason: 'Check setting off' }, h.execSup)
    runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: false })
    await h.coordinator.syncRuntime()
    await waitFor(() => forceDiag(dirs.dir, 'restart.force_aborted').length === 1, 'setting-disabled abort')
    assert.equal(forceDiag(dirs.dir, 'restart.force_aborted')[0].reasonCode, 'setting-disabled')
    assert.deepEqual(goFiles(dirs), [])
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(result.runId, dirs.dir)), false)
    assert.equal(fs.existsSync(h.spawnCalls[0].abortFile), true)
    assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.phase, 'armed')
    assert.equal(forceDiag(dirs.dir, 'restart.cancelled').length, 0)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('delivered handoff archives and removes same-run go/abort audit artifacts with diagnostics', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: true })
  const dirs = dirSet('cleanup-delivered')
  const world = makeWorld(dirs)
  const delivered = []
  const h = makeHarness(dirs, world, {
    deliverWake: async (agent, handoff) => {
      delivered.push(handoff.runId)
      return {
        method: 'notification',
        messageId: handoffModule.wakeMessageIdForRun(handoff.runId),
        requestId: handoff.requestId,
        mode: 'queue',
      }
    },
  })
  try {
    const handoff = makeHandoffFixture(dirs)
    const goFile = forceModule.forceGoFileForRun(handoff.runId, dirs.dir)
    const abortFile = forceModule.forceAbortFileForRun(handoff.runId, dirs.dir)
    forceModule.writeForceGoSignal(dirs.dir, makeGoSignal(handoff.runId))
    forceModule.writeForceAbortMarker(dirs.dir, handoff.runId)
    assert.equal(fs.existsSync(goFile), true)
    assert.equal(fs.existsSync(abortFile), true)

    await h.coordinator.deliverOnce(handoff, world.agents[0])
    assert.deepEqual(delivered, [handoff.runId])
    assert.equal(fs.existsSync(goFile), false, 'delivered run go artifact must be removed')
    assert.equal(fs.existsSync(abortFile), false, 'delivered run abort artifact must be removed')
    assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
    const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
    assert.equal(last.runId, handoff.runId)
    assert.equal(last.phase, 'delivered')
    const cleaned = forceDiag(dirs.dir, 'restart.force_cleanup')
    assert.equal(cleaned.length, 1)
    assert.equal(cleaned[0].runId, handoff.runId)
    assert.equal(cleaned[0].reasonCode, 'delivered')
    assert.equal(cleaned[0].removed, 'go,abort')
    assert.equal(cleaned[0].failed, '')
    assert.equal(forceDiag(dirs.dir, 'restart.force_cleanup_failed').length, 0)
  } finally {
    await h.dispose()
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('startup sweep cleans only delivered same-run leftovers and preserves active, unknown, and failed artifacts', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15, forceAfterIdle: false })
  try {
    // Delivered last + unknown run in the same directory: only delivered is cleaned.
    {
      const dirs = dirSet('cleanup-sync-delivered')
      const world = makeWorld(dirs)
      const h = makeHarness(dirs, world)
      try {
        const delivered = makeHandoffFixture(dirs)
        const now = Date.now()
        handoffModule.archiveHandoff(dirs.dir, {
          ...delivered,
          phase: 'delivered',
          claimedAt: now - 5,
          deliveredAt: now,
          wakeAttempts: 1,
          deliveryMethod: 'notification',
          updatedAt: now,
        })
        forceModule.writeForceGoSignal(dirs.dir, makeGoSignal(delivered.runId))
        forceModule.writeForceAbortMarker(dirs.dir, delivered.runId)
        const unknownRun = globalThis.crypto.randomUUID()
        forceModule.writeForceGoSignal(dirs.dir, makeGoSignal(unknownRun))
        forceModule.writeForceAbortMarker(dirs.dir, unknownRun)
        await h.coordinator.syncRuntime()
        assert.equal(fs.existsSync(forceModule.forceGoFileForRun(delivered.runId, dirs.dir)), false)
        assert.equal(fs.existsSync(forceModule.forceAbortFileForRun(delivered.runId, dirs.dir)), false)
        assert.equal(fs.existsSync(forceModule.forceGoFileForRun(unknownRun, dirs.dir)), true, 'unknown run go must be kept')
        assert.equal(fs.existsSync(forceModule.forceAbortFileForRun(unknownRun, dirs.dir)), true, 'unknown run abort must be kept')
        const cleaned = forceDiag(dirs.dir, 'restart.force_cleanup')
        assert.equal(cleaned.length, 1)
        assert.equal(cleaned[0].runId, delivered.runId)
        assert.equal(cleaned[0].reasonCode, 'sync')
        assert.equal(cleaned[0].removed, 'go,abort')
      } finally {
        await h.dispose()
      }
    }
    // An active armed run is never swept by the delivered-artifact cleanup.
    {
      const dirs = dirSet('cleanup-sync-active')
      const world = makeWorld(dirs)
      const h = makeHarness(dirs, world)
      try {
        const active = makeHandoffFixture(dirs)
        forceModule.writeForceGoSignal(dirs.dir, makeGoSignal(active.runId))
        forceModule.writeForceAbortMarker(dirs.dir, active.runId)
        await h.coordinator.syncRuntime()
        assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.runId, active.runId)
        assert.equal(fs.existsSync(forceModule.forceGoFileForRun(active.runId, dirs.dir)), true)
        assert.equal(fs.existsSync(forceModule.forceAbortFileForRun(active.runId, dirs.dir)), true)
        assert.equal(forceDiag(dirs.dir, 'restart.force_cleanup').length, 0)
      } finally {
        await h.dispose()
      }
    }
    // Failed/skipped/cancelled/expired terminal handoffs retain artifacts for diagnosis.
    for (const phase of ['failed', 'skipped', 'cancelled', 'expired']) {
      const dirs = dirSet(`cleanup-sync-${phase}`)
      const world = makeWorld(dirs)
      const h = makeHarness(dirs, world)
      try {
        const archived = makeHandoffFixture(dirs)
        const now = Date.now()
        const extra = phase === 'failed' ? { failedAt: now, failureCode: 'test-failed' }
          : phase === 'skipped' ? { skippedAt: now, skipReasonCode: 'test-skipped' }
            : phase === 'cancelled' ? { cancelledAt: now, cancelReasonCode: 'test-cancelled' }
              : { expiredAt: now, failureCode: 'test-expired' }
        handoffModule.archiveHandoff(dirs.dir, { ...archived, phase, updatedAt: now, ...extra })
        forceModule.writeForceGoSignal(dirs.dir, makeGoSignal(archived.runId))
        forceModule.writeForceAbortMarker(dirs.dir, archived.runId)
        await h.coordinator.syncRuntime()
        assert.equal(fs.existsSync(forceModule.forceGoFileForRun(archived.runId, dirs.dir)), true, `${phase} go must be kept`)
        assert.equal(fs.existsSync(forceModule.forceAbortFileForRun(archived.runId, dirs.dir)), true, `${phase} abort must be kept`)
        assert.equal(forceDiag(dirs.dir, 'restart.force_cleanup').length, 0)
      } finally {
        await h.dispose()
      }
    }
  } finally {
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('watchdog/starter contain the opt-in verified-tree protocol and no name-based kill', async () => {
  const watchdog = fs.readFileSync(path.join(here, '..', 'scripts', 'restart', 'DshRelaunchWatchdog.ps1'), 'utf8')
  const starter = fs.readFileSync(path.join(here, '..', 'scripts', 'restart', 'Start-DshRelaunchWatchdog.ps1'), 'utf8')
  const coordinator = fs.readFileSync(path.join(here, '..', 'lib', 'restart-coordinator.js'), 'utf8')
  assert.equal(/taskkill|Stop-Process/i.test(watchdog), false)
  assert.equal((watchdog.match(/\.Kill\(\)/g) ?? []).length, 1)
  assert.equal(/\.Kill\([^)]*true|Kill\(\)\s*;.*Get-Process -Name|Get-Process\s+-Name/i.test(watchdog), false)
  assert.match(watchdog, /\[switch\]\$ForceAfterIdle/)
  assert.match(watchdog, /\[string\]\$GoFile/)
  assert.match(watchdog, /\[string\]\$AbortFile/)
  assert.match(watchdog, /ValidateSet\(0\)/)
  assert.match(watchdog, /\[IO\.Path\]::IsPathRooted\(\$GoFile\)/)
  assert.match(watchdog, /\[IO\.Path\]::IsPathRooted\(\$AbortFile\)/)
  assert.match(watchdog, /function Exit-IfCancelled \{[\s\S]*?if \(\$script:ForceActionStarted\) \{ return \}/)
  assert.match(watchdog, /function Read-StrictForceGo/)
  assert.match(watchdog, /force_go_unknown_field/)
  assert.match(watchdog, /force_go_missing_/)
  assert.match(watchdog, /force_go_runid_mismatch/)
  assert.match(watchdog, /force_go_requestid_mismatch/)
  assert.match(watchdog, /force_go_mainpid_mismatch/)
  assert.match(watchdog, /force_go_start_mismatch/)
  assert.match(watchdog, /force_go_expired/)
  assert.match(watchdog, /force_signal_received/)
  assert.match(watchdog, /force_aborted/)
  assert.match(watchdog, /function Get-TargetTreeSnapshot/)
  assert.match(watchdog, /ParentProcessId/)
  assert.match(watchdog, /tree_unstable/)
  assert.match(watchdog, /tree_root_identity_mismatch/)
  assert.match(watchdog, /identity_mismatch/)
  assert.match(watchdog, /process_lingered/)
  assert.match(watchdog, /host-not-alive/)
  assert.match(watchdog, /host-not-in-target-tree/)
  assert.match(watchdog, /DshRelaunchWatchdog\\\.ps1\|Start-DshRelaunchWatchdog\\\.ps1/)
  assert.match(watchdog, /Sort-Object @\{ Expression = \{ \[int\]\$_.depth \}; Descending = \$true \}/)
  const startedAt = watchdog.indexOf("Write-WatchdogEvent 'termination_started'")
  const flagAt = watchdog.indexOf('$script:ForceActionStarted = $true')
  const killAt = watchdog.indexOf('$process.Kill()')
  const completedAt = watchdog.indexOf("Write-WatchdogEvent 'termination_completed'")
  const failedAt = watchdog.indexOf("Write-WatchdogEvent 'termination_failed'")
  assert.ok(flagAt > 0 && startedAt > flagAt && killAt > startedAt && completedAt > killAt && failedAt > killAt)
  assert.match(watchdog, /termination_failed[\s\S]*?Save-RelaunchState -StartedUtc \$failedUtc -Outcome 'force-termination-failed'[\s\S]*?exit \$exitCode/)
  assert.equal(/restart-handoff\.json|readHandoffFile/.test(watchdog), false)
  assert.match(starter, /\[switch\]\$ForceAfterIdle/)
  assert.match(starter, /\[string\]\$GoFile/)
  assert.match(starter, /\[string\]\$AbortFile/)
  assert.match(starter, /'\s*-ForceAfterIdle'/)
  assert.match(starter, /'-GoFile'/)
  assert.match(starter, /'-AbortFile'/)
  assert.match(starter, /return \$parent/)
  assert.match(starter, /\$insideDshChain = \$true/)
  assert.match(starter, /\$current = \$parent/)
  assert.match(starter, /^            continue$/m)
  assert.match(starter, /if \(\$insideDshChain\) \{ break \}/)
  assert.match(starter, /Skip excluded DSH Host\/runner children only while the DSH/)
  assert.match(starter, /return \$null/)
  assert.equal(/\$candidate/.test(starter), false)
  assert.match(starter, /mode = \$watchdogMode/)
  assert.match(starter, /CREATE_BREAKAWAY_FROM_JOB/)
  assert.equal(/taskkill|Stop-Process|Get-Process\s+-Name/i.test(starter), false)
  assert.equal(/D:\\workspace|C:\\Users\\/.test(watchdog + starter), false)
  const hashes = {
    'Start-DshRelaunchWatchdog.ps1': createHash('sha256').update(starter).digest('hex'),
    'DshRelaunchWatchdog.ps1': createHash('sha256').update(watchdog).digest('hex'),
  }
  assert.equal(hashes['Start-DshRelaunchWatchdog.ps1'], coordinatorModule.BUNDLED_SCRIPT_SHA256['Start-DshRelaunchWatchdog.ps1'])
  assert.equal(hashes['DshRelaunchWatchdog.ps1'], coordinatorModule.BUNDLED_SCRIPT_SHA256['DshRelaunchWatchdog.ps1'])
  const preset = fs.readFileSync(path.join(here, '..', 'preset.js'), 'utf8')
  assert.match(preset, /superseding the tool description's wait-only\/manual-quit wording/)
  assert.match(preset, /one-time go signal/)
  assert.match(preset, /force-terminates only this verified DSH process tree/)
  assert.match(preset, /after it starts cancellation has no effect/)
  assert.match(preset, /DSH is never killed\. The user must still quit DSH once/)
  assert.match(coordinator, /exemptSupervisorRunning: false/)
  assert.match(coordinator, /forceAfterIdle/)
  assert.match(coordinator, /RESTART_FORCE_STABLE_MS = 5_000/)
})

fs.rmSync(root, { recursive: true, force: true })
console.log(`restart-force-tests: ${checks} checks passed`)
