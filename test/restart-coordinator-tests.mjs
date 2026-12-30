// Opt-in restart coordination, wait-only watchdog evidence, and one-shot wake.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Config } from '../lib/config.js'
import * as store from '../lib/store.js'
import * as coordinatorModule from '../lib/restart-coordinator.js'
import * as handoffModule from '../lib/restart-handoff.js'
import * as gateModule from '../lib/restart-gate.js'
import * as runtimeModule from '../lib/restart-runtime.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-'))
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

function dirSet(tag) {
  const base = path.join(root, tag)
  const dir = path.join(base, 'state')
  const logDir = path.join(base, 'logs')
  const profileDir = path.join(base, 'profile')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  fs.mkdirSync(profileDir, { recursive: true })
  return { base, dir, logDir, profileDir }
}

function makeWorld(dirs, extra = {}) {
  const world = {
    supervisorId: 'sup',
    authority: 'full',
    agents: [
      { id: 'sup', status: 'running', inbox: { nextTurn: [], nextStep: [] } },
      { id: 'w1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
    ],
    sessions: [{ id: 'sup' }, { id: 'w1' }],
    visible: [{ sessionId: 'sup', running: true }, { sessionId: 'w1', running: false }],
    states: {
      sup: { active: true, running: true, queue: [], pendingInput: [] },
      w1: { active: true, running: false, queue: [], pendingInput: [] },
    },
    jobs: [{ id: 'job-1', status: 'completed' }],
    schedule: [{ id: 'sch-1', status: 'ended', executionActive: false }],
    scheduleTasks: [],
    tasks: { sup: [{ status: 'completed' }], w1: [] },
    teamEnabled: true,
    pendingApprovals: [],
    packageOperations: new Set(),
    installs: new Map(),
    missing: [],
    listErrors: {},
    taskFn: null,
    promptCalls: [],
    flushCalls: [],
    ...extra,
  }
  if (!world.profileDir) world.profileDir = dirs.profileDir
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
        if (world.listErrors.prompt) throw new Error('prompt')
        return { accepted: true }
      },
    },
    jobs: { async list() { if (world.listErrors.jobs) throw new Error('jobs'); return world.jobs } },
    schedule: {
      async list() {
        if (world.listErrors.schedule) throw new Error('schedule')
        return { items: world.schedule, total: world.scheduleTotal ?? world.schedule.length }
      },
    },
    agentTeams: {
      isEnabled(agent) {
        if (world.listErrors.teamEnabled) throw new Error('isEnabled')
        return world.teamEnabled !== false
      },
      listTasks(agent) {
        if (world.listErrors.tasks) throw new Error('tasks')
        if (world.teamEnabled === false) {
          const error = new Error('enable Agent Teams for this Session before using the task board')
          error.code = 'TEAM_DISABLED'
          throw error
        }
        if (typeof world.taskFn === 'function') return world.taskFn(agent)
        return world.tasks[agent.id] ?? []
      },
    },
    pluginManager: {
      packageOperations: world.packageOperations,
      installs: world.installs,
    },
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

function gateOptions(world, dir, extra = {}) {
  return {
    supervisorId: world.supervisorId,
    getState: () => ({ supervisor: { sessionId: world.supervisorId }, supervisorAuthority: world.authority, scheduleTasks: world.scheduleTasks }),
    dir,
    listPendingApprovals: () => world.pendingApprovals,
    samples: 1,
    intervalMs: 0,
    ...extra,
  }
}

function makeHandoff(overrides = {}) {
  const runId = overrides.runId ?? randomUUID()
  const now = overrides.now ?? fixedNow
  const base = {
    version: 1,
    runId,
    requestId: handoffModule.requestIdForRun(runId),
    phase: 'armed',
    targetSessionId: 'sup',
    sourceBootId: 'boot-a',
    sourceHostPid: 1000,
    sourceMainPid: 1111,
    sourceMainStartFileTimeUtc: '134429190971494597',
    createdAt: now - 1000,
    updatedAt: now - 100,
    waitExpiresAt: now + 900_000,
    expiresAt: now + 1_200_000,
    reason: 'Scheduled maintenance',
    note: 'Continue verification after waking',
    armedAt: now - 500,
    watchdogPid: 4321,
    watchdogTransport: 'Breakaway',
    waitTimeoutSeconds: 900,
    watchdogReadyAt: now - 400,
  }
  const merged = { ...base, ...overrides }
  return { ...merged, requestId: handoffModule.requestIdForRun(runId) }
}

function writeSeed(dir, overrides = {}) {
  return handoffModule.writeHandoff(dir, makeHandoff(overrides))
}

