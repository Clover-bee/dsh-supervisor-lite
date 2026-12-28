// Supervisor-to-worker notification cards, reliable message delivery,
// partial receipts/isolation, bounded diagnostics, and ledger boundaries.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'message-delivery-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const approval = await import('../lib/approval.js')
const sessionApproval = await import('../lib/session-approval.js')
const messageDelivery = await import('../lib/message-delivery.js')
const reportDelivery = await import('../lib/report-delivery.js')
const diagnostics = await import('../lib/diagnostics.js')
const { Config } = await import('../lib/config.js')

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

const SUPERVISOR_ID = 'session-supervisor-073'
const WORKER_ID = 'session-worker-073'
const config = { workspaceRoot, workerPreset: 'standard' }
const goodTag = { primary: '实现', purpose: 'Verify supervisor message delivery.' }
const goodTag2 = { primary: '实现', purpose: 'Explicitly re-home an isolated worker.' }
const log = { info() {}, warn() {} }

const calls = {
  prompts: [], followups: [], steers: [], wakes: [], asks: [], created: [], renamed: [],
  resolved: [], warnings: [], factories: [], flushes: [], permissions: [], models: [],
}
const behavior = {
  resolveAgentError: false,
  factoryError: false,
  promptError: false,
  followupError: false,
  steerError: false,
  followupAfterEnqueue: false,
  steerAfterEnqueue: false,
  enqueueOnFollowup: false,
}
const agents = new Map()
const native = new Map()
const workspaces = []
let sessionSeq = 0
let messageSeq = 0

function clearCalls() {
  for (const value of Object.values(calls)) value.length = 0
}

function resetBehavior() {
  Object.assign(behavior, {
    resolveAgentError: false,
    factoryError: false,
    promptError: false,
    followupError: false,
    steerError: false,
    followupAfterEnqueue: false,
    steerAfterEnqueue: false,
    enqueueOnFollowup: false,
  })
}

function makeAgent(sessionId) {
  const inbox = { nextTurn: [], nextStep: [] }
  const agent = {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId },
    inbox,
    wake() { calls.wakes.push(sessionId) },
    followup(message) {
      calls.followups.push({ sessionId, message })
      if (behavior.followupError) throw new Error('simulated followup failure')
      if (behavior.followupAfterEnqueue) {
        inbox.nextTurn.push(message)
        throw new Error('simulated followup wake failure after enqueue')
      }
      if (behavior.enqueueOnFollowup) inbox.nextTurn.push(message)
    },
    steer(message) {
      calls.steers.push({ sessionId, message })
      if (behavior.steerError) throw new Error('simulated steer failure')
      if (behavior.steerAfterEnqueue) {
        inbox.nextStep.push(message)
        throw new Error('simulated steer wake failure after enqueue')
      }
    },
  }
  return agent
}

function getAgent(sessionId) {
  if (!agents.has(sessionId)) agents.set(sessionId, makeAgent(sessionId))
  return agents.get(sessionId)
}

function factory(input) {
  calls.factories.push(input)
  if (behavior.factoryError) throw new Error('simulated createUserMessage failure')
  return { id: `fake-message-${++messageSeq}`, role: 'user', content: input.content, source: input.source }
}

