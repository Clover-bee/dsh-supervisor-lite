// Reliability checks: legacy config tolerance, state recovery/locks,
// unified report idempotency, approval call-id handling, and guard diagnostics.
// Run with the DSH Node: node test/reliability-tests.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'reliability-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const approval = await import('../lib/approval.js')
const contextLimit = await import('../lib/context-limit.js')
const delivery = await import('../lib/report-delivery.js')
const inbox = await import('../lib/report-inbox.js')
const configModule = await import('../lib/config.js')
const policy = await import('../lib/policy.js')
const diagnostics = await import('../lib/diagnostics.js')

const stateDir = store.stateDir()
const stateFile = store.stateFile()
const lockFile = path.join(stateDir, 'state.lock')
const workerId = 'session-worker-072'
const otherWorkerId = 'session-worker-072b'
const supervisorId = 'session-supervisor-072'

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log('PASS', name)
  } catch (error) {
    failures.push({ name, error })
    console.log('FAIL', name, '—', error?.message ?? error)
  }
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function cleanStateDir() {
  fs.mkdirSync(stateDir, { recursive: true })
  for (const name of fs.readdirSync(stateDir)) {
    const full = path.join(stateDir, name)
    if (fs.statSync(full).isFile()) fs.rmSync(full, { force: true })
  }
  inbox.resetInboxCache()
  store.consumeStateLoadWarnings()
}

function markerState(marker) {
  const state = store.defaultState()
  state.notes = [{
    id: 'note-1', text: marker, kind: 'other', scope: 'global', status: 'active',
    createdAt: 1, updatedAt: 1,
  }]
  state.noteSeq = 1
  return state
}

function supervisorState(extraWorkers = []) {
  const state = store.defaultState()
  state.supervisor = {
    sessionId: supervisorId, workspaceId: 'ws-supervisor',
    workspacePath: path.join(tempRoot, 'workspace', '主管'), title: '主管', createdAt: 1,
  }
  const addWorker = id => {
    state.sessions[id] = {
      sessionId: id, title: `Worker ${id}`, kind: 'worker', supervisorId,
      workspaceId: 'ws-1', workspaceTitle: 'Workspace', workspacePath: path.join(tempRoot, 'workspace', 'Workspace'),
      tag: { primary: '实现', topics: [], purpose: 'test worker' }, createdAt: 1, updatedAt: 1, lastUsedAt: 1,
    }
  }
  addWorker(workerId)
  for (const id of extraWorkers) addWorker(id)
  return state
}

function makeReportCtx() {
  const prompts = []
  const ctx = {
    logger: { info() {}, warn() {} },
    sessionController: {
      async prompt(request, signal) {
        signal?.throwIfAborted?.()
        prompts.push(request)
        return { accepted: true }
      },
      async resolveAgent() { throw new Error('not used in the default prompt path') },
    },
  }
  return { ctx, prompts }
}

const execFor = (sessionId, callId) => ({ agent: { id: sessionId }, callId })

await check('temperature feature is gone while old config keys remain harmless', async () => {
  const parsed = configModule.Config({})
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'supervisorTemperature'), false)
  assert.doesNotThrow(() => configModule.Config({ supervisorTemperature: 0.8 }))
  assert.equal(Object.prototype.hasOwnProperty.call(store, 'resolveSupervisorTemperature'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(core, 'createSupervisorRequestControls'), false)
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(client, /supervisorTemperature|主管温度|留空继承 DSH/)
  assert.doesNotMatch(policy.SUPERVISOR_SPLIT_POLICY, /Auto review enabled by default/)
  assert.doesNotMatch(policy.SUPERVISOR_LEGACY_POLICY, /Auto review enabled by default/i)
  assert.match(policy.SUPERVISOR_SPLIT_POLICY, /Reused workers keep their existing permissions and are not changed implicitly/)
  assert.match(policy.SUPERVISOR_LEGACY_POLICY, /Existing\/reused workers keep their current permissions and are not changed implicitly/)
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines.dsh, '^0.4.1-alpha.1')
  assert.equal(pkg.files.includes('docs'), false)
  assert.equal(pkg.files.includes('docs/DETAIL.md'), true)
  assert.match(pkg.scripts.test, /test\/run-all\.mjs/)
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(index, /createSupervisorRequestControls|agent\/request/)
})

