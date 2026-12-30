// Pending supervisor-message inspection/control through the public DSH queue API.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-queue-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'queue-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const queueControl = await import('../lib/queue-control.js')
const messageDelivery = await import('../lib/message-delivery.js')
const diagnostics = await import('../lib/diagnostics.js')
const splitTools = await import('../lib/split-tools.js')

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

const SUPERVISOR_ID = 'session-supervisor-queue'
const WORKER_ID = 'session-worker-queue'
const WORKER2_ID = 'session-worker-queue-two'
const COLD_ID = 'session-worker-queue-cold'

const calls = {
  updateQueue: [], resumeQueue: [], resolveAgent: [], projections: 0, list: 0, warnings: [], flushes: [],
}
const native = new Map()
const agents = new Map()
let agentsEnabled = true
let updateError = null
let updateHandler = null
let resumeError = null
let projectionHandler = null

function resetCalls() {
  for (const key of Object.keys(calls)) {
    if (Array.isArray(calls[key])) calls[key].length = 0
    else calls[key] = 0
  }
}

const agentsService = {
  get(id) { return agents.get(id) },
}

const ctx = {
  logger: { info() {}, warn(message) { calls.warnings.push(String(message)) } },
  get(name) {
    if (name === 'agents') return agentsEnabled ? agentsService : undefined
    if (name === 'sessions') {
      return {
        async flush(session) { calls.flushes.push(session) },
        get(id) { return agents.get(id)?.session },
      }
    }
    return undefined
  },
  sessionController: {
    async list() {
      calls.list++
      return { items: [...native.values()].map(item => ({ ...item })) }
    },
    async projections(request) {
      calls.projections++
      if (projectionHandler) return await projectionHandler(request)
      return null
    },
    async updateQueue(request) {
      calls.updateQueue.push(JSON.parse(JSON.stringify(request)))
      if (updateError) throw updateError
      if (updateHandler) return await updateHandler(request)
      return { accepted: true }
    },
    async resumeQueue(request) {
      calls.resumeQueue.push(JSON.parse(JSON.stringify(request)))
      if (resumeError) throw resumeError
      return { accepted: true }
    },
    async resolveAgent(sessionId) {
      calls.resolveAgent.push(sessionId)
      throw new Error('resolveAgent must not be called by queue management')
    },
  },
  workspaceRegistry: {
    archivedSessionIds: [],
    list() {
      const list = [{
        id: 'ws-supervisor', title: '主管', path: path.join(workspaceRoot, '主管'),
        defaultEnvironmentId: 'env-supervisor', sessionIds: [SUPERVISOR_ID],
      }]
      const state = store.loadState()
      const byId = new Map()
      for (const record of Object.values(state.sessions)) {
        if (!record || typeof record !== 'object') continue
        const id = String(record.workspaceId || 'ws-worker')
        if (!byId.has(id)) {
          const ws = {
            id, title: record.workspaceTitle || id, path: record.workspacePath || path.join(workspaceRoot, id),
            defaultEnvironmentId: `env-${id}`, sessionIds: [],
          }
          byId.set(id, ws)
          list.push(ws)
        }
        byId.get(id).sessionIds.push(String(record.sessionId))
      }
      return list
    },
  },
  permissionPresets: {
    async catalog() {
      return {
        options: ['read-only', 'workspace-write', 'auto', 'danger-full-access'].map(value => ({ value, name: value })),
        defaultPreset: 'workspace-write',
      }
    },
    current() { return 'workspace-write' },
  },
}

const supervisorExec = {
  agent: { id: SUPERVISOR_ID },
  signal: new AbortController().signal,
}

function workerRecord(sessionId, title, workspaceId = 'ws-worker') {
  return {
    sessionId,
    title,
    workspaceId,
    workspaceTitle: 'Workspace',
    workspacePath: path.join(workspaceRoot, 'Workspace'),
    kind: 'worker',
    supervisorId: SUPERVISOR_ID,
    tag: { primary: '实现', topics: ['队列'], purpose: 'Verify pending-message management.' },
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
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
      [WORKER_ID]: workerRecord(WORKER_ID, 'Worker'),
    },
  }
}

function summary(sessionId, title) {
  return { sessionId, title, running: false, blank: false, updatedAt: 1 }
}