const ctx = {
  logger: { info() {}, warn(message) { calls.warnings.push(String(message)) } },
  get(name) {
    if (name === 'sessions') return { async flush(session) { calls.flushes.push(session) } }
    if (name === 'agents') return { get(id) { return agents.get(id) } }
    return undefined
  },
  sessions: {
    get(id) { return native.has(id) ? { id, sessionId: id } : undefined },
  },
  permissionPresets: {
    async catalog() {
      return {
        options: [
          { value: 'read-only', name: 'read-only' },
          { value: 'workspace-write', name: 'workspace-write' },
          { value: 'auto', name: 'auto' },
          { value: 'danger-full-access', name: 'danger-full-access' },
        ],
        defaultPreset: 'workspace-write',
      }
    },
    current(session) {
      const id = typeof session === 'string' ? session : (session?.sessionId ?? session?.id)
      return calls.permissionsMap?.get?.(id) ?? 'workspace-write'
    },
    async setPreset(request) {
      calls.permissions.push(request)
      calls.permissionsMap ??= new Map()
      calls.permissionsMap.set(request.sessionId, request.preset)
      return { currentValue: request.preset }
    },
  },
  agentPresets: {
    async list() {
      return [
        { id: 'standard', name: 'Standard' },
        { id: 'minimal', name: 'Minimal' },
        { id: 'cordis', name: 'Cordis' },
        { id: 'ptc', name: 'PTC' },
      ]
    },
    async resolve(id) {
      if (!['standard', 'minimal', 'cordis', 'ptc'].includes(id)) throw new Error(`Unknown agent preset: ${id}`)
      return { id }
    },
  },
  userQuestions: {
    async ask(request) {
      calls.asks.push(request)
      return { answers: [{ id: 'supervisor-confirm', selected: ['确认执行'] }] }
    },
  },
  workspaceRegistry: {
    archivedSessionIds: [],
    list() {
      return workspaces.map(ws => ({
        id: ws.id, title: ws.title, defaultEnvironmentId: ws.defaultEnvironmentId, sessionIds: [...ws.sessionIds],
      }))
    },
    environments: {
      mainDirectory(environmentId) {
        const ws = workspaces.find(item => item.defaultEnvironmentId === environmentId)
        if (!ws) throw new Error(`unknown environment ${environmentId}`)
        return ws.path
      },
    },
    async create(dir, title) {
      const existing = workspaces.find(ws => ws.path.toLowerCase() === String(dir).toLowerCase())
      if (existing) return existing
      const id = `ws-created-${workspaces.length + 1}`
      const ws = { id, title: title ?? path.basename(dir), path: dir, defaultEnvironmentId: `env-${id}`, sessionIds: [] }
      workspaces.push(ws)
      return ws
    },
    async pinSession() {},
  },
  sessionController: {
    async list() { return { items: [...native.values()].map(item => ({ ...item })) } },
    async create(request) {
      const ws = workspaces.find(item => item.id === request.workspaceId)
      if (!ws) throw new Error(`workspace missing ${request.workspaceId}`)
      const id = `session-created-${++sessionSeq}`
      ws.sessionIds.push(id)
      native.set(id, { sessionId: id, title: '', running: false, blank: true, updatedAt: Date.now() })
      calls.created.push({ ...request, sessionId: id })
      return { sessionId: id, agentPreset: request.agentPreset }
    },
    async rename(request) {
      calls.renamed.push(request)
      const existing = native.get(request.sessionId)
      if (existing) existing.title = request.title
      return { title: request.title, seq: 1 }
    },
    async selectModel(request) {
      calls.models.push(request)
      return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } }
    },
    async resolveAgent(sessionId) {
      calls.resolved.push(sessionId)
      if (behavior.resolveAgentError) throw new Error('simulated resolveAgent failure')
      return { agent: getAgent(sessionId) }
    },
    async prompt(request, signal) {
      signal?.throwIfAborted?.()
      calls.prompts.push(request)
      if (behavior.promptError) throw new Error('simulated prompt failure')
      return { accepted: true }
    },
    async cancel(request) {
      calls.cancels.push(request)
      return { accepted: true }
    },
  },
}

function baseState() {
  return {
    ...store.defaultState(),
    workspaceRoot,
    supervisor: {
      sessionId: SUPERVISOR_ID,
      workspaceId: 'ws-supervisor',
      workspacePath: path.join(workspaceRoot, '主管'),
      title: '主管',
      tag: { primary: '主管', purpose: 'Supervise work.' },
      createdAt: 1,
    },
    sessions: {
      [WORKER_ID]: {
        sessionId: WORKER_ID,
        title: 'Worker',
        workspaceId: 'ws-alive',
        workspaceTitle: 'Workspace',
        workspacePath: path.join(workspaceRoot, 'Workspace'),
        kind: 'worker',
        supervisorId: SUPERVISOR_ID,
        tag: { ...goodTag },
        createdAt: 1,
        updatedAt: 1,
        lastUsedAt: 1,
      },
    },
  }
}

function resetWorld() {
  fs.rmSync(store.stateDir(), { recursive: true, force: true })
  fs.mkdirSync(store.stateDir(), { recursive: true })
  clearCalls()
  resetBehavior()
  delete calls.permissionsMap
  agents.clear()
  native.clear()
  workspaces.length = 0
  sessionSeq = 0
  messageSeq = 0
  const supervisorPath = path.join(workspaceRoot, '主管')
  const alivePath = path.join(workspaceRoot, 'Workspace')
  const wsSupervisor = { id: 'ws-supervisor', title: '主管', path: supervisorPath, defaultEnvironmentId: 'env-supervisor', sessionIds: [SUPERVISOR_ID] }
  const wsAlive = { id: 'ws-alive', title: 'Workspace', path: alivePath, defaultEnvironmentId: 'env-alive', sessionIds: [WORKER_ID] }
  workspaces.push(wsSupervisor, wsAlive)
  native.set(SUPERVISOR_ID, { sessionId: SUPERVISOR_ID, title: '主管', running: false, blank: false, updatedAt: Date.now() })
  native.set(WORKER_ID, { sessionId: WORKER_ID, title: 'Worker', running: false, blank: false, updatedAt: Date.now() })
  store.saveState(baseState())
}

function execFor(callId, supervisorId = SUPERVISOR_ID) {
  return { agent: { id: supervisorId }, signal: new AbortController().signal, callId }
}

