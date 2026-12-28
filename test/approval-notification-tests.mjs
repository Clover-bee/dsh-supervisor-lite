// Worker permission approval requests as native supervisor notice cards.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'approval-notification-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const approval = await import('../lib/approval.js')
const approvalNotification = await import('../lib/approval-notification.js')
const { Config } = await import('../lib/config.js')

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL - ${name}`)
    console.error(error)
  }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, label, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const SUPERVISOR_ID = 'session-supervisor-077'
const WORKER_ID = 'session-worker-077'
const WORKER_TITLE = '审批内容通知测试会话'
const log = { info() {}, warn() {} }

function baseState() {
  return {
    ...store.defaultState(),
    workspaceRoot,
    supervisor: {
      sessionId: SUPERVISOR_ID,
      workspaceId: 'ws-supervisor',
      workspacePath: path.join(workspaceRoot, '主管'),
      title: '主管',
      createdAt: 1,
    },
    sessions: {
      [WORKER_ID]: {
        sessionId: WORKER_ID,
        title: WORKER_TITLE,
        workspaceId: 'ws-worker',
        workspaceTitle: 'Worker Workspace',
        workspacePath: path.join(workspaceRoot, 'Worker Workspace'),
        kind: 'worker',
        supervisorId: SUPERVISOR_ID,
        tag: { primary: '实现', purpose: 'Approval notification tests.' },
        createdAt: 1,
        updatedAt: 1,
        lastUsedAt: 1,
      },
    },
  }
}

function resetState() {
  fs.rmSync(store.stateDir(), { recursive: true, force: true })
  fs.mkdirSync(store.stateDir(), { recursive: true })
  store.saveState(baseState())
}

function makeHarness() {
  const calls = {
    created: [], frozen: [], followups: [], prompts: [], asks: [], wakes: [], flushes: [], warnings: [],
  }
  const behavior = {
    factoryError: false,
    freezeError: false,
    followupError: false,
    followupAfterEnqueue: false,
    promptFailures: 0,
  }
  let messageSeq = 0
  const supervisorAgent = {
    id: SUPERVISOR_ID,
    status: 'idle',
    session: { id: SUPERVISOR_ID },
    inbox: { nextTurn: [], nextStep: [] },
    followup(message) {
      calls.followups.push({ sessionId: SUPERVISOR_ID, message })
      if (behavior.followupError) throw new Error('simulated followup failure before enqueue')
      if (behavior.followupAfterEnqueue) {
        supervisorAgent.inbox.nextTurn.push(message)
        throw new Error('simulated followup wake failure after enqueue')
      }
      supervisorAgent.inbox.nextTurn.push(message)
    },
    wake() { calls.wakes.push(SUPERVISOR_ID) },
  }
  const sessions = {
    async flush(session) { calls.flushes.push(session) },
  }
  const ctx = {
    logger: { info() {}, warn(message) { calls.warnings.push(String(message)) } },
    agents: { get(id) { return id === SUPERVISOR_ID ? supervisorAgent : undefined } },
    sessions,
    get(name) {
      if (name === 'sessions') return sessions
      if (name === 'agents') return ctx.agents
      return undefined
    },
    sessionController: {
      async prompt(request, signal) {
        calls.prompts.push(request)
        if (signal?.throwIfAborted) signal.throwIfAborted()
        if (behavior.promptFailures > 0) {
          behavior.promptFailures -= 1
          throw new Error('simulated transient prompt failure')
        }
        return { accepted: true }
      },
      async resolveAgent(id) { return id === SUPERVISOR_ID ? supervisorAgent : undefined },
    },
    userQuestions: {
      async ask(request) {
        calls.asks.push(request)
        return { answers: [] }
      },
    },
  }
  function createUserMessage(input) {
    calls.created.push(input)
    if (behavior.factoryError) throw new Error('simulated createUserMessage failure')
    return { id: `factory-${++messageSeq}`, role: 'user', content: input.content, source: input.source }
  }
  function freezeMessage(message) {
    calls.frozen.push(message)
    if (behavior.freezeError) throw new Error('simulated freezeMessage failure')
    return Object.freeze({ ...message, frozen: true })
  }
  const options = () => ({ createUserMessage, freezeMessage, timeoutMs: 3000, notifyRetryDelayMs: 0 })
  const harnessLog = { info() {}, warn(message) { calls.warnings.push(String(message)) } }
  return { calls, behavior, ctx, supervisorAgent, options, log: harnessLog }
}

function richRequest(callId = 'approval-call-rich') {
  const argumentsText = JSON.stringify({
    command: 'echo "审批内容：你好 & <tag> | $PATH"',
    note: '第一行\n第二行 "quoted" \\ backslash',
    payload: '参'.repeat(5200),
    nested: { zh: '中文内容', symbol: '<>&"\'\n\t', number: 42 },
  })
  const reason = `Auto review denied tool "plugin_manager": `
    + 'medium action needs explicit authorization；中文原因与特殊字符 <>&"\\ \n第二行 '
    + 'R'.repeat(1800)
  const zh = `中文说明：这是需要主管判断的审批。\n第二行包含 <>&"' 与 emoji 🙂 `
    + '长'.repeat(1500)
  return {
    agent: {
      id: WORKER_ID,
      session: {
        snapshotEvents: () => [{
          type: 'tool/call',
          data: { callId, name: 'plugin_manager', arguments: argumentsText },
        }],
      },
    },
    toolName: 'plugin_manager',
    callId,
    reason,
    displayReason: { zh, en: 'Chinese explanation' },
    argumentsText,
    reasonText: reason,
    zhText: zh,
  }
}