function resetWorld() {
  fs.rmSync(store.stateDir(), { recursive: true, force: true })
  fs.mkdirSync(store.stateDir(), { recursive: true })
  resetCalls()
  native.clear()
  agents.clear()
  agentsEnabled = true
  updateError = null
  updateHandler = null
  resumeError = null
  projectionHandler = null
  native.set(SUPERVISOR_ID, summary(SUPERVISOR_ID, '主管'))
  native.set(WORKER_ID, summary(WORKER_ID, 'Worker'))
  store.saveState(baseState())
}

function addLiveAgent(sessionId = WORKER_ID, status = 'running') {
  const agent = {
    id: sessionId,
    status,
    session: { id: sessionId, sessionId },
    inbox: { nextTurn: [], nextStep: [] },
  }
  agents.set(sessionId, agent)
  return agent
}

function supervisorNotice(id, body) {
  return {
    id,
    role: 'user',
    source: { kind: 'supervisor-message', form: 'notice', summary: 'Message from the supervisor' },
    content: [{ type: 'text', text: `[Supervisor message]\n${body}` }],
  }
}

function promptFallbackNotice(id, body, rpcId) {
  return {
    id,
    role: 'user',
    source: { kind: 'user', rpcId },
    content: [{ type: 'text', text: `[Supervisor message]\n${body}` }],
  }
}

function plainUserMessage(id, body) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: body }] }
}

function seedDelivery(entry) {
  return messageDelivery.rememberMessageDelivery({
    sessionId: WORKER_ID,
    supervisorId: SUPERVISOR_ID,
    deliveredAt: 1000,
    method: 'notification',
    mode: 'queue',
    ...entry,
  })
}

function callQueue(args, exec = supervisorExec) {
  return core.handleQueue(ctx, args, exec)
}

function removeFrom(agent, id) {
  for (const key of ['nextTurn', 'nextStep']) {
    const index = agent.inbox[key].findIndex(message => message.id === id)
    if (index !== -1) return agent.inbox[key].splice(index, 1)[0]
  }
  return undefined
}

await check('supervisor_queue schema and argument validation are strict', async () => {
  assert.equal(splitTools.QUEUE_TOOL_SPEC.name, 'supervisor_queue')
  assert.deepEqual(Object.keys(splitTools.QUEUE_TOOL_SPEC.schema.properties), ['session', 'action', 'itemId', 'text', 'full'])
  assert.deepEqual(splitTools.QUEUE_TOOL_SPEC.schema.properties.action.enum, ['list', 'remove', 'steer', 'edit', 'resume'])
  assert.deepEqual(splitTools.QUEUE_TOOL_SPEC.schema.required, ['session'])
  assert.equal(splitTools.QUEUE_TOOL_SPEC.schema.additionalProperties, false)
  resetWorld()
  await assert.rejects(() => callQueue({}), /session must be a non-empty string/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'nope' }), /action must be one of/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, full: 'yes' }), /full must be a boolean/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, extra: true }), /unsupported field/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'remove' }), /itemId is required/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'remove', itemId: 'i'.repeat(301) }), /itemId is too long \(maximum 300 characters; received 301, over by 1; remove at least 1\)/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-a' }), /text must be a string/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-a', text: '   ' }), /text must not be empty/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-a', text: 'x'.repeat(20001) }), /text is too long \(maximum 20000 characters; received 20001, over by 1; remove at least 1\)/)
  await assert.rejects(() => callQueue({ session: WORKER_ID, action: 'list' }, { agent: { id: 'not-supervisor' } }), /Only the supervisor session/)
  assert.equal(calls.updateQueue.length, 0)
  assert.equal(calls.resumeQueue.length, 0)
})