function act(args, exec, extra = {}, configOverrides = {}) {
  return core.handleAct(
    ctx,
    args,
    exec,
    { ...config, messageNotification: true, ...configOverrides },
    { ...extra, messageDelivery: { createUserMessage: factory, ...(extra.messageDelivery ?? {}) } },
  )
}

await check('messageNotification config defaults true and settings expose the switch', async () => {
  const all = Config({})
  assert.equal(all.messageNotification.get(), true)
  assert.equal(Config({ messageNotification: false }).messageNotification.get(), false)
  messageDelivery.applyMessageNotificationSetting({ messageNotification: false })
  assert.equal(messageDelivery.resolveMessageNotificationSetting({}), false)
  assert.equal(messageDelivery.resolveMessageNotificationSetting({ messageNotification: true }), true)
  messageDelivery.applyMessageNotificationSetting({})
  assert.equal(messageDelivery.resolveMessageNotificationSetting({}), true)
  assert.equal(messageDelivery.resolveMessageNotificationSetting({ messageNotification: { get: () => false } }), false)
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /messageNotification/)
  assert.match(client, /消息通知卡/)
  assert.match(client, /setField\('messageNotification'/)
  assert.match(client, /\[Supervisor message\]/)
  assert.match(client, /默认开启/)
})

await check('queue send uses supervisor-message notice, prefix, followup and ledger dedupe', async () => {
  resetWorld()
  const exec = execFor('call-message-queue-1')
  const result = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Please continue the task.' }] }, exec)
  assert.equal(result.ok, true)
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.steers.length, 0)
  assert.equal(calls.prompts.length, 0)
  const sent = calls.followups[0].message
  assert.equal(sent.source.kind, 'supervisor-message')
  assert.equal(sent.source.form, 'notice')
  assert.equal(sent.source.summary, 'Message from the supervisor')
  assert.equal(sent.content[0].text, '[Supervisor message]\nPlease continue the task.')
  const identity = messageDelivery.messageIdentityFor(exec, WORKER_ID)
  const entry = messageDelivery.findMessageDelivery(identity.deliveryId, WORKER_ID)
  assert.equal(entry.method, 'notification')
  assert.equal(entry.mode, 'queue')
  assert.equal(entry.sessionId, WORKER_ID)
  assert.equal(entry.messageId, sent.id)
  assert.equal(entry.rpcId, undefined)
  assert.equal(entry.status, 'queued')
  assert.equal(fs.readFileSync(messageDelivery.messageDeliveriesFile(), 'utf8').includes('Please continue the task.'), false)
  assert.equal(store.loadState().sessions[WORKER_ID].tag.primary, '实现')
  const retry = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Please continue the task.' }] }, exec)
  assert.equal(retry.ok, true)
  assert.equal(calls.followups.length, 1, 'retry must not enqueue twice')
  assert.equal(calls.prompts.length, 0)
  assert.equal(messageDelivery.loadMessageDeliveries().length, 1)
})

await check('steer mode uses agent.steer and its fallback preserves steer mode and request identity', async () => {
  resetWorld()
  const firstExec = execFor('call-message-steer-1')
  const first = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Change course now.', mode: 'steer' }] }, firstExec)
  assert.equal(first.ok, true)
  assert.equal(calls.steers.length, 1)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts.length, 0)
  const firstIdentity = messageDelivery.messageIdentityFor(firstExec, WORKER_ID)
  const firstEntry = messageDelivery.findMessageDelivery(firstIdentity.deliveryId, WORKER_ID)
  assert.equal(firstEntry.mode, 'steer')
  assert.equal(firstEntry.messageId, calls.steers[0].message.id)
  assert.equal(firstEntry.status, 'steering')

  behavior.steerError = true
  const fallbackExec = execFor('call-message-steer-fallback')
  const fallback = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Steer fallback body.', mode: 'steer' }] }, fallbackExec)
  assert.equal(fallback.ok, true)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.prompts[0].mode, 'steer')
  assert.equal(calls.prompts[0].content[0].text, '[Supervisor message]\nSteer fallback body.')
  assert.equal(calls.prompts[0].requestId, messageDelivery.messageIdentityFor(fallbackExec, WORKER_ID).requestId)
  const fallbackIdentity = messageDelivery.messageIdentityFor(fallbackExec, WORKER_ID)
  const fallbackEntry = messageDelivery.findMessageDelivery(fallbackIdentity.deliveryId, WORKER_ID)
  assert.equal(fallbackEntry.method, 'prompt-fallback')
  assert.equal(fallbackEntry.rpcId, fallbackIdentity.requestId)
  assert.equal(fallbackEntry.messageId, undefined)
  assert.equal(fallbackEntry.mode, 'steer')
  assert.equal(fallbackEntry.status, 'steering')
  const steersBeforeRetry = calls.steers.length
  behavior.steerError = false
  const retry = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Steer fallback body.', mode: 'steer' }] }, fallbackExec)
  assert.equal(retry.ok, true)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.steers.length, steersBeforeRetry)
})