function createHarness(dirs, world, options = {}) {
  const boot = options.boot ?? { bootId: 'boot-a', hostPid: 1000, startedAt: 1 }
  const identity = options.identity ?? {
    mainPid: 1111,
    mainStartFileTimeUtc: '134429190971494597',
    exePath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
    dshHome: root,
    powerShellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  }
  const ctx = makeGateContext(world)
  const events = options.events ?? []
  const spawnCalls = []
  const deliverCalls = []
  const alive = options.alive ?? new Set([4321])
  const watchdogPid = options.watchdogPid ?? 4321
  const harness = { events, spawnCalls, deliverCalls, alive, boot, identity, ctx, world, dirs }
  const spawnDefault = async params => {
    spawnCalls.push(params)
    if (options.spawnError) throw options.spawnError
    events.push({
      utc: new Date().toISOString(), event: 'ready', runId: params.runId, pid: watchdogPid,
      mainPid: params.identity.mainPid, startFileTimeUtc: params.identity.mainStartFileTimeUtc,
    })
    return {
      receipt: {
        ok: true, watchdogPid, watchdogAlive: true, transport: 'Breakaway',
        mainPid: params.identity.mainPid, mainStartFileTimeUtc: params.identity.mainStartFileTimeUtc,
        mode: 'wait-only', forceAfterSeconds: 0, runId: params.runId,
      },
    }
  }
  const coordinator = coordinatorModule.createRestartCoordinator(ctx, {
    stateDir: dirs.dir,
    logDirectory: dirs.logDir,
    bootIdentity: boot,
    scriptDir: path.join(here, '..', 'scripts', 'restart'),
    getHostIdentity: options.getHostIdentity ?? (async () => identity),
    getSupervisorState: options.getSupervisorState ?? (() => ({
      supervisor: { sessionId: world.supervisorId },
      supervisorAuthority: world.authority,
    })),
    listPendingApprovals: () => world.pendingApprovals,
    flushFiles: options.flushFiles ?? (async () => ({ synced: [], failed: [] })),
    spawnStarter: options.spawnStarter ?? spawnDefault,
    readWatchdogEvents: options.readWatchdogEvents ?? (async () => events),
    isProcessAlive: options.isProcessAlive ?? (pid => alive.has(pid)),
    deliverWake: options.deliverWake ?? (async (agent, handoff) => {
      deliverCalls.push({ agentId: agent.id, runId: handoff.runId, target: handoff.targetSessionId })
      return { method: 'notification', messageId: handoffModule.wakeMessageIdForRun(handoff.runId), requestId: handoff.requestId, mode: 'queue' }
    }),
    loadMessageApis: options.loadMessageApis,
    resolveAgent: options.resolveAgent,
    now: options.now,
    gateSamples: 1,
    gateIntervalMs: 0,
    readyTimeoutMs: options.readyTimeoutMs ?? 200,
    readyPollMs: 10,
    readyStabilityMs: 0,
    armReadyTimeoutMs: 200,
    wakeReadyTimeoutMs: options.wakeReadyTimeoutMs ?? 40,
    wakePollMs: options.wakePollMs ?? 5,
    wakeLookupTimeoutMs: options.wakeLookupTimeoutMs ?? 60,
    wakeIdleConfirmMs: 0,
    wakeRetryDelayMs: 0,
    wakeMaxAttempts: options.wakeMaxAttempts ?? 3,
    startupDelayMs: 3_600_000,
    identityAttempts: 1,
    identityRetryDelayMs: 0,
    infoTimeoutMs: 1000,
    startTimeoutMs: 1000,
  })
  harness.coordinator = coordinator
  harness.dispose = () => coordinator.dispose()
  return harness
}