await check('list returns only supervisor messages with placement, position, ledger time and compact summaries', async () => {
  resetWorld()
  const agent = addLiveAgent()
  const longBody = `Long prompt ${'x'.repeat(210)}`
  agent.inbox.nextTurn.push(
    supervisorNotice('message-source', 'Source-owned body'),
    plainUserMessage('user-plain', 'USER CONTENT MUST NOT APPEAR'),
    promptFallbackNotice('message-rpc', longBody, 'rpc-queue-1'),
    promptFallbackNotice('message-ledger', 'Ledger-owned body', undefined),
  )
  agent.inbox.nextStep.push(
    supervisorNotice('message-steer', 'Steering owned body'),
    plainUserMessage('user-steer', 'USER STEER MUST NOT APPEAR'),
  )
  seedDelivery({ deliveryId: 'delivery-source', messageId: 'message-source', deliveredAt: 1000 })
  seedDelivery({ deliveryId: 'delivery-rpc', rpcId: 'rpc-queue-1', deliveredAt: 2000, method: 'prompt' })
  seedDelivery({ deliveryId: 'delivery-ledger', messageId: 'message-ledger', deliveredAt: 3000 })
  seedDelivery({ deliveryId: 'delivery-steer', messageId: 'message-steer', deliveredAt: 4000, method: 'steer', mode: 'steer' })
  const list = await callQueue({ session: WORKER_ID })
  assert.equal(list.ok, true)
  assert.equal(list.source, 'live')
  assert.equal(list.supervisorPending, 4)
  assert.equal(list.queued, 3)
  assert.equal(list.steering, 1)
  assert.equal(list.otherPending, 2)
  assert.deepEqual(list.items.map(item => [item.itemId, item.status, item.position]), [
    ['message-source', 'queued', 1],
    ['message-rpc', 'queued', 3],
    ['message-ledger', 'queued', 4],
    ['message-steer', 'steering', undefined],
  ])
  const byId = new Map(list.items.map(item => [item.itemId, item]))
  assert.equal(byId.get('message-source').deliveredAt, new Date(1000).toISOString())
  assert.equal(byId.get('message-rpc').deliveredAt, new Date(2000).toISOString())
  assert.equal(byId.get('message-steer').deliveredAt, new Date(4000).toISOString())
  assert.equal(byId.get('message-rpc').characters, Array.from(longBody).length)
  assert.equal(Array.from(byId.get('message-rpc').summary).length, 161)
  assert.ok(byId.get('message-source').summary.includes('Source-owned body'))
  assert.equal('text' in byId.get('message-source'), false)
  assert.equal(JSON.stringify(list).includes('USER CONTENT'), false)
  assert.equal(JSON.stringify(list).includes('USER STEER'), false)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.updateQueue.length, 0)
  assert.equal(calls.resumeQueue.length, 0)
  assert.equal(calls.projections, 0)
  const rendered = queueControl.renderQueueResult(list)
  assert.match(rendered, /supervisor pending=4/)
  assert.match(rendered, /other pending=2 \(not shown and not manageable here\)/)

  const full = await callQueue({ session: WORKER_ID, full: true })
  const fullRpc = full.items.find(item => item.itemId === 'message-rpc')
  assert.equal(fullRpc.text, longBody)
  assert.equal('summary' in fullRpc, false)
  assert.equal(full.items.find(item => item.itemId === 'message-ledger').text, 'Ledger-owned body')
})

await check('cold list reads only the inbox projection and reports unreadable queues without waking', async () => {
  resetWorld()
  seedDelivery({ deliveryId: 'delivery-cold', messageId: 'cold-owned', deliveredAt: 5000 })
  projectionHandler = async () => ({
    kind: 'sequenced',
    values: {
      inbox: {
        'next-turn': [
          supervisorNotice('cold-owned', 'Cold queued body'),
          plainUserMessage('cold-user', 'COLD USER MUST NOT SHOW'),
        ],
        'next-step': [plainUserMessage('cold-user-steer', 'COLD STEER USER')],
      },
    },
  })
  const list = await callQueue({ session: WORKER_ID, full: true })
  assert.equal(list.ok, true)
  assert.equal(list.source, 'projection')
  assert.equal(list.supervisorPending, 1)
  assert.equal(list.otherPending, 2)
  assert.equal(list.items[0].itemId, 'cold-owned')
  assert.equal(list.items[0].text, 'Cold queued body')
  assert.equal(calls.projections, 1)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(JSON.stringify(list).includes('COLD USER'), false)

  projectionHandler = async () => null
  const unavailable = await callQueue({ session: WORKER_ID })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'queue-unavailable')
  assert.match(unavailable.error, /No agent was woken/)
  assert.match(queueControl.renderQueueResult(unavailable), /did not succeed \(queue-unavailable\)/)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.updateQueue.length, 0)
  assert.equal(calls.resumeQueue.length, 0)

  agentsEnabled = false
  for (const [id, record] of Object.entries(store.loadState().sessions)) {
    assert.ok(record)
  }
  const listWithoutAgents = await callQueue({ session: WORKER_ID })
  assert.equal(listWithoutAgents.ok, false)
  assert.equal(listWithoutAgents.code, 'queue-unavailable')
  assert.equal(calls.resolveAgent.length, 0)
})