await check('notification failures fall back exactly once and never double-deliver', async () => {
  resetWorld()
  behavior.resolveAgentError = true
  const resolveExec = execFor('call-message-resolve-fails')
  const bodyA = 'SENSITIVE_MESSAGE_BODY_073_RESOLVE'
  const viaResolveFailure = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: bodyA }] }, resolveExec)
  assert.equal(viaResolveFailure.ok, true)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts[0].content[0].text, `[Supervisor message]\n${bodyA}`)
  assert.equal(calls.prompts[0].requestId, messageDelivery.messageIdentityFor(resolveExec, WORKER_ID).requestId)
  assert.equal(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(resolveExec, WORKER_ID).deliveryId, WORKER_ID).method, 'prompt-fallback')
  behavior.resolveAgentError = false
  await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: bodyA }] }, resolveExec)
  assert.equal(calls.prompts.length, 1, 'fallback retry must be deduped')
  const resolveDiag = diagnostics.readDiagnosticsSummary({ limit: 50 })
  assert.ok((resolveDiag.byEvent['message.notification_failed'] ?? 0) >= 1)
  assert.equal(fs.readFileSync(diagnostics.diagnosticsFile(), 'utf8').includes(bodyA), false)

  resetWorld()
  behavior.factoryError = true
  const factoryExec = execFor('call-message-factory-fails')
  const viaFactoryFailure = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Factory fallback body.' }] }, factoryExec)
  assert.equal(viaFactoryFailure.ok, true)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.factories.length, 1)
  assert.equal(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(factoryExec, WORKER_ID).deliveryId, WORKER_ID).method, 'prompt-fallback')
  behavior.factoryError = false

  resetWorld()
  behavior.followupError = true
  behavior.promptError = true
  const bothFailExec = execFor('call-message-both-fail')
  const failed = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Must retry after both fail.' }] }, bothFailExec)
  assert.equal(failed.ok, false)
  assert.match(failed.results[0].error, /simulated prompt failure/)
  assert.equal(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(bothFailExec, WORKER_ID).deliveryId, WORKER_ID), null)
  const promptAttempts = calls.prompts.length
  const followupAttempts = calls.followups.length
  behavior.followupError = false
  behavior.promptError = false
  const retried = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Must retry after both fail.' }] }, bothFailExec)
  assert.equal(retried.ok, true)
  assert.equal(calls.prompts.length, promptAttempts, 'successful retry should use the notification path')
  assert.equal(calls.followups.length, followupAttempts + 1)
  assert.ok(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(bothFailExec, WORKER_ID).deliveryId, WORKER_ID))
  const failureDiag = diagnostics.readDiagnosticsSummary({ limit: 50 })
  assert.ok((failureDiag.byEvent['message.delivery_failed'] ?? 0) >= 1)

  resetWorld()
  behavior.followupAfterEnqueue = true
  const enqueuedExec = execFor('call-message-enqueued-then-throws')
  const enqueued = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Already enqueued.' }] }, enqueuedExec)
  assert.equal(enqueued.ok, true)
  assert.equal(calls.prompts.length, 0, 'a message already in the durable inbox must not be duplicated via prompt fallback')
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.wakes.length, 1)
  assert.equal(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(enqueuedExec, WORKER_ID).deliveryId, WORKER_ID).method, 'notification')
})