function ensureWakeWorld(world) {
  world.agents = [
    { id: 'sup', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
    { id: 'w1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
  ]
  world.visible = [{ sessionId: 'sup', running: false }, { sessionId: 'w1', running: false }]
  world.states.sup = { active: true, running: false, queue: [], pendingInput: [] }
  world.states.w1 = { active: true, running: false, queue: [], pendingInput: [] }
  return world
}

function readDiagnostics(dir) {
  const file = path.join(dir, 'diagnostics.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

const execSup = { agent: { id: 'sup', session: { id: 'sup' } } }

await check('restart defaults stay off; package/scoped tools and bundled scripts are present', async () => {
  const config = Config({})
  assert.equal(store.readConfigValue(config.restartCoordinator, null), false)
  assert.equal(store.readConfigValue(config.restartWindowMinutes, null), 15)
  assert.equal(store.readConfigValue(config.restartForceAfterIdle, null), false)
  assert.equal(runtimeModule.DEFAULT_RESTART_COORDINATOR, false)
  assert.equal(runtimeModule.DEFAULT_RESTART_FORCE_AFTER_IDLE, false)
  assert.equal(runtimeModule.DEFAULT_RESTART_WINDOW_MINUTES, 15)
  assert.equal(runtimeModule.MIN_RESTART_WINDOW_MINUTES, 5)
  assert.equal(runtimeModule.MAX_RESTART_WINDOW_MINUTES, 60)
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
assert.match(pkg.version, /^0\.\d+\.\d+$/)
  assert.ok(pkg.files.includes('scripts/restart/Start-DshRelaunchWatchdog.ps1'))
  assert.ok(pkg.files.includes('scripts/restart/DshRelaunchWatchdog.ps1'))
  const verified = coordinatorModule.verifyBundledRestartScripts({ scriptDir: path.join(here, '..', 'scripts', 'restart') })
  assert.match(path.basename(verified.starter), /^Start-DshRelaunchWatchdog\.ps1$/)
  assert.match(path.basename(verified.watchdog), /^DshRelaunchWatchdog\.ps1$/)
  const patch = fs.readFileSync(path.join(here, '..', 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /supervisor_request_restart/)
  assert.match(patch, /supervisor_cancel_restart/)
  const client = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  assert.match(client, /允许主管安排重启/)
  assert.match(client, /等待窗口（分钟）/)
  assert.match(client, /5–60/)
  assert.equal((client.match(/type: 'checkbox'/g) ?? []).length, 8)
  assert.match(client, /restartForceAfterIdle/)
  assert.match(client, /允许空闲后自动结束并重开 DSH/)
  assert.match(client, /approvalNotification/)
  assert.match(client, /审批通知卡/)
  assert.doesNotMatch(client, /D:\\workspace|C:\\Users\\/)
})

await check('restart request accepts only reason and note, rejects secrets and unknown fields', async () => {
  const input = handoffModule.normalizeRestartRequest({ reason: 'After plugin update', note: 'Check worker status first.\nDo not repeat setup.' })
  assert.equal(input.reason, 'After plugin update')
  assert.match(input.note, /Check worker status/)
  for (const field of ['command', 'executable', 'args', 'path', 'script', 'launchCommand', 'targetSessionId', 'windowMinutes', 'runId', 'confirm']) {
    assert.throws(
      () => handoffModule.normalizeRestartRequest({ reason: 'x', [field]: 'calc.exe' }),
      error => error.code === 'invalid-arguments' && /Unsupported field/.test(error.message),
      `field ${field} must be rejected`,
    )
  }
  assert.throws(() => handoffModule.normalizeRestartRequest({}), error => error.code === 'invalid-arguments')
  assert.throws(() => handoffModule.normalizeRestartRequest([]), error => error.code === 'invalid-arguments')
  assert.throws(() => handoffModule.normalizeRestartRequest({ reason: 'x'.repeat(241) }), error => error.code === 'invalid-arguments')
  assert.throws(() => handoffModule.normalizeRestartRequest({ reason: 'x', note: 'y'.repeat(1001) }), error => error.code === 'invalid-arguments')
  assert.throws(() => handoffModule.normalizeRestartRequest({ reason: 7 }), error => error.code === 'invalid-arguments')
  // Synthetic dummy used only to verify that redaction rejects token-shaped text.
  const secret = 'sk-0123456789abcdefghijklmnop'
  assert.throws(
    () => handoffModule.normalizeRestartRequest({ reason: `Use token ${secret}` }),
    error => error.code === 'secret-rejected' && !error.message.includes(secret),
  )
  assert.throws(
    () => handoffModule.normalizeRestartRequest({ reason: 'x', note: 'password: hunter2222' }),
    error => error.code === 'secret-rejected' && !error.message.includes('hunter2222'),
  )
  assert.deepEqual(handoffModule.normalizeCancelRequest({}), {})
  assert.deepEqual(handoffModule.normalizeCancelRequest(undefined), {})
  assert.throws(() => handoffModule.normalizeCancelRequest({ force: true }), error => error.code === 'invalid-arguments')
})

await check('idle gate ignores only the supervisor in-flight tool turn; every busy class blocks', async () => {
  const dirs = dirSet('gate')
  const world = makeWorld(dirs)
  const ctx = makeGateContext(world)
  let gate = await gateModule.checkStableRestartGate(ctx, gateOptions(world, dirs.dir, { samples: 2, intervalMs: 0, sleep: async () => {} }))
  assert.equal(gate.ok, true, JSON.stringify(gate.blockers))
  assert.equal(gate.samplesChecked, 2)

  const cases = [
    ['agent-running', w => { w.agents[1].status = 'running' }],
    ['session-running', w => { w.visible.push({ sessionId: 'v1', running: true }) }],
    ['agent-inbox-pending', w => { w.agents[0].inbox.nextTurn.push({ id: 'queued' }) }],
    ['session-queue', w => { w.states.w1.queue.push({ id: 'q' }) }],
    ['session-pending-input', w => { w.states.w1.pendingInput.push('approval') }],
    ['pending-approval', w => { w.pendingApprovals.push({ id: 'apr-1' }) }],
    ['job-active', w => { w.jobs.push({ id: 'job-run', status: 'running' }) }],
    ['schedule-active', w => { w.schedule.push({ id: 'sch-active', status: 'active', executionActive: false }) }],
    ['team-task-active', w => { w.tasks.w1.push({ status: 'in_progress' }) }],
    ['plugin-operation-active', w => { w.packageOperations.add(Promise.resolve()) }],
    ['schedule-state-unknown', w => { w.scheduleTotal = 2 }],
    ['jobs-state-unavailable', w => { w.listErrors.jobs = true }],
  ]
  for (const [expected, mutate] of cases) {
    const cloneWorld = makeWorld(dirs)
    mutate(cloneWorld)
    const result = await gateModule.checkRestartGate(makeGateContext(cloneWorld), gateOptions(cloneWorld, dirs.dir))
    assert.equal(result.ok, false, `${expected} should block`)
    assert.ok(result.blockers.includes(expected), `${expected} missing from ${result.blockers.join(',')}`)
  }

  const futureAt = new Date(Date.now() + 60_000).toISOString()
  const pastAt = new Date(Date.now() - 60_000).toISOString()
  const ownScheduleCases = [
    ['plugin-owned pending one-shot', { id: 'sch-own-oneshot', kind: 'at', status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: futureAt }, true, true],
    ['plugin-owned active recurring', { id: 'sch-own-recurring', kind: 'every', everySeconds: 60, status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: futureAt }, true, true],
    ['owned due task', { id: 'sch-own-due', status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: pastAt }, false, true],
    ['owned executing task', { id: 'sch-own-executing', status: 'active', executionActive: true, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: futureAt }, false, true],
    ['tracked task targeting other session', { id: 'sch-other-future', status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'w1' }, scheduledAt: futureAt }, false, true],
    ['untracked same-target task', { id: 'sch-external-same-target', status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: futureAt }, false, false],
    ['owned task without valid time', { id: 'sch-own-invalid', status: 'active', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: 'not-a-time' }, false, true],
    ['owned unknown status', { id: 'sch-own-unknown-status', status: 'mystery', executionActive: false, target: { kind: 'session', sessionId: 'sup' }, scheduledAt: futureAt }, false, true],
  ]
  for (const [label, item, allowed, tracked] of ownScheduleCases) {
    const cloneWorld = makeWorld(dirs)
    cloneWorld.schedule = [item]
    cloneWorld.scheduleTasks = tracked ? [{ id: item.id, supervisorId: 'sup', createdAt: Date.now() }] : []
    const result = await gateModule.checkRestartGate(makeGateContext(cloneWorld), gateOptions(cloneWorld, dirs.dir))
    assert.equal(result.ok, allowed, `${label} gate result: ${JSON.stringify(result.blockers)}`)
    if (allowed) assert.equal(result.blockers.length, 0, `${label} should have no blockers`)
    else assert.ok(result.blockers.includes('schedule-active') || result.blockers.includes('schedule-status-unknown'), `${label} missing schedule blocker: ${result.blockers.join(',')}`)
  }

  const lockWorld = makeWorld(dirs)
  fs.writeFileSync(path.join(lockWorld.profileDir, 'package.json.lock'), '')
  let blocked = await gateModule.checkRestartGate(makeGateContext(lockWorld), gateOptions(lockWorld, dirs.dir))
  assert.ok(blocked.blockers.includes('plugin-operation-lock'))
  fs.rmSync(path.join(lockWorld.profileDir, 'package.json.lock'))
  fs.writeFileSync(path.join(dirs.dir, 'state.lock'), '')
  blocked = await gateModule.checkRestartGate(makeGateContext(lockWorld), gateOptions(lockWorld, dirs.dir))
  assert.ok(blocked.blockers.includes('supervisor-state-lock'))
  fs.rmSync(path.join(dirs.dir, 'state.lock'))

  const missing = makeWorld(dirs, { missing: ['jobs'] })
  const missingResult = await gateModule.checkRestartGate(makeGateContext(missing), gateOptions(missing, dirs.dir))
  assert.ok(missingResult.blockers.includes('service-unavailable:jobs'))

  const stableWorld = makeWorld(dirs)
  let call = 0
  stableWorld.taskFn = agent => {
    if (agent.id === 'sup') call += 1
    return agent.id === 'sup' && call > 1 && call % 2 === 0 ? [{ status: 'pending' }] : []
  }
  const stable = await gateModule.checkStableRestartGate(
    makeGateContext(stableWorld),
    gateOptions(stableWorld, dirs.dir, { samples: 2, intervalMs: 0, sleep: async () => {} }),
  )
  assert.equal(stable.ok, false)
  assert.ok(stable.blockers.includes('team-task-active'))
  assert.equal(stable.samplesChecked, 2)
})

await check('handoff validation, atomic archive, cancel marker and stable identities', async () => {
  const dirs = dirSet('handoff')
  const handoff = writeSeed(dirs.dir)
  assert.equal(handoff.phase, 'armed')
  const read = handoffModule.readActiveHandoff(dirs.dir).handoff
  assert.equal(read.runId, handoff.runId)
  assert.equal(read.watchdogPid, 4321)
  assert.deepEqual(fs.readdirSync(dirs.dir).filter(name => name.endsWith('.tmp')), [])
  assert.throws(
    () => handoffModule.writeHandoff(dirs.dir, { ...handoff, phase: 'armed', command: 'calc.exe' }),
    error => error.code === 'handoff-invalid',
  )
  fs.writeFileSync(handoffModule.restartHandoffFile(dirs.dir), '{not json')
  assert.throws(() => handoffModule.readActiveHandoff(dirs.dir), error => error.code === 'handoff-invalid')
  handoffModule.writeHandoff(dirs.dir, handoff)
  handoffModule.archiveHandoff(dirs.dir, handoff)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  assert.equal(JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8')).runId, handoff.runId)

  const firstMessage = handoffModule.wakeMessageIdForRun('11111111-1111-4111-8111-111111111111')
  assert.equal(firstMessage, handoffModule.wakeMessageIdForRun('11111111-1111-4111-8111-111111111111'))
  assert.match(firstMessage, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  const cancelFile = handoffModule.writeCancelMarker(dirs.dir, handoff.runId)
  assert.equal(fs.existsSync(cancelFile), true)
  assert.equal(cancelFile, handoffModule.cancelFileForRun(handoff.runId, dirs.dir))

  const fsyncDir = path.join(dirs.base, 'fsync')
  fs.mkdirSync(fsyncDir)
  fs.writeFileSync(path.join(fsyncDir, 'state.json'), '{}')
  fs.writeFileSync(path.join(fsyncDir, 'inbox.json'), '{}')
  fs.writeFileSync(path.join(fsyncDir, 'message-deliveries.json'), '{}')
  fs.chmodSync(path.join(fsyncDir, 'message-deliveries.json'), 0o444)
  const flushed = handoffModule.fsyncDataFiles(fsyncDir)
  assert.ok(flushed.synced.includes('state.json'))
  assert.ok(flushed.failed.includes('message-deliveries.json'))
  fs.chmodSync(path.join(fsyncDir, 'message-deliveries.json'), 0o666)

  handoffModule.resetBootIdentityForTests()
  const b1 = handoffModule.currentBootIdentity()
  const b2 = handoffModule.currentBootIdentity()
  assert.equal(b1.bootId, b2.bootId)
  handoffModule.resetBootIdentityForTests()
  const b3 = handoffModule.currentBootIdentity()
  assert.notEqual(b1.bootId, b3.bootId)
  handoffModule.resetBootIdentityForTests()

  const events = [
    { event: 'relaunch_verified', runId: handoff.runId, pid: 4321, mainPid: 1111, newPid: 2222 },
    { event: 'relaunch_verified', runId: handoff.runId, pid: 4321, mainPid: 1111, newPid: 3333 },
  ]
  assert.equal(handoffModule.findVerifiedEvidence(events, handoff, 2222).newPid, 2222)
  assert.equal(handoffModule.findVerifiedEvidence(events, handoff, 4444), null)
  assert.equal(handoffModule.findVerifiedEvidence(events, { ...handoff, watchdogPid: 9999 }, 2222), null)
})

await check('supervisor restart tool registration is default-off and hot-toggles two tools and one prompt section', async () => {
  const preset = await import('../preset.js')
  runtimeModule.resetRestartRuntimeForTests()
  const tools = new Map()
  const sections = new Map()
  const disposers = []
  const ctx = {
    get() { return undefined },
    logger: { info() {}, warn() {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    systemPrompt: {
      section(section) {
        sections.set(section.name, section)
        return () => sections.delete(section.name)
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      restrict() { return () => {} },
    },
    userQuestions: {}, sessionController: {}, workspaceRegistry: {}, permissionPresets: {},
  }
  try {
    preset.apply(ctx)
  assert.equal(tools.size, 18)
    assert.equal(sections.size, 2)
    assert.equal(tools.has('supervisor_request_restart'), false)
    assert.equal(tools.has('supervisor_cancel_restart'), false)
    assert.equal(sections.has('supervisor:restart'), false)
    runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  assert.equal(tools.size, 20)
    assert.equal(sections.size, 3)
    const requestTool = tools.get('supervisor_request_restart')
    const cancelTool = tools.get('supervisor_cancel_restart')
    assert.equal(requestTool.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(requestTool.parameters.properties).sort(), ['note', 'reason'])
    assert.deepEqual(requestTool.parameters.required, ['reason'])
    assert.equal(cancelTool.parameters.additionalProperties, false)
    assert.deepEqual(cancelTool.parameters.properties, {})
    assert.match(requestTool.description, /never accepts commands, paths/)
    assert.match(String(sections.get('supervisor:restart').text()), /15-minute window/)
    assert.match(String(sections.get('supervisor:restart').text()), /never killed/)
    runtimeModule.setRestartRuntimeForTests({ enabled: false, windowMinutes: 15 })
  assert.equal(tools.size, 18)
    assert.equal(sections.size, 2)
    assert.equal(tools.has('supervisor_request_restart'), false)
    assert.equal(sections.has('supervisor:restart'), false)
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch {} }
    runtimeModule.resetRestartRuntimeForTests()
  }
})

await check('request refuses non-supervisor, read-only, busy gate and existing arrangement before side effects', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const dirs = dirSet('refuse')
  const world = makeWorld(dirs)
  let harness = createHarness(dirs, world)
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, { agent: { id: 'w1' } }),
    error => error.code === 'not-supervisor',
  )
  world.authority = 'readonly'
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'supervisor-readonly',
  )
  world.authority = 'full'
  world.agents[1].status = 'running'
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'After update', note: 'Do not leak this note' }, execSup),
    error => error.code === 'gate-blocked' && /agent-running/.test(error.message) && /then retry/.test(error.message),
  )
  assert.equal(harness.spawnCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const diag = readDiagnostics(dirs.dir)
  assert.ok(diag.some(item => item.event === 'restart.gate_blocked'))
  assert.equal(JSON.stringify(diag).includes('Do not leak this note'), false)
  harness.dispose()

  const dirs2 = dirSet('already')
  const world2 = makeWorld(dirs2)
  const existing = writeSeed(dirs2.dir)
  harness = createHarness(dirs2, world2)
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'restart-already-arranged',
  )
  assert.equal(harness.spawnCalls.length, 0)
  assert.equal(handoffModule.readActiveHandoff(dirs2.dir).handoff.runId, existing.runId)
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('successful preparation writes durable armed handoff and does not log reason/note', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const dirs = dirSet('arm')
  const world = makeWorld(dirs)
  const harness = createHarness(dirs, world)
  const result = await harness.coordinator.requestRestart({
    reason: 'Plugin update requires a clean restart',
    note: 'Continue from the pending checklist after waking.',
  }, execSup)
  assert.equal(result.ok, true)
  assert.equal(result.code, 'restart_armed')
  assert.equal(result.watchdogPid, 4321)
  assert.equal(result.mode, 'wait-only')
  assert.equal(result.forceAfterSeconds, 0)
  assert.equal(result.windowMinutes, 15)
  assert.match(result.message, /must quit DeepSeek Harness once from the tray/)
  assert.match(result.message, /Do not claim the restart has happened yet/)
  assert.equal(harness.spawnCalls.length, 1)
  assert.equal(harness.world.flushCalls.length, 1)
  const active = handoffModule.readActiveHandoff(dirs.dir).handoff
  assert.equal(active.phase, 'armed')
  assert.equal(active.watchdogPid, 4321)
  assert.equal(active.targetSessionId, 'sup')
  assert.equal(active.reason, 'Plugin update requires a clean restart')
  assert.equal(active.note, 'Continue from the pending checklist after waking.')
  assert.ok(active.waitExpiresAt > active.createdAt)
  assert.equal(active.expiresAt - active.waitExpiresAt, coordinatorModule.RESTART_VERIFY_GRACE_MS)
  assert.equal(fs.existsSync(handoffModule.cancelFileForRun(active.runId, dirs.dir)), false)
  const diagText = fs.readFileSync(path.join(dirs.dir, 'diagnostics.jsonl'), 'utf8')
  assert.match(diagText, /restart\.armed/)
  assert.equal(diagText.includes('Plugin update requires a clean restart'), false)
  assert.equal(diagText.includes('Continue from the pending checklist'), false)
  assert.equal(diagText.includes('4321') || diagText.includes('watchdogPid'), true)
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('flush or spawn failure withdraws/archives the handoff and leaves a cancellation marker', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const dirs = dirSet('flush-fail')
  const world = makeWorld(dirs)
  let harness = createHarness(dirs, world, { flushFiles: async () => ({ synced: [], failed: ['state.json'] }) })
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'restart-failed' && /not armed \(flush\)/.test(error.message) && /No watchdog was armed/.test(error.message),
  )
  assert.equal(harness.spawnCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const flushFailed = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(flushFailed.phase, 'failed')
  assert.equal(flushFailed.failureCode, 'flush-failed')
  assert.equal(fs.readdirSync(dirs.dir).some(name => name.endsWith('.cancel')), true)
  harness.dispose()

  const dirs2 = dirSet('session-flush-fail')
  const world2 = makeWorld(dirs2)
  world2.flushResult = false
  harness = createHarness(dirs2, world2)
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'restart-failed' && /not armed \(flush\)/.test(error.message),
  )
  assert.equal(harness.spawnCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs2.dir)), false)
  harness.dispose()

  const dirs3 = dirSet('spawn-fail')
  const world3 = makeWorld(dirs3)
  harness = createHarness(dirs3, world3, { spawnError: new handoffModule.RestartCoordinatorError('starter-failed', 'breakaway denied') })
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'restart-failed' && /not armed \(spawn\)/.test(error.message) && /PowerShell 7/.test(error.message),
  )
  assert.equal(harness.spawnCalls.length, 1)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs3.dir)), false)
  const spawnFailed = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs3.dir), 'utf8'))
  assert.equal(spawnFailed.phase, 'failed')
  assert.equal(spawnFailed.failureCode, 'starter-failed')
  assert.equal(fs.readdirSync(dirs3.dir).some(name => name.endsWith('.cancel')), true)
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('watchdog without ready evidence is cancelled, and cancellation prevents wake', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const dirs = dirSet('not-ready')
  const world = makeWorld(dirs)
  let alive = new Set([4321])
  let harness = createHarness(dirs, world, {
    readWatchdogEvents: async () => [],
    isProcessAlive: pid => alive.has(pid),
    readyTimeoutMs: 20,
    readyPollMs: 5,
  })
  await assert.rejects(
    harness.coordinator.requestRestart({ reason: 'x' }, execSup),
    error => error.code === 'restart-failed' && /not armed \(ready\)/.test(error.message) && /did not report ready/.test(error.message),
  )
  const failedActive = handoffModule.readActiveHandoff(dirs.dir).handoff
  assert.equal(failedActive.phase, 'failed')
  assert.equal(harness.spawnCalls.length, 1)
  assert.equal(fs.existsSync(handoffModule.cancelFileForRun(failedActive.runId, dirs.dir)), true)
  alive = new Set()
  await harness.coordinator.syncRuntime()
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const archived = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(archived.phase, 'failed')
  assert.equal(archived.failureCode, 'watchdog-not-ready')
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('cancel writes a durable marker, archives a dead watchdog, and cannot be called by a worker', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const dirs = dirSet('cancel')
  const world = makeWorld(dirs)
  const harness = createHarness(dirs, world)
  await harness.coordinator.requestRestart({ reason: 'Cancel me', note: 'cancel note' }, execSup)
  const active = handoffModule.readActiveHandoff(dirs.dir).handoff
  await assert.rejects(
    harness.coordinator.cancelRestart({}, { agent: { id: 'w1' } }),
    error => error.code === 'not-supervisor',
  )
  harness.alive.clear()
  const cancelled = await harness.coordinator.cancelRestart({}, execSup)
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.code, 'restart_cancelled')
  assert.equal(fs.existsSync(handoffModule.cancelFileForRun(active.runId, dirs.dir)), true)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.phase, 'cancelled')
  assert.equal(last.cancelReasonCode, 'user-request')
  const diagText = fs.readFileSync(path.join(dirs.dir, 'diagnostics.jsonl'), 'utf8')
  assert.match(diagText, /restart\.cancelled/)
  assert.equal(diagText.includes('cancel note'), false)
  const none = await harness.coordinator.cancelRestart({}, execSup)
  assert.equal(none.code, 'restart_none')
  await assert.rejects(harness.coordinator.cancelRestart({ force: true }, execSup), error => error.code === 'invalid-arguments')
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