await check('corrupt state recovers from state.json.bak and preserves the corrupt copy', async () => {
  cleanStateDir()
  store.saveState(markerState('BAK-STATE'))
  store.saveState(markerState('MAIN-STATE'))
  fs.writeFileSync(stateFile, '{ broken json', 'utf8')
  store.consumeStateLoadWarnings()
  const loaded = store.loadState()
  assert.equal(loaded.notes[0].text, 'BAK-STATE')
  const warnings = store.consumeStateLoadWarnings()
  assert.ok(warnings.some(line => /recovered from state\.json\.bak/.test(line)), JSON.stringify(warnings))
  const names = fs.readdirSync(stateDir)
  assert.ok(names.some(name => name.startsWith('state.json.corrupt-') && !name.startsWith('state.json.bak')))
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).notes[0].text, 'BAK-STATE')
  assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.bak`, 'utf8')).notes[0].text, 'BAK-STATE')
})

await check('saveState never rotates a corrupt main file over a good .bak', async () => {
  cleanStateDir()
  store.saveState(markerState('OLD-BAK'))
  store.saveState(markerState('OLD-MAIN'))
  assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.bak`, 'utf8')).notes[0].text, 'OLD-BAK')
  fs.writeFileSync(stateFile, '{ definitely not json', 'utf8')
  store.saveState(markerState('NEW-MAIN'))
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).notes[0].text, 'NEW-MAIN')
  assert.equal(JSON.parse(fs.readFileSync(`${stateFile}.bak`, 'utf8')).notes[0].text, 'OLD-BAK')
})

await check('both corrupt state files fall back to defaults with warnings and corrupt copies', async () => {
  cleanStateDir()
  store.saveState(markerState('GOOD'))
  fs.writeFileSync(stateFile, '{ broken main', 'utf8')
  fs.writeFileSync(`${stateFile}.bak`, '{ broken backup', 'utf8')
  store.consumeStateLoadWarnings()
  const loaded = store.loadState()
  assert.deepEqual(loaded.sessions, {})
  assert.deepEqual(loaded.notes, [])
  const warnings = store.consumeStateLoadWarnings()
  assert.ok(warnings.some(line => /started from an empty state/.test(line)), JSON.stringify(warnings))
  assert.ok(warnings.some(line => /backup invalid/.test(line)), JSON.stringify(warnings))
  const names = fs.readdirSync(stateDir)
  assert.ok(names.some(name => name.startsWith('state.json.corrupt-')))
  assert.ok(names.some(name => name.startsWith('state.json.bak.corrupt-')))
})

await check('file lock heartbeats keep an active lock alive and contenders wait', async () => {
  cleanStateDir()
  const first = await store.acquireFileStateLock({ heartbeatMs: 40, staleMs: 500, timeoutMs: 1000 })
  try {
    const old = new Date(Date.now() - 60000)
    fs.utimesSync(lockFile, old, old)
    await sleep(140)
    assert.ok(Date.now() - fs.statSync(lockFile).mtimeMs < 300, 'heartbeat did not refresh state.lock mtime')
    const second = await store.acquireFileStateLock({ heartbeatMs: 40, staleMs: 500, timeoutMs: 160 })
      .then(release => { release(); return null }, error => error)
    assert.ok(second instanceof Error, 'a live lock must not be reclaimed as stale')
    assert.match(second.message, /held by another DSH process/)
    assert.ok(fs.existsSync(lockFile))
  } finally {
    first()
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
})

await check('stale locks are reclaimed, release respects ownership, and Windows lock errors retry', async () => {
  cleanStateDir()
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'stale-token', createdAt: Date.now() - 60000 }), 'utf8')
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(lockFile, old, old)
  const first = await store.acquireFileStateLock({ heartbeatMs: 500, staleMs: 60, timeoutMs: 1000 })
  const acquired = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
  assert.notEqual(acquired.token, 'stale-token')
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 1, token: 'other-owner', createdAt: Date.now() }), 'utf8')
  first()
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'other-owner')
  fs.rmSync(lockFile, { force: true })

  const originalOpen = fs.openSync
  let remainingEperm = 2
  fs.openSync = function injectedOpen(file, flags, ...rest) {
    if (path.resolve(String(file)) === path.resolve(lockFile) && flags === 'wx' && remainingEperm > 0) {
      remainingEperm--
      const error = new Error('simulated Windows EPERM')
      error.code = 'EPERM'
      throw error
    }
    return originalOpen.call(this, file, flags, ...rest)
  }
  try {
    const release = await store.acquireFileStateLock({ timeoutMs: 500, staleMs: 10000, heartbeatMs: 500 })
    assert.equal(remainingEperm, 0, 'injected EPERM errors were not retried')
    release()
    assert.equal(fs.existsSync(lockFile), false)
  } finally {
    fs.openSync = originalOpen
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
})