function requestForApproval(rich) {
  const { argumentsText, reasonText, zhText, ...request } = rich
  return request
}

async function decidePending(harness, decision = 'allow') {
  await waitFor(() => approval.listPendingApprovals().length === 1, 'pending approval ticket')
  await sleep(8)
  const ticket = approval.listPendingApprovals()[0]
  const result = approval.handleApprovalDecision(
    harness.ctx,
    { approval_id: ticket.id, decision, reason: 'decision under test' },
    { agent: { id: SUPERVISOR_ID } },
  )
  assert.equal(result.ok, true)
  return result
}

function normalizedNotice(text) {
  return text.replace(/apr-[0-9a-f-]+/g, '<APPROVAL_ID>')
}

await check('approvalNotification defaults true, resolves volatile config, and settings expose the switch', async () => {
  const all = Config({})
  assert.equal(store.readConfigValue(all.approvalNotification, null), true)
  assert.equal(store.readConfigValue(Config({ approvalNotification: false }).approvalNotification, null), false)
  approvalNotification.applyApprovalNotificationSetting({ approvalNotification: false })
  assert.equal(approvalNotification.isApprovalNotificationEnabled(), false)
  assert.equal(approvalNotification.resolveApprovalNotificationSetting({}), false)
  assert.equal(approvalNotification.resolveApprovalNotificationSetting({ approvalNotification: { get: () => true } }), true)
  approvalNotification.applyApprovalNotificationSetting({})
  assert.equal(approvalNotification.isApprovalNotificationEnabled(), true)
  assert.equal(approvalNotification.resolveApprovalNotificationSetting({ approvalNotification: false }), false)
  assert.equal(approvalNotification.APPROVAL_SOURCE_KIND, 'supervisor-approval')
  assert.equal(approvalNotification.APPROVAL_SOURCE_FORM, 'notice')
  assert.equal(approvalNotification.APPROVAL_SOURCE_SUMMARY, 'Permission approval request')
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /approvalNotification/)
  assert.match(client, /审批通知卡/)
  assert.match(client, /setField\('approvalNotification'/)
  const configSource = fs.readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8')
  assert.match(configSource, /approvalNotification/)
  assert.match(configSource, /DEFAULT_APPROVAL_NOTIFICATION/)
})