const wakeBase = () => {
  const dirs = dirSet(`wake-${randomUUID().slice(0, 8)}`)
  const world = ensureWakeWorld(makeWorld(dirs))
  return { dirs, world }
}

await check('new boot wakes an idle supervisor once only with matching relaunch_verified evidence', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const { dirs, world } = wakeBase()
  const handoff = writeSeed(dirs.dir)
  const events = [{
    utc: new Date().toISOString(), event: 'relaunch_verified', runId: handoff.runId,
    pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 2222, attempts: 1,
  }]
  const harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: {
      mainPid: 2222,
      mainStartFileTimeUtc: '134429199999999999',
      exePath: 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
      dshHome: root,
      powerShellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    },
    events,
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 1)
  assert.equal(harness.deliverCalls[0].runId, handoff.runId)
  assert.equal(harness.deliverCalls[0].target, 'sup')
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const delivered = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(delivered.phase, 'delivered')
  assert.equal(delivered.wakeAttempts, 1)
  assert.equal(delivered.deliveryMethod, 'notification')
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 1)
  const diagText = fs.readFileSync(path.join(dirs.dir, 'diagnostics.jsonl'), 'utf8')
  assert.match(diagText, /restart\.wake\.delivered/)
  assert.equal(diagText.includes('Scheduled maintenance'), false)
  assert.equal(diagText.includes('Continue verification after waking'), false)
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('missing, mismatched or expired relaunch evidence never wakes', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  // No evidence / manual restart.
  let { dirs, world } = wakeBase()
  let handoff = writeSeed(dirs.dir)
  let harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    events: [],
    wakeReadyTimeoutMs: 20,
    wakePollMs: 5,
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  let last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.phase, 'skipped')
  assert.equal(last.skipReasonCode, 'relaunch-not-verified')
  assert.equal(fs.existsSync(handoffModule.cancelFileForRun(handoff.runId, dirs.dir)), true)
  harness.dispose()

  // Correct event for another boot's main PID.
  ;({ dirs, world } = wakeBase())
  handoff = writeSeed(dirs.dir)
  harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    events: [{
      utc: new Date().toISOString(), event: 'relaunch_verified', runId: handoff.runId,
      pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 9999, attempts: 1,
    }],
    wakeReadyTimeoutMs: 20,
    wakePollMs: 5,
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 0)
  last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.skipReasonCode, 'relaunch-not-verified')
  harness.dispose()

  // Expired handoff, even with evidence.
  ;({ dirs, world } = wakeBase())
  const now = Date.now()
  handoff = writeSeed(dirs.dir, {
    createdAt: now - 3000, updatedAt: now - 3000, waitExpiresAt: now - 2000, expiresAt: now - 1000,
    armedAt: now - 3000, watchdogReadyAt: now - 3000,
  })
  harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    events: [{
      utc: new Date(now - 1500).toISOString(), event: 'relaunch_verified', runId: handoff.runId,
      pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 2222, attempts: 1,
    }],
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.phase, 'expired')
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('running/queued target is skipped without stacking a message; prepared/claimed/cancelled states do not wake', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const identityB = { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root }
  const cases = [
    ['target-running', world => { world.states.sup.running = true }],
    ['target-queued', world => { world.states.sup.queue.push({ id: 'queued' }) }],
    ['target-running', world => { world.agents[0].status = 'running' }],
  ]
  for (const [reasonCode, mutate] of cases) {
    const { dirs, world } = wakeBase()
    const handoff = writeSeed(dirs.dir)
    mutate(world)
    const harness = createHarness(dirs, world, {
      boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
      identity: identityB,
      events: [{
        utc: new Date().toISOString(), event: 'relaunch_verified', runId: handoff.runId,
        pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 2222, attempts: 1,
      }],
      isProcessAlive: () => false,
    })
    await harness.coordinator.runWakeRecovery()
    assert.equal(harness.deliverCalls.length, 0)
    const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
    assert.equal(last.phase, 'skipped')
    assert.equal(last.skipReasonCode, reasonCode)
    harness.dispose()
  }

  for (const [phase, reasonCode] of [['prepared', 'watchdog-never-armed'], ['claimed', 'previous-claim-not-delivered']]) {
    const { dirs, world } = wakeBase()
    const handoff = writeSeed(dirs.dir, { phase, watchdogPid: undefined, armedAt: undefined, watchdogReadyAt: undefined })
    const harness = createHarness(dirs, world, {
      boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
      identity: identityB,
      events: [],
      isProcessAlive: () => false,
    })
    await harness.coordinator.runWakeRecovery()
    assert.equal(harness.deliverCalls.length, 0)
    const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
    assert.equal(last.phase, 'skipped')
    assert.equal(last.skipReasonCode, reasonCode)
    assert.equal(fs.existsSync(handoffModule.cancelFileForRun(handoff.runId, dirs.dir)), true)
    harness.dispose()
  }

  const { dirs, world } = wakeBase()
  const handoff = writeSeed(dirs.dir)
  handoffModule.writeCancelMarker(dirs.dir, handoff.runId)
  const harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: identityB,
    events: [{
      utc: new Date().toISOString(), event: 'relaunch_verified', runId: handoff.runId,
      pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 2222, attempts: 1,
    }],
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 0)
  const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.phase, 'skipped')
  assert.equal(last.skipReasonCode, 'cancelled-before-wake')
  harness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('same-boot HMR is not a wake; invalid handoff is quarantined with no wake', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const { dirs, world } = wakeBase()
  const handoff = writeSeed(dirs.dir)
  const harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-a', hostPid: 1000, startedAt: 1 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    events: [{
      utc: new Date().toISOString(), event: 'relaunch_verified', runId: handoff.runId,
      pid: handoff.watchdogPid, mainPid: handoff.sourceMainPid, newPid: 2222, attempts: 1,
    }],
    isProcessAlive: () => false,
  })
  await harness.coordinator.runWakeRecovery()
  assert.equal(harness.deliverCalls.length, 0)
  assert.equal(handoffModule.readActiveHandoff(dirs.dir).handoff.runId, handoff.runId)
  harness.dispose()

  const bad = wakeBase()
  fs.writeFileSync(handoffModule.restartHandoffFile(bad.dirs.dir), '{"version":1,"phase":"armed"}')
  const badHarness = createHarness(bad.dirs, bad.world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    events: [],
  })
  await badHarness.coordinator.runWakeRecovery()
  assert.equal(badHarness.deliverCalls.length, 0)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(bad.dirs.dir)), false)
  assert.equal(fs.existsSync(handoffModule.restartHandoffQuarantineFile(bad.dirs.dir)), true)
  const diag = readDiagnostics(bad.dirs.dir)
  assert.ok(diag.some(item => item.event === 'restart.handoff_invalid'))
  badHarness.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('wake delivery uses custom notice source, stable message id, queue mode, and fallback prompt', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const { dirs, world } = wakeBase()
  const handoff = makeHandoff()
  const harness = createHarness(dirs, world)
  const sent = []
  const agent = {
    id: 'sup',
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'sup' },
    followup(message) { sent.push(message) },
  }
  const created = []
  const apis = {
    createUserMessage(input) {
      created.push(input)
      return { role: 'user', id: randomUUID(), content: input.content, source: input.source }
    },
    freezeMessage(message) { return Object.freeze({ ...message }) },
  }
  harness.dispose()
  const coordinator = coordinatorModule.createRestartCoordinator(harness.ctx, {
    stateDir: dirs.dir,
    logDirectory: dirs.logDir,
    bootIdentity: harness.boot,
    getHostIdentity: async () => harness.identity,
    getSupervisorState: () => ({ supervisor: { sessionId: 'sup' }, supervisorAuthority: 'full' }),
    loadMessageApis: async () => apis,
  })
  const delivered = await coordinator.deliverWakeDefault(agent, handoff)
  assert.equal(delivered.method, 'notification')
  assert.equal(delivered.mode, 'queue')
  assert.equal(delivered.requestId, handoffModule.requestIdForRun(handoff.runId))
  assert.equal(delivered.messageId, handoffModule.wakeMessageIdForRun(handoff.runId))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].id, delivered.messageId)
  assert.equal(sent[0].source.kind, 'supervisor-restart')
  assert.equal(sent[0].source.form, 'notice')
  assert.match(sent[0].source.summary, /Planned DSH restart completed/)
  const text = sent[0].content[0].text
  assert.match(text, /^\[Supervisor restart\] Planned DSH restart completed\./)
  assert.match(text, /not a new user task or authorization/)
  assert.match(text, /Scheduled maintenance/)
  assert.match(text, /Continue verification after waking/)
  assert.match(text, /Self-check the supervisor state/)
  assert.equal(created.length, 1)

  const fallbackCalls = []
  const fakeCtx = {
    get(name) {
      if (name === 'sessionController') {
        return { async prompt(request) { fallbackCalls.push(request); return { accepted: true } } }
      }
      if (name === 'profileContext') return { installAnchor: '' }
      return undefined
    },
  }
  const fallbackCoordinator = coordinatorModule.createRestartCoordinator(fakeCtx, {
    stateDir: dirs.dir,
    logDirectory: dirs.logDir,
    bootIdentity: harness.boot,
    loadMessageApis: async () => { throw new Error('no factory') },
  })
  const fallback = await fallbackCoordinator.deliverWakeDefault({ id: 'sup', followup: undefined }, handoff)
  assert.equal(fallback.method, 'prompt-fallback')
  assert.equal(fallback.mode, 'queue')
  assert.equal(fallbackCalls.length, 1)
  assert.equal(fallbackCalls[0].requestId, handoffModule.requestIdForRun(handoff.runId))
  assert.equal(fallbackCalls[0].mode, 'queue')
  assert.equal(fallbackCalls[0].sessionId, 'sup')
  await coordinator.dispose()
  await fallbackCoordinator.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('wake delivery retries are bounded and failures are archived without loops', async () => {
  runtimeModule.setRestartRuntimeForTests({ enabled: true, windowMinutes: 15 })
  const { dirs, world } = wakeBase()
  const handoff = writeSeed(dirs.dir)
  let attempts = 0
  const harness = createHarness(dirs, world, {
    boot: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    identity: { mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root },
    wakeMaxAttempts: 2,
    wakeRetryDelayMs: 0,
  })
  harness.dispose()
  harness.deliverCalls.length = 0
  const failingCoordinator = coordinatorModule.createRestartCoordinator(harness.ctx, {
    stateDir: dirs.dir,
    logDirectory: dirs.logDir,
    bootIdentity: { bootId: 'boot-b', hostPid: 2000, startedAt: 2 },
    getHostIdentity: async () => ({ mainPid: 2222, mainStartFileTimeUtc: '1', exePath: 'x', dshHome: root }),
    getSupervisorState: () => ({ supervisor: { sessionId: 'sup' }, supervisorAuthority: 'full' }),
    isProcessAlive: () => false,
    deliverWake: async () => { attempts += 1; throw new Error('delivery blocked') },
    wakeMaxAttempts: 2,
    wakeRetryDelayMs: 0,
  })
  await failingCoordinator.deliverOnce(handoff, world.agents[0])
  assert.equal(attempts, 2)
  assert.equal(fs.existsSync(handoffModule.restartHandoffFile(dirs.dir)), false)
  const last = JSON.parse(fs.readFileSync(handoffModule.restartHandoffLastFile(dirs.dir), 'utf8'))
  assert.equal(last.phase, 'failed')
  assert.equal(last.wakeAttempts, 2)
  assert.match(last.failureCode, /delivery|not_verified|Error|error/i)
  await failingCoordinator.dispose()
  runtimeModule.resetRestartRuntimeForTests()
})