await check('remove deletes only an owned pending item, maps races to not-pending and never retries', async () => {
  resetWorld()
  const agent = addLiveAgent()
  agent.inbox.nextTurn.push(supervisorNotice('message-a', 'Remove me'), supervisorNotice('message-b', 'Keep me'), plainUserMessage('user-a', 'User message'))
  seedDelivery({ deliveryId: 'delivery-a', messageId: 'message-a' })
  seedDelivery({ deliveryId: 'delivery-b', messageId: 'message-b' })
  const before = JSON.stringify(agent.inbox)
  updateHandler = async request => {
    if (request.itemId === 'message-a') removeFrom(agent, 'message-a')
    return { accepted: true }
  }
  const removed = await callQueue({ session: WORKER_ID, action: 'remove', itemId: 'message-a' })
  assert.equal(removed.ok, true)
  assert.equal(removed.status, 'removed')
  assert.deepEqual(calls.updateQueue[0], { sessionId: WORKER_ID, itemId: 'message-a', action: { kind: 'remove' } })
  assert.equal(agent.inbox.nextTurn.some(message => message.id === 'message-a'), false)
  assert.equal(messageDelivery.findMessageDelivery('delivery-a', WORKER_ID).status, 'removed')
  const callsAfterRemove = calls.updateQueue.length

  const again = await callQueue({ session: WORKER_ID, action: 'remove', itemId: 'message-a' })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'not-pending')
  assert.match(again.error, /no longer pending/)
  assert.equal(calls.updateQueue.length, callsAfterRemove)

  const nonSupervisor = await callQueue({ session: WORKER_ID, action: 'remove', itemId: 'user-a' })
  assert.equal(nonSupervisor.ok, false)
  assert.equal(nonSupervisor.code, 'not-supervisor-message')
  assert.equal(calls.updateQueue.length, callsAfterRemove)
  assert.ok(agent.inbox.nextTurn.some(message => message.id === 'user-a'))

  updateError = Object.assign(new Error('gone'), { code: 'session/queue-item-not-found' })
  const raced = await callQueue({ session: WORKER_ID, action: 'remove', itemId: 'message-b' })
  assert.equal(raced.ok, false)
  assert.equal(raced.code, 'not-pending')
  assert.equal(raced.dshCode, 'session/queue-item-not-found')
  assert.equal(calls.updateQueue.length, callsAfterRemove + 1)
  assert.ok(agent.inbox.nextTurn.some(message => message.id === 'message-b'))
  assert.notEqual(JSON.stringify(agent.inbox), '{}')
  assert.notEqual(before, '')
  assert.equal(calls.resolveAgent.length, 0)
  const diagnosticFile = diagnostics.diagnosticsFile()
  if (fs.existsSync(diagnosticFile)) {
    const raw = fs.readFileSync(diagnosticFile, 'utf8')
    assert.equal(raw.includes('Remove me'), false)
    assert.equal(raw.includes('User message'), false)
  }
})