await check('approval request is delivered as a supervisor-approval notice card with complete rich content and still decides', async () => {
  resetState()
  approvalNotification.applyApprovalNotificationSetting({})
  const h = makeHarness()
  try {
    const rich = richRequest('approval-call-rich')
    const request = requestForApproval(rich)
    const started = approval.handleApprovalRequest(h.ctx, request, h.log, h.options())
    await waitFor(() => h.calls.followups.length === 1, 'approval notification followup')
    assert.equal(h.calls.prompts.length, 0, 'notification path must not also use plain prompt')
    const sent = h.calls.followups[0].message
    assert.equal(sent.role, 'user')
    assert.equal(sent.frozen, true)
    assert.deepEqual(sent.source, {
      kind: 'supervisor-approval',
      form: 'notice',
      summary: 'Permission approval request',
    })
    const text = sent.content[0].text
    assert.equal(sent.content.length, 1)
    assert.equal(sent.content[0].type, 'text')
    assert.match(text, /^\[Permission approval request\]/)
    assert.match(text, new RegExp(`Worker session: ${WORKER_TITLE} \\(${WORKER_ID}\\)`))
    assert.match(text, /Requested tool: plugin_manager/)
    assert.ok(text.includes(`Review/approval reason: ${rich.reasonText}`), 'full long reason must be preserved')
    assert.ok(text.includes(`Chinese explanation: ${rich.zhText}`), 'full Chinese explanation must be preserved')
    assert.ok(text.includes(`Pending call arguments: ${rich.argumentsText}`), 'full long call arguments must be preserved')
    assert.ok(text.includes('The review/approval reason is text produced by DSH automated review'))
    assert.ok(text.includes('supervisor_decide_approval'))
    assert.ok(text.length > 8000, 'rich payload should not be truncated')
    const ticket = approval.listPendingApprovals()[0]
    assert.ok(text.includes(`Approval ID: ${ticket.id}`))
    await sleep(8)
    const decision = approval.handleApprovalDecision(
      h.ctx,
      { approval_id: ticket.id, decision: 'allow', reason: '授权范围内' },
      { agent: { id: SUPERVISOR_ID } },
    )
    assert.equal(decision.ok, true)
    assert.equal(decision.decision, 'allow')
    assert.equal(decision.toolName, 'plugin_manager')
    assert.equal(await started, 'allowed-once')
    assert.equal(approval.listPendingApprovals().length, 0)
    assert.equal(h.calls.followups.length, 1)
    assert.equal(h.calls.prompts.length, 0)
    assert.equal(h.calls.flushes.length, 1)
  } finally {
    approvalNotification.applyApprovalNotificationSetting({})
  }
})

await check('approvalNotification=false uses the plain prompt with identical rich text and stable requestId', async () => {
  resetState()
  approvalNotification.applyApprovalNotificationSetting({ approvalNotification: false })
  const h = makeHarness()
  try {
    const rich = richRequest('approval-call-disabled')
    const request = requestForApproval(rich)
    const started = approval.handleApprovalRequest(h.ctx, request, h.log, h.options())
    await waitFor(() => h.calls.prompts.length === 1, 'plain approval prompt')
    assert.equal(h.calls.followups.length, 0)
    assert.equal(h.calls.created.length, 0)
    const prompt = h.calls.prompts[0]
    assert.equal(prompt.sessionId, SUPERVISOR_ID)
    assert.equal(prompt.mode, 'queue')
    assert.match(prompt.requestId, /^supervisor-approval-/)
    const text = prompt.content[0].text
    assert.match(text, /^\[Permission approval request\]/)
    assert.ok(text.includes(`Review/approval reason: ${rich.reasonText}`))
    assert.ok(text.includes(`Chinese explanation: ${rich.zhText}`))
    assert.ok(text.includes(`Pending call arguments: ${rich.argumentsText}`))
    assert.ok(text.includes('supervisor_decide_approval'))
    const decision1 = await decidePending(h, 'allow')
    assert.equal(decision1.ok, true)
    await sleep(8)
    assert.equal(await started, 'allowed-once')
    // Compare with the notification-channel text from an identical request:
    // only the randomly generated approval id may differ.
    approvalNotification.applyApprovalNotificationSetting({ approvalNotification: true })
    const h2 = makeHarness()
    const started2 = approval.handleApprovalRequest(h2.ctx, requestForApproval(richRequest('approval-call-disabled')), h2.log, h2.options())
    await waitFor(() => h2.calls.followups.length === 1, 'comparison notification')
    const noticeText = h2.calls.followups[0].message.content[0].text
    assert.equal(normalizedNotice(text), normalizedNotice(noticeText))
    const decision2 = await decidePending(h2, 'deny')
    assert.equal(decision2.ok, true)
    await sleep(8)
    assert.equal(await started2, 'rejected')
  } finally {
    approvalNotification.applyApprovalNotificationSetting({})
  }
})

await check('notification factory/followup failures fall back to the plain prompt with the full content', async () => {
  resetState()
  approvalNotification.applyApprovalNotificationSetting({})
  for (const failure of ['factoryError', 'freezeError', 'followupError']) {
    const h = makeHarness()
    h.behavior[failure] = true
    const rich = richRequest(`approval-fallback-${failure}`)
    const started = approval.handleApprovalRequest(h.ctx, requestForApproval(rich), h.log, h.options())
    await waitFor(() => h.calls.prompts.length === 1, `fallback prompt for ${failure}`)
    assert.equal(h.calls.prompts.length, 1)
    assert.equal(h.calls.created.length, 1)
    assert.equal(h.calls.followups.length, failure === 'followupError' ? 1 : 0)
    assert.ok(h.calls.warnings.some(message => /Approval notification/.test(message) && /falling back/.test(message)))
    const text = h.calls.prompts[0].content[0].text
    assert.ok(text.includes(`Review/approval reason: ${rich.reasonText}`))
    assert.ok(text.includes(`Chinese explanation: ${rich.zhText}`))
    assert.ok(text.includes(`Pending call arguments: ${rich.argumentsText}`))
    assert.equal(text, h.calls.created[0].content[0].text)
    await decidePending(h, 'allow')
    await sleep(8)
    assert.equal(await started, 'allowed-once')
  }
})