await check('messageNotification false uses the prefixed prompt path and stable requestId', async () => {
  resetWorld()
  const exec = execFor('call-message-disabled-1')
  const result = await act(
    { confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Plain channel body.' }] },
    exec,
    {},
    { messageNotification: false },
  )
  assert.equal(result.ok, true)
  assert.equal(calls.resolved.length, 0, 'disabled notifications must not resolve an Agent')
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts.length, 1)
  const request = calls.prompts[0]
  assert.equal(request.mode, 'queue')
  assert.equal(request.content[0].text, '[Supervisor message]\nPlain channel body.')
  assert.equal(request.requestId, messageDelivery.messageIdentityFor(exec, WORKER_ID).requestId)
  const id = messageDelivery.messageIdentityFor(exec, WORKER_ID).deliveryId
  assert.equal(messageDelivery.findMessageDelivery(id, WORKER_ID).method, 'prompt')
  await act(
    { confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Plain channel body.' }] },
    exec,
    {},
    { messageNotification: false },
  )
  assert.equal(calls.prompts.length, 1)
})

await check('create_session first task uses the same notification path and preserves roster/tag/receipt', async () => {
  resetWorld()
  const exec = execFor('call-create-notify-1')
  const result = await act({
    confirm: false,
    actions: [{
      type: 'create_session',
      title: 'Notify Task',
      workspace: 'Workspace',
      message: 'Build the notifying feature.',
      tag: goodTag,
    }],
  }, exec)
  assert.equal(result.ok, true)
  assert.equal(calls.prompts.length, 0)
  assert.equal(calls.followups.length, 1)
  const created = result.results[0]
  assert.equal(created.ok, true)
  assert.equal(created.action, 'create_session')
  assert.equal(created.title, 'Notify Task')
  const sent = calls.followups[0].message
  assert.equal(calls.followups[0].sessionId, created.sessionId)
  assert.equal(sent.source.kind, 'supervisor-message')
  assert.equal(sent.source.form, 'notice')
  assert.ok(sent.content[0].text.startsWith('[Supervisor message]\nBuild the notifying feature.'))
  assert.match(sent.content[0].text, /\(Supervisor note: this session is managed by the supervisor\./)
  const state = store.loadState()
  assert.equal(state.sessions[created.sessionId].tag.primary, '实现')
  assert.equal(state.sessions[created.sessionId].supervisorId, SUPERVISOR_ID)
  assert.match(core.renderSingleAct(result), /Created session "Notify Task"/)
  assert.equal(messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(exec, created.sessionId).deliveryId, created.sessionId).method, 'notification')
})

await check('message actions missing exec.callId fail closed before any side effect', async () => {
  resetWorld()
  const before = fs.readFileSync(store.stateFile(), 'utf8')
  const noCall = { agent: { id: SUPERVISOR_ID }, signal: new AbortController().signal }
  await assert.rejects(
    () => act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'No call id.' }] }, noCall),
    /exec\.callId is missing/,
  )
  await assert.rejects(
    () => act({ confirm: false, actions: [{ type: 'create_session', title: 'Blocked', newWorkspace: 'blocked-workspace', message: 'No call id.', tag: goodTag }] }, noCall),
    /exec\.callId is missing/,
  )
  assert.equal(calls.created.length, 0)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.steers.length, 0)
  assert.equal(calls.prompts.length, 0)
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'blocked-workspace')), false)
  assert.equal(fs.readFileSync(store.stateFile(), 'utf8'), before)
})

await check('message ledger is separate, worker-scoped, bounded-friendly and falls back to .bak', async () => {
  resetWorld()
  const file = messageDelivery.messageDeliveriesFile()
  fs.rmSync(file, { force: true })
  fs.rmSync(`${file}.bak`, { force: true })
  const first = {
    deliveryId: 'message-test-a', deliveredAt: 100, method: 'notification', mode: 'queue',
    sessionId: 'worker-a', supervisorId: SUPERVISOR_ID,
  }
  const second = {
    deliveryId: 'message-test-b', deliveredAt: 200, method: 'prompt', mode: 'steer',
    sessionId: 'worker-b', supervisorId: SUPERVISOR_ID,
  }
  messageDelivery.rememberMessageDelivery(first)
  assert.equal(fs.existsSync(reportDelivery.reportDeliveriesFile()), false, 'message delivery must not create the report ledger')
  messageDelivery.rememberMessageDelivery(second)
  assert.equal(fs.existsSync(`${file}.bak`), true)
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).deliveries.length, 1)
  assert.ok(messageDelivery.findMessageDelivery('message-test-a', 'worker-a'))
  assert.equal(messageDelivery.findMessageDelivery('message-test-a', 'worker-b'), null)
  fs.writeFileSync(file, '{ broken ledger', 'utf8')
  const recovered = messageDelivery.loadMessageDeliveries()
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].deliveryId, 'message-test-a')
  assert.equal(messageDelivery.findMessageDelivery('message-test-a', 'worker-a').mode, 'queue')
  assert.equal(messageDelivery.findMessageDelivery('message-test-b', 'worker-b'), null)
  assert.equal(messageDelivery.MAX_MESSAGE_DELIVERIES, 500)
})