await check('default report path uses a stable requestId and suppresses retry duplicates', async () => {
  cleanStateDir()
  store.saveState(supervisorState())
  const { ctx, prompts } = makeReportCtx()
  const exec = execFor(workerId, 'default-call-1')
  const identity = delivery.reportIdentityFor(exec, workerId)
  assert.match(identity.reportId, /^report-[0-9a-f]{32}$/)
  assert.equal(identity.requestId, `supervisor-report-${identity.reportId.slice('report-'.length)}`)

  const first = await core.handleReport(ctx, { message: 'Stable report.' }, exec, { reportNotification: false })
  assert.equal(first.ok, true)
  assert.equal(first.deliveryMethod, 'prompt')
  assert.equal(first.reportId, identity.reportId)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].requestId, identity.requestId)
  assert.equal(prompts[0].sessionId, supervisorId)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(inbox.loadInbox().reports[0].reportId, identity.reportId)
  assert.ok(delivery.findReportDelivery(identity.reportId, workerId))
  assert.ok(fs.existsSync(delivery.reportDeliveriesFile()))
  const firstLastReportAt = store.loadState().sessions[workerId].lastReportAt
  assert.ok(firstLastReportAt > 0)

  await sleep(20)
  const second = await core.handleReport(ctx, { message: 'Stable report.' }, exec, { reportNotification: false })
  assert.equal(second.deduplicated, true)
  assert.equal(second.deliveryMethod, 'already-delivered')
  assert.equal(second.reportId, identity.reportId)
  assert.equal(prompts.length, 1)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(store.loadState().sessions[workerId].lastReportAt, firstLastReportAt)

  const missingCallId = await core.handleReport(ctx, { message: 'No call id.' }, { agent: { id: workerId } })
    .then(() => null, error => error)
  assert.ok(missingCallId instanceof Error)
  assert.match(missingCallId.message, /exec\.callId is missing/)
  assert.equal(prompts.length, 1)
  assert.equal(inbox.loadInbox().reports.length, 1)
})

await check('report identities are worker-scoped and the ledger falls back to its .bak', async () => {
  cleanStateDir()
  store.saveState(supervisorState([otherWorkerId]))
  const { ctx, prompts } = makeReportCtx()
  const execA = execFor(workerId, 'shared-call')
  const execB = execFor(otherWorkerId, 'shared-call')
  const identityA = delivery.reportIdentityFor(execA, workerId)
  const identityB = delivery.reportIdentityFor(execB, otherWorkerId)
  assert.notEqual(identityA.reportId, identityB.reportId)
  await core.handleReport(ctx, { message: 'From worker A.' }, execA, { reportNotification: false })
  await core.handleReport(ctx, { message: 'From worker B.' }, execB, { reportNotification: false })
  assert.equal(prompts.length, 2)
  assert.equal(inbox.loadInbox().reports.length, 2)
  assert.ok(delivery.findReportDelivery(identityA.reportId, workerId))
  assert.ok(delivery.findReportDelivery(identityB.reportId, otherWorkerId))
  assert.equal(delivery.findReportDelivery(identityA.reportId, otherWorkerId), null)

  const ledgerFile = delivery.reportDeliveriesFile()
  assert.ok(fs.existsSync(`${ledgerFile}.bak`))
  fs.writeFileSync(ledgerFile, '{ broken ledger', 'utf8')
  const recovered = delivery.loadReportDeliveries()
  assert.ok(recovered.some(entry => entry.reportId === identityA.reportId && entry.sessionId === workerId), 'ledger did not fall back to .bak')
  const duplicate = await core.handleReport(ctx, { message: 'From worker A.' }, execA, { reportNotification: false })
  assert.equal(duplicate.deliveryMethod, 'already-delivered')
  assert.equal(prompts.length, 2)
})