await check('steer promotes only a running next-turn owned item and reports unavailable without changing it', async () => {
  resetWorld()
  const agent = addLiveAgent()
  agent.inbox.nextTurn.push(supervisorNotice('message-a', 'Promote me'), supervisorNotice('message-b', 'Leave me queued'), plainUserMessage('user-a', 'User queue'))
  agent.inbox.nextStep.push(supervisorNotice('message-steer', 'Already steering'))
  seedDelivery({ deliveryId: 'delivery-a', messageId: 'message-a', status: 'queued' })
  seedDelivery({ deliveryId: 'delivery-b', messageId: 'message-b', status: 'queued' })
  updateHandler = async request => {
    if (request.itemId === 'message-a') {
      const moved = removeFrom(agent, 'message-a')
      agent.inbox.nextStep.push(moved)
    }
    return { accepted: true }
  }
  const promoted = await callQueue({ session: WORKER_ID, action: 'steer', itemId: 'message-a' })
  assert.equal(promoted.ok, true)
  assert.equal(promoted.status, 'steering')
  assert.deepEqual(calls.updateQueue[0], { sessionId: WORKER_ID, itemId: 'message-a', action: { kind: 'steer' } })
  const entry = messageDelivery.findMessageDelivery('delivery-a', WORKER_ID)
  assert.equal(entry.mode, 'steer')
  assert.equal(entry.status, 'steering')
  const afterPromote = calls.updateQueue.length

  const alreadySteering = await callQueue({ session: WORKER_ID, action: 'steer', itemId: 'message-steer' })
  assert.equal(alreadySteering.ok, false)
  assert.equal(alreadySteering.code, 'steer-unavailable')
  assert.equal(calls.updateQueue.length, afterPromote)
  const still = agent.inbox.nextStep.find(message => message.id === 'message-steer')
  assert.ok(still)
  const nonSupervisor = await callQueue({ session: WORKER_ID, action: 'steer', itemId: 'user-a' })
  assert.equal(nonSupervisor.ok, false)
  assert.equal(nonSupervisor.code, 'not-supervisor-message')
  assert.equal(calls.updateQueue.length, afterPromote)

  agent.status = 'idle'
  const idle = await callQueue({ session: WORKER_ID, action: 'steer', itemId: 'message-b' })
  assert.equal(idle.ok, false)
  assert.equal(idle.code, 'steer-unavailable')
  assert.equal(calls.updateQueue.length, afterPromote)
  assert.ok(agent.inbox.nextTurn.some(message => message.id === 'message-b'))
  assert.equal(calls.resolveAgent.length, 0)
})

await check('steer and edit refresh a changed queue-item id in the delivery ledger', async () => {
  resetWorld()
  const agent = addLiveAgent()
  agent.inbox.nextTurn.push(
    promptFallbackNotice('message-old-steer', 'Promote and change id', 'rpc-steer'),
    promptFallbackNotice('message-old-edit', 'Edit and change id', 'rpc-edit'),
  )
  seedDelivery({ deliveryId: 'delivery-old-steer', rpcId: 'rpc-steer', deliveredAt: 7000, method: 'prompt', status: 'queued' })
  seedDelivery({ deliveryId: 'delivery-old-edit', rpcId: 'rpc-edit', deliveredAt: 8000, method: 'prompt', status: 'queued' })
  updateHandler = async request => {
    for (const key of ['nextTurn', 'nextStep']) {
      const index = agent.inbox[key].findIndex(message => message.id === request.itemId)
      if (index === -1) continue
      const message = agent.inbox[key][index]
      const replacement = { ...message, id: `${message.id}-new` }
      if (request.action.kind === 'edit') replacement.content = request.action.content
      if (request.action.kind === 'steer') {
        agent.inbox[key].splice(index, 1)
        agent.inbox.nextStep.push(replacement)
      } else {
        agent.inbox[key].splice(index, 1, replacement)
      }
      break
    }
    return { accepted: true }
  }
  const promoted = await callQueue({ session: WORKER_ID, action: 'steer', itemId: 'message-old-steer' })
  assert.equal(promoted.ok, true)
  assert.equal(promoted.itemId, 'message-old-steer-new')
  assert.equal(promoted.previousItemId, 'message-old-steer')
  assert.equal(promoted.status, 'steering')
  const steerEntry = messageDelivery.findMessageDelivery('delivery-old-steer', WORKER_ID)
  assert.equal(steerEntry.messageId, 'message-old-steer-new')
  assert.equal(steerEntry.rpcId, 'rpc-steer')
  assert.equal(steerEntry.mode, 'steer')
  assert.equal(steerEntry.status, 'steering')

  const edited = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-old-edit', text: 'New body' })
  assert.equal(edited.ok, true)
  assert.equal(edited.itemId, 'message-old-edit-new')
  assert.equal(edited.previousItemId, 'message-old-edit')
  assert.equal(edited.status, 'queued')
  const editEntry = messageDelivery.findMessageDelivery('delivery-old-edit', WORKER_ID)
  assert.equal(editEntry.messageId, 'message-old-edit-new')
  assert.equal(editEntry.rpcId, 'rpc-edit')
  assert.equal(editEntry.status, 'queued')
  const list = await callQueue({ session: WORKER_ID, full: true })
  assert.equal(list.items.some(item => item.itemId === 'message-old-steer-new' && item.status === 'steering'), true)
  assert.equal(list.items.some(item => item.itemId === 'message-old-edit-new' && item.text === 'New body'), true)
  assert.equal(calls.resolveAgent.length, 0)
})