await check('create_session saveState failure returns an explicit partial receipt and can be adopted', async () => {
  resetWorld()
  const before = fs.readFileSync(store.stateFile(), 'utf8')
  const exec = execFor('call-create-save-fails')
  const diskError = () => {
    const error = new Error('simulated disk full')
    error.code = 'ENOSPC'
    throw error
  }
  const result = await act({
    confirm: false,
    actions: [{
      type: 'create_session',
      title: 'Partial Save',
      workspace: 'Workspace',
      message: 'Do not send this before the roster is durable.',
      tag: goodTag,
    }],
  }, exec, { persistState: diskError })
  assert.equal(result.ok, false)
  const item = result.results[0]
  assert.equal(item.created, true)
  assert.equal(item.rosterRecorded, false)
  assert.equal(item.messageSent, false)
  assert.ok(item.sessionId)
  assert.ok(native.has(item.sessionId), 'DSH session exists')
  assert.match(item.error, /saving the supervisor roster failed.*simulated disk full/)
  assert.match(item.error, /Do not repeat create_session/)
  assert.equal(fs.readFileSync(store.stateFile(), 'utf8'), before, 'failed state save must not leave a partial roster record')
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts.length, 0)
  const rendered = core.renderSingleAct(result)
  assert.match(rendered, /supervisor roster was NOT confirmed saved/)
  assert.match(rendered, /created in DSH/)
  assert.match(rendered, /Do not repeat create_session/)

  const recoveryExec = execFor('call-create-save-recovery')
  const recovery = await act({
    confirm: false,
    actions: [{ type: 'send_message', session: item.sessionId, message: 'Recovered task.', tag: goodTag }],
  }, recoveryExec)
  assert.equal(recovery.ok, true)
  assert.equal(calls.prompts.length, 0)
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.followups[0].sessionId, item.sessionId)
  assert.equal(calls.followups[0].message.content[0].text, '[Supervisor message]\nRecovered task.')
  const state = store.loadState()
  assert.equal(state.sessions[item.sessionId].tag.primary, '实现')
  assert.equal(state.sessions[item.sessionId].supervisorId, SUPERVISOR_ID)
})

await check('supervisor replacement isolates old workers; explicit tagged send re-homes them', async () => {
  resetWorld()
  native.delete(SUPERVISOR_ID)
  const supWs = workspaces.find(ws => ws.id === 'ws-supervisor')
  supWs.sessionIds = supWs.sessionIds.filter(id => id !== SUPERVISOR_ID)
  const afterReplace = await core.ensureSupervisor(ctx, config, log)
  const newSupervisorId = afterReplace.supervisor.sessionId
  assert.ok(newSupervisorId)
  assert.notEqual(newSupervisorId, SUPERVISOR_ID)
  assert.equal(afterReplace.sessions[WORKER_ID].supervisorId, SUPERVISOR_ID)
  assert.equal(afterReplace.sessions[WORKER_ID].isolatedFromSupervisorId, SUPERVISOR_ID)
  assert.ok(afterReplace.sessions[WORKER_ID].isolatedAt > 0)
  const catalog = await core.handleCatalog(ctx)
  const row = catalog.sessions.find(item => item.id === WORKER_ID)
  assert.equal(row.isolated, true)
  assert.match(core.renderCatalog(catalog), /Isolated from the current supervisor/)
  const request = { agent: { id: WORKER_ID }, toolName: 'pwsh', callId: 'call-old-worker-approval', reason: 'test' }
  assert.equal(sessionApproval.approvalRoutingForRequest({ supervisorApprovalRouting: true }, request), false)
  assert.equal(await approval.handleApprovalRequest(ctx, request, log), undefined, 'old worker approval must not route to the new supervisor')
  assert.equal(calls.asks.length, 0)
  const newExec = execFor('call-old-worker-rehome', newSupervisorId)
  await assert.rejects(
    () => act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Wake without ownership?' }] }, newExec),
    /isolated from the current supervisor/,
  )
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.steers.length, 0)
  assert.equal(calls.prompts.length, 0)
  const beforeReport = calls.prompts.length
  await assert.rejects(
    () => core.handleReport(ctx, { message: 'Should not report.' }, { agent: { id: WORKER_ID }, callId: 'call-old-worker-report', signal: new AbortController().signal }, { reportNotification: false }),
    /earlier supervisor/,
  )
  assert.equal(calls.prompts.length, beforeReport)
  assert.equal(sessionApproval.isManagedWorker(store.loadState(), WORKER_ID), false)

  const rehome = await act({
    confirm: false,
    actions: [{ type: 'send_message', session: WORKER_ID, message: 'You are re-homed now.', tag: goodTag2 }],
  }, newExec)
  assert.equal(rehome.ok, true)
  assert.equal(rehome.results[0].rehomed, true)
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.followups[0].message.content[0].text, '[Supervisor message]\nYou are re-homed now.')
  const state = store.loadState()
  assert.equal(state.sessions[WORKER_ID].supervisorId, newSupervisorId)
  assert.equal(state.sessions[WORKER_ID].isolatedFromSupervisorId, undefined)
  assert.equal(state.sessions[WORKER_ID].isolatedAt, undefined)
  assert.equal(state.sessions[WORKER_ID].tag.purpose, goodTag2.purpose)
  assert.match(core.renderSingleAct(rehome), /re-homed to the current supervisor/)
  const after = await core.handleCatalog(ctx)
  assert.equal(after.sessions.find(item => item.id === WORKER_ID).isolated, undefined)
  assert.equal(sessionApproval.isManagedWorker(state, WORKER_ID), true)
  const promptsBefore = calls.prompts.length
  const report = await core.handleReport(ctx, { message: 'Rehomed worker reporting.' }, { agent: { id: WORKER_ID }, callId: 'call-rehomed-report' }, { reportNotification: false })
  assert.equal(report.ok, true)
  assert.equal(calls.prompts.length, promptsBefore + 1)
  assert.equal(calls.prompts.at(-1).sessionId, newSupervisorId)
})