await check('approval notices do not guess tool arguments when callId is missing', async () => {
  cleanStateDir()
  store.saveState(supervisorState())
  const prompts = []
  const ctx = {
    logger: { info() {}, warn() {} },
    userQuestions: { async ask() { return { answers: [] } } },
    sessionController: {
      async prompt(request) { prompts.push(request); return { accepted: true } },
      async resolveAgent() { throw new Error('no supervisor agent in test') },
    },
  }
  const session = {
    snapshotEvents() {
      return [
        { type: 'tool/call', data: { callId: 'older-call', name: 'dangerous_tool', arguments: { secret: 'LEAK_OLD_ARGS' } } },
        { type: 'tool/call', data: { callId: 'latest-call', name: 'pwsh', arguments: { command: 'echo SAFE_ARGS' } } },
      ]
    },
  }
  const requestWithoutCall = {
    agent: { id: workerId, session }, supervisorId, reason: 'test', toolName: 'im_reply',
  }
  const outcome = await approval.handleApprovalRequest(ctx, requestWithoutCall, null, { timeoutMs: 0, notifyAttempts: 1 })
  assert.equal(outcome, 'unavailable')
  assert.equal(prompts.length, 1)
  const notice = prompts[0].content[0].text
  assert.match(notice, /Pending call arguments: \(arguments not recorded: approval request has no call id\)/)
  assert.doesNotMatch(notice, /LEAK_OLD_ARGS|SAFE_ARGS|dangerous_tool/)
  assert.match(notice, /Requested tool: im_reply/)

  const requestWithCall = {
    agent: { id: workerId, session }, supervisorId, reason: 'test', callId: 'latest-call',
  }
  prompts.length = 0
  await approval.handleApprovalRequest(ctx, requestWithCall, null, { timeoutMs: 0, notifyAttempts: 1 })
  assert.equal(prompts.length, 1)
  const pinned = prompts[0].content[0].text
  assert.match(pinned, /Requested tool: pwsh/)
  assert.match(pinned, /Pending call arguments: \{"command":"echo SAFE_ARGS"\}/)
  assert.doesNotMatch(pinned, /LEAK_OLD_ARGS/)
})

await check('guard warns in a throttled way when contextWindow is unavailable', async () => {
  cleanStateDir()
  store.saveState(supervisorState())
  let now = 1_000_000
  const warnings = []
  const tokenMeter = {
    measure() { return { totalTokens: 100 } },
    contextPressure() { return {} },
  }
  const compaction = { async compactNow() { throw new Error('must not compact without a window') } }
  const ctx = {
    logger: { info() {}, warn(message) { warnings.push(String(message)) } },
    get(name) {
      if (name === 'tokenMeter') return tokenMeter
      if (name === 'compaction') return compaction
      return undefined
    },
  }
  const agent = {
    id: supervisorId, status: 'idle', session: { id: 'native-session', requestContext() { return {} } },
  }
  const guard = contextLimit.createSupervisorContextGuard(ctx, {}, {
    now: () => now, errorBackoffMs: 60000, scheduleDelayMs: 60000, cooldownMs: 60000,
  })
  try {
    const first = await guard.checkNow(agent)
    assert.equal(first.action, 'not-applicable')
    assert.equal(first.reason, 'unknown-window')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /contextWindow/)
    const second = await guard.checkNow(agent)
    assert.equal(second.action, 'not-applicable')
    assert.equal(warnings.length, 1, 'guard warning must be throttled while the reason is unchanged')
    now += 61000
    await guard.checkNow(agent)
    assert.equal(warnings.length, 2)
    assert.ok(guard.getState().windowWarning)
    const diagnostic = diagnostics.readDiagnosticsSummary({ limit: 50 })
    assert.ok((diagnostic.byEvent['guard.unknown_window'] ?? 0) >= 1, 'guard window warning must be persisted')
  } finally {
    guard.dispose()
  }
})

console.log(`\n${passed}/${passed + failures.length} reliability checks passed`)
try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
if (failures.length) {
  for (const failure of failures) console.error(failure.error)
  process.exit(1)
}