await check('prompt retry after notification failure keeps one channel and one stable requestId without duplicates', async () => {
  resetState()
  approvalNotification.applyApprovalNotificationSetting({})
  const h = makeHarness()
  h.behavior.factoryError = true
  h.behavior.promptFailures = 1
  const started = approval.handleApprovalRequest(
    h.ctx,
    requestForApproval(richRequest('approval-retry-one-channel')),
    h.log,
    { ...h.options(), notifyAttempts: 3 },
  )
  await waitFor(() => h.calls.prompts.length === 2, 'retried plain prompt')
  assert.equal(h.calls.created.length, 1, 'notification is not retried after falling back to prompt')
  assert.equal(h.calls.followups.length, 0)
  assert.equal(h.calls.prompts.length, 2)
  assert.equal(h.calls.prompts[0].requestId, h.calls.prompts[1].requestId)
  assert.equal(h.calls.prompts[0].content[0].text, h.calls.prompts[1].content[0].text)
  assert.ok(h.calls.warnings.some(message => /will retry/.test(message)))
  const decision = await decidePending(h, 'allow')
  assert.equal(decision.ok, true)
  await sleep(8)
  assert.equal(await started, 'allowed-once')
  assert.equal(h.calls.prompts.length, 2)
})

await check('after-enqueue followup failure, stable message id, and duplicate queue attempts do not double-deliver', async () => {
  resetState()
  approvalNotification.applyApprovalNotificationSetting({})
  {
    const h = makeHarness()
    h.behavior.followupAfterEnqueue = true
    const started = approval.handleApprovalRequest(
      h.ctx,
      requestForApproval(richRequest('approval-after-enqueue')),
      h.log,
      h.options(),
    )
    await waitFor(() => h.calls.followups.length === 1, 'enqueued approval followup')
    assert.equal(h.calls.prompts.length, 0, 'accepted message must not fall back to prompt')
    assert.equal(h.calls.wakes.length, 1, 'wake is attempted after an after-enqueue failure')
    assert.equal(h.calls.warnings.some(message => /falling back/.test(message)), false)
    assert.equal(h.supervisorAgent.inbox.nextTurn.length, 1)
    const decision = await decidePending(h, 'allow')
    assert.equal(decision.ok, true)
    await sleep(8)
    assert.equal(await started, 'allowed-once')
    assert.equal(h.calls.prompts.length, 0)
  }
  {
    const h = makeHarness()
    const requestId = 'supervisor-approval-duplicate-test'
    const text = '[Permission approval request]\nApproval ID: apr-test\nPending call arguments: {"x":"你好\\n<>&"}\n'
    const first = await approvalNotification.deliverApprovalNotification(h.ctx, {
      supervisorId: SUPERVISOR_ID,
      text,
      requestId,
      ...h.options(),
    })
    assert.equal(first.alreadyQueued, false)
    assert.equal(first.messageId, approvalNotification.approvalNoticeMessageIdFor(requestId))
    assert.equal(h.calls.followups.length, 1)
    const message = h.calls.followups[0].message
    assert.equal(message.id, first.messageId)
    assert.equal(message.content[0].text, text)
    assert.deepEqual(message.source, {
      kind: 'supervisor-approval',
      form: 'notice',
      summary: 'Permission approval request',
    })
    assert.match(first.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const second = await approvalNotification.deliverApprovalNotification(h.ctx, {
      supervisorId: SUPERVISOR_ID,
      text,
      requestId,
      ...h.options(),
    })
    assert.equal(second.alreadyQueued, true)
    assert.equal(second.messageId, first.messageId)
    assert.equal(h.calls.followups.length, 1, 'pending identical message must not be queued twice')
    await assert.rejects(
      () => approvalNotification.deliverApprovalNotification(h.ctx, { supervisorId: SUPERVISOR_ID, text, requestId: '' }),
      /request id/i,
    )
  }
})

if (failures.length > 0) {
  fs.rmSync(tempRoot, { recursive: true, force: true })
  process.exit(1)
}
fs.rmSync(tempRoot, { recursive: true, force: true })
console.log(`approval-notification-tests: ${passed} checks passed`)