await check('diagnostics are bounded/rotated/sanitized and record stale-lock recovery', async () => {
  const dir = path.join(tempRoot, 'diag-size')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 9; i++) {
    const ok = diagnostics.recordDiagnostic('test.event', {
      detail: `sensitive-${'x'.repeat(500)}`,
      token: 'TOPSECRET',
      message: 'SENSITIVE_MESSAGE',
      content: 'SENSITIVE_CONTENT',
      attempt: i,
    }, { dir, maxBytes: 512, maxLines: 4, level: 'warn' })
    assert.equal(ok, true)
  }
  const file = path.join(dir, diagnostics.DIAGNOSTICS_FILE)
  const backup = `${file}.bak`
  assert.equal(fs.existsSync(file), true)
  assert.equal(fs.existsSync(backup), true)
  for (const target of [file, backup]) {
    const raw = fs.readFileSync(target, 'utf8')
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 512)
    assert.ok(raw.split('\n').filter(Boolean).length <= 4)
    for (const line of raw.split('\n').filter(Boolean)) {
      const entry = JSON.parse(line)
      assert.equal(entry.token, undefined)
      assert.equal(entry.message, undefined)
      assert.equal(entry.content, undefined)
      assert.ok(typeof entry.detail === 'string' && entry.detail.length <= 180)
      assert.equal(entry.level, 'warn')
    }
  }
  const summary = diagnostics.readDiagnosticsSummary({ dir, limit: 2 })
  assert.equal(summary.available, true)
  assert.equal(summary.rotated, true)
  assert.ok(summary.recent.length <= 2)
  assert.ok((summary.byEvent['test.event'] ?? 0) >= 1)

  const lineDir = path.join(tempRoot, 'diag-lines')
  fs.rmSync(lineDir, { recursive: true, force: true })
  fs.mkdirSync(lineDir, { recursive: true })
  for (let i = 0; i < 10; i++) {
    diagnostics.recordDiagnostic('line.event', { attempt: i }, { dir: lineDir, maxBytes: 100000, maxLines: 4, level: 'info' })
  }
  const lineFile = path.join(lineDir, diagnostics.DIAGNOSTICS_FILE)
  const mainCount = fs.readFileSync(lineFile, 'utf8').split('\n').filter(Boolean).length
  const bakCount = fs.readFileSync(`${lineFile}.bak`, 'utf8').split('\n').filter(Boolean).length
  assert.ok(mainCount <= 4)
  assert.ok(bakCount <= 4)
  assert.equal(fs.existsSync(`${lineFile}.bak`), true)

  resetWorld()
  const lock = path.join(store.stateDir(), 'state.lock')
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: 'stale', createdAt: Date.now() - 60000 }), 'utf8')
  const old = new Date(Date.now() - 60000)
  fs.utimesSync(lock, old, old)
  const release = await store.acquireFileStateLock({ staleMs: 1000, timeoutMs: 2000, heartbeatMs: 100 })
  release()
  assert.equal(fs.existsSync(lock), false)
  const stateDiag = diagnostics.readDiagnosticsSummary({ limit: 50 })
  assert.ok((stateDiag.byEvent['state.lock_stale_recovered'] ?? 0) >= 1)
})