await check('watchdog constraints remain intact: termination is only a controlled opt-in', async () => {
  const pluginWatchdog = fs.readFileSync(path.join(here, '..', 'scripts', 'restart', 'DshRelaunchWatchdog.ps1'), 'utf8')
  const pluginStarter = fs.readFileSync(path.join(here, '..', 'scripts', 'restart', 'Start-DshRelaunchWatchdog.ps1'), 'utf8')
  assert.equal(/taskkill|Stop-Process|force_requested|old_processes_linger_force_cleanup/i.test(pluginWatchdog), false)
  assert.match(pluginWatchdog, /ValidateSet\(0\)/)
  assert.match(pluginWatchdog, /Exit-IfCancelled/)
  assert.match(pluginWatchdog, /ForceAfterIdle/)
  assert.match(pluginWatchdog, /\.Kill\(\)/)
  assert.match(pluginWatchdog, /termination_started/)
  assert.match(pluginWatchdog, /termination_failed/)
  assert.doesNotMatch(pluginWatchdog, /Get-Process[^\n]*-Name|Start-Process[^\n]*taskkill|Win32_Process[^\n]*Terminate/i)
  assert.match(pluginStarter, /InfoOnly/)
  assert.match(pluginStarter, /CREATE_BREAKAWAY_FROM_JOB/)
  assert.match(pluginStarter, /'-ForceAfterSeconds', \[string\]\$ForceAfterSeconds/)
  assert.match(pluginStarter, /'-ForceAfterIdle'/)
  assert.match(pluginStarter, /'-GoFile'/)
  assert.match(pluginStarter, /'-AbortFile'/)
  assert.match(pluginStarter, /ValidateSet\(0\)/)
  assert.match(pluginStarter, /CancelFile/)
  assert.equal(/D:\\workspace|C:\\Users\\/.test(pluginWatchdog + pluginStarter), false)
  assert.equal(/taskkill|Stop-Process/.test(pluginWatchdog), false)
})

// Restore environment even when a test failed. Coordinator timers are unref'd;
// all test coordinators were disposed above.
fs.rmSync(root, { recursive: true, force: true })
console.log(`restart-coordinator-tests: ${checks} checks passed`)