await check('edit enforces the supervisor prefix and plain-text body, refuses non-owned items and preserves errors', async () => {
  resetWorld()
  const agent = addLiveAgent()
  agent.inbox.nextTurn.push(supervisorNotice('message-edit', 'Old body'), plainUserMessage('user-edit', 'User body'))
  agent.inbox.nextStep.push(supervisorNotice('message-edit-steer', 'Steering body'))
  seedDelivery({ deliveryId: 'delivery-edit', messageId: 'message-edit', status: 'queued' })
  seedDelivery({ deliveryId: 'delivery-edit-steer', messageId: 'message-edit-steer', mode: 'steer', method: 'steer', status: 'steering' })
  updateHandler = async request => {
    for (const list of [agent.inbox.nextTurn, agent.inbox.nextStep]) {
      const index = list.findIndex(message => message.id === request.itemId)
      if (index !== -1) {
        list[index] = { ...list[index], content: request.action.content }
        break
      }
    }
    return { accepted: true }
  }
  const edited = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-edit', text: '  New body\nline two  ' })
  assert.equal(edited.ok, true)
  assert.equal(edited.status, 'queued')
  assert.deepEqual(calls.updateQueue[0], {
    sessionId: WORKER_ID,
    itemId: 'message-edit',
    action: { kind: 'edit', content: [{ type: 'text', text: '[Supervisor message]\nNew body\nline two' }] },
  })
  assert.equal(agent.inbox.nextTurn.find(message => message.id === 'message-edit').content[0].text, '[Supervisor message]\nNew body\nline two')
  const again = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-edit', text: '[Supervisor message]\nOnly once' })
  assert.equal(again.ok, true)
  assert.equal(agent.inbox.nextTurn.find(message => message.id === 'message-edit').content[0].text, '[Supervisor message]\nOnly once')
  const steeringEdit = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-edit-steer', text: 'Steering edited' })
  assert.equal(steeringEdit.ok, true)
  assert.equal(steeringEdit.status, 'steering')
  assert.equal(agent.inbox.nextStep.find(message => message.id === 'message-edit-steer').content[0].text, '[Supervisor message]\nSteering edited')

  const callsBeforeRefusal = calls.updateQueue.length
  const nonSupervisor = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'user-edit', text: 'Do not change' })
  assert.equal(nonSupervisor.ok, false)
  assert.equal(nonSupervisor.code, 'not-supervisor-message')
  assert.equal(agent.inbox.nextTurn.find(message => message.id === 'user-edit').content[0].text, 'User body')
  assert.equal(calls.updateQueue.length, callsBeforeRefusal)

  updateError = Object.assign(new Error('gone'), { code: 'session/queue-item-not-found' })
  const raced = await callQueue({ session: WORKER_ID, action: 'edit', itemId: 'message-edit', text: 'Another body' })
  assert.equal(raced.ok, false)
  assert.equal(raced.code, 'not-pending')
  assert.equal(calls.updateQueue.length, callsBeforeRefusal + 1)
  assert.equal(agent.inbox.nextTurn.find(message => message.id === 'message-edit').content[0].text, '[Supervisor message]\nOnly once')
  const ledgerText = fs.readFileSync(messageDelivery.messageDeliveriesFile(), 'utf8')
  assert.equal(ledgerText.includes('Only once'), false)
  assert.equal(ledgerText.includes('Steering edited'), false)
  for (const warning of calls.warnings) {
    assert.equal(warning.includes('Only once'), false)
    assert.equal(warning.includes('Steering edited'), false)
  }
})