await check('report fallback remains separate and diagnostics never store report bodies', async () => {
  resetWorld()
  const body = 'SENSITIVE_REPORT_BODY_073'
  const result = await core.handleReport(
    ctx,
    { message: body },
    { agent: { id: WORKER_ID }, callId: 'call-report-diagnostic-073', signal: new AbortController().signal },
    {
      reportNotification: true,
      reportDelivery: {
        resolveAgent: async () => { throw new Error('simulated report notification failure') },
        createUserMessage: factory,
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.deliveryMethod, 'prompt-fallback')
  assert.equal(calls.prompts.length, 1)
  assert.match(calls.prompts[0].content[0].text, new RegExp(body))
  const summary = diagnostics.readDiagnosticsSummary({ limit: 50 })
  assert.ok((summary.byEvent['report.notification_failed'] ?? 0) >= 1)
  const raw = fs.readFileSync(diagnostics.diagnosticsFile(), 'utf8')
  assert.equal(raw.includes(body), false)
  assert.equal(fs.existsSync(reportDelivery.reportDeliveriesFile()), true)
  assert.equal(fs.existsSync(messageDelivery.messageDeliveriesFile()), false)
})

await check('send_message receipts report queued position, supervisor total and not-pending without claiming read', async () => {
  resetWorld()
  behavior.enqueueOnFollowup = true
  const first = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Queue one.' }] }, execFor('call-receipt-1'))
  assert.equal(first.ok, true)
  assert.deepEqual(first.results[0].queue, { state: 'queued', position: 1, supervisorPending: 1 })
  const firstRendered = core.renderSingleAct(first)
  assert.match(firstRendered, /Queue: queued #1 \(supervisor pending 1\)\./)
  const firstEntry = messageDelivery.findMessageDelivery(messageDelivery.messageIdentityFor(execFor('call-receipt-1'), WORKER_ID).deliveryId, WORKER_ID)
  assert.equal(firstEntry.messageId, calls.followups[0].message.id)
  assert.equal(firstEntry.status, 'queued')

  const second = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Queue two.' }] }, execFor('call-receipt-2'))
  assert.equal(second.ok, true)
  assert.deepEqual(second.results[0].queue, { state: 'queued', position: 2, supervisorPending: 2 })
  assert.match(core.renderSingleAct(second), /Queue: queued #2 \(supervisor pending 2\)\./)

  behavior.enqueueOnFollowup = false
  const third = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Queue three claimed?' }] }, execFor('call-receipt-3'))
  assert.equal(third.ok, true)
  assert.deepEqual(third.results[0].queue, { state: 'not-pending', supervisorPending: 2 })
  assert.match(core.renderSingleAct(third), /Queue: not pending \(delivered or being processed; supervisor pending 2\)\./)

  const agent = getAgent(WORKER_ID)
  assert.equal(agent.inbox.nextTurn.length, 2)
  agent.inbox.nextTurn.length = 0
  agent.inbox.nextStep.length = 0
  const fourth = await act({ confirm: false, actions: [{ type: 'send_message', session: WORKER_ID, message: 'Direct when empty.' }] }, execFor('call-receipt-4'))
  assert.equal(fourth.ok, true)
  assert.equal('queue' in fourth.results[0], false)
  assert.doesNotMatch(core.renderSingleAct(fourth), /Queue:/)
  const ledgerRaw = fs.readFileSync(messageDelivery.messageDeliveriesFile(), 'utf8')
  for (const body of ['Queue one.', 'Queue two.', 'Queue three claimed?', 'Direct when empty.']) {
    assert.equal(ledgerRaw.includes(body), false, 'delivery ledger must not store message bodies')
  }
})

await check('catalog exposes a compact global health summary without deleting history', async () => {
  resetWorld()
  const state = store.loadState()
  state.notes = [
    { id: 'note-1', text: 'Active fact.', kind: 'fact', scope: 'global', status: 'active', createdAt: 1, updatedAt: 1, archived: false },
    { id: 'note-2', text: 'Old decision.', kind: 'decision', scope: 'global', status: 'superseded', createdAt: 2, updatedAt: 2, archived: false },
    { id: 'note-3', text: 'Archived note.', kind: 'fact', scope: 'global', status: 'archived', createdAt: 3, updatedAt: 3, archived: true },
  ]
  state.noteSeq = 3
  store.saveState(state)
  reportDelivery.rememberReportDelivery({ reportId: 'report-catalog-test', deliveredAt: 1, method: 'prompt', sessionId: 'worker-a', supervisorId: SUPERVISOR_ID })
  messageDelivery.rememberMessageDelivery({ deliveryId: 'message-catalog-test', deliveredAt: 1, method: 'notification', mode: 'queue', sessionId: 'worker-a', supervisorId: SUPERVISOR_ID })
  const catalog = await core.handleCatalog(ctx, { compact: true })
  assert.equal(catalog.health.roster.managed, 1)
  assert.equal(catalog.health.roster.missing, 0)
  assert.equal(catalog.health.roster.isolated, 0)
  assert.deepEqual(catalog.health.notes, { total: 3, limit: 200, remaining: 197, active: 1, superseded: 1, archived: 1 })
  assert.equal(catalog.health.reports.stored, 0)
  assert.equal(catalog.health.reports.unprocessed, 0)
  assert.equal(catalog.health.reports.ledger, 1)
  assert.equal(catalog.health.messages.ledger, 1)
  const rendered = core.renderCatalog(catalog)
  assert.match(rendered, /Health: roster=1 \(isolated=0, missing=0, archived=0\) \| notes=3\/200 \(active=1, superseded=1, archived=1, free=197\) \| inbox=0\/100 \(unprocessed=0, evicted=0\) \| reportLedger=1\/500 \| messageLedger=1\/500/)
  const filtered = await core.handleCatalog(ctx, { query: 'no-such-session', compact: true })
  assert.equal(filtered.sessions.length, 0)
  assert.deepEqual(filtered.health, catalog.health, 'health summary must describe the global profile, not a filtered page')
  assert.equal(store.loadState().notes.length, 3, 'health reporting must not delete history')
})

console.log(`\n${passed}/${passed + failures.length} message-delivery checks passed`)
try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
if (failures.length) {
  for (const failure of failures) console.error(failure.error)
  process.exit(1)
}