await check('resume wakes only an idle target with pending work and never resolves a cold agent early', async () => {
  resetWorld()
  const agent = addLiveAgent(WORKER_ID, 'idle')
  agent.inbox.nextTurn.push(plainUserMessage('user-r1', 'Pending user prompt'))
  const resumed = await callQueue({ session: WORKER_ID, action: 'resume' })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.status, 'resumed')
  assert.deepEqual(calls.resumeQueue[0], { sessionId: WORKER_ID })
  assert.equal(calls.resolveAgent.length, 0)

  agent.status = 'running'
  const running = await callQueue({ session: WORKER_ID, action: 'resume' })
  assert.equal(running.ok, false)
  assert.equal(running.code, 'already-running')
  assert.equal(calls.resumeQueue.length, 1)

  agent.status = 'idle'
  agent.inbox.nextTurn = []
  agent.inbox.nextStep = []
  const empty = await callQueue({ session: WORKER_ID, action: 'resume' })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'no-pending')
  assert.equal(calls.resumeQueue.length, 1)

  agents.delete(WORKER_ID)
  projectionHandler = async () => ({ kind: 'sequenced', values: { inbox: { 'next-turn': [plainUserMessage('cold-r1', 'Cold pending')], 'next-step': [] } } })
  const cold = await callQueue({ session: WORKER_ID, action: 'resume' })
  assert.equal(cold.ok, true)
  assert.equal(cold.status, 'resumed')
  assert.equal(calls.resumeQueue.length, 2)
  assert.equal(calls.resolveAgent.length, 0)

  projectionHandler = async () => null
  const unreadable = await callQueue({ session: WORKER_ID, action: 'resume' })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.code, 'queue-unavailable')
  assert.equal(calls.resumeQueue.length, 2)
  assert.equal(calls.resolveAgent.length, 0)
})

await check('catalog marks only live agents with pending supervisor messages and never wakes or resolves sessions', async () => {
  resetWorld()
  const state = store.loadState()
  state.sessions[WORKER2_ID] = workerRecord(WORKER2_ID, 'Worker Two')
  state.sessions[COLD_ID] = workerRecord(COLD_ID, 'Cold Worker')
  store.saveState(state)
  native.set(WORKER2_ID, summary(WORKER2_ID, 'Worker Two'))
  native.set(COLD_ID, summary(COLD_ID, 'Cold Worker'))
  const first = addLiveAgent(WORKER_ID, 'running')
  first.inbox.nextTurn.push(supervisorNotice('live-q1', 'Live queued'), plainUserMessage('live-u1', 'User'))
  first.inbox.nextStep.push(supervisorNotice('live-s1', 'Live steering'))
  const second = addLiveAgent(WORKER2_ID, 'running')
  second.inbox.nextTurn.push(plainUserMessage('second-u1', 'Only user'))
  const withoutAgents = { ...ctx, get(name) { return name === 'sessions' ? ctx.get('sessions') : undefined } }
  const catalog = await core.handleCatalog(ctx, { compact: true })
  assert.equal(catalog.ok, true)
  const row = id => catalog.sessions.find(item => item.id === id)
  assert.equal(row(WORKER_ID).queuePending, 2)
  assert.equal('queuePending' in row(WORKER2_ID), false)
  assert.equal('queuePending' in row(COLD_ID), false)
  const rendered = core.renderCatalog(catalog)
  const liveLine = rendered.split('\n').find(line => line.includes(`id=${WORKER_ID}`))
  assert.match(liveLine, / \| pending=2/)
  assert.doesNotMatch(liveLine, /pending=1/)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.projections, 0)
  const degraded = await core.handleCatalog(withoutAgents, { compact: false })
  assert.equal(degraded.ok, true)
  assert.equal(degraded.sessions.some(item => item.queuePending > 0), false)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.projections, 0)
})

await check('queue helpers treat missing queue state as unknown, not empty, and never leak bodies to diagnostics', async () => {
  const unknownSnapshot = { ok: false, code: 'queue-unavailable' }
  assert.deepEqual(queueControl.buildDeliveryQueueReceipt(unknownSnapshot, { messageId: 'id' }, {}), { state: 'unknown', supervisorPending: null })
  const secret = 'QUEUE_TEST_SECRET_BODY_12345'
  resetWorld()
  const agent = addLiveAgent()
  agent.inbox.nextTurn.push(supervisorNotice('secret-id', secret))
  await callQueue({ session: WORKER_ID })
  const warningText = calls.warnings.join('\n')
  assert.equal(warningText.includes(secret), false)
  const file = diagnostics.diagnosticsFile()
  if (fs.existsSync(file)) assert.equal(fs.readFileSync(file, 'utf8').includes(secret), false)
  assert.equal(JSON.stringify(await callQueue({ session: WORKER_ID })).length > 0, true)
})

console.log(`\n${passed}/${passed + failures.length} queue checks passed`)
try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
if (failures.length) {
  for (const failure of failures) console.error(failure.error)
  process.exit(1)
}
