// Feature and language checks: report notification opt-in, purge_missing_session,
// and the English prompt/tool boundary. Run with the DSH Node:
//   node test/report-and-purge-tests.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'report-and-purge-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const policy = await import('../lib/policy.js')
const preset = await import('../preset.js')
const toolset = await import('../lib/toolset.js')
const actionGuide = await import('../lib/action-guide.js')
const splitTools = await import('../lib/split-tools.js')
const inbox = await import('../lib/report-inbox.js')
const delivery = await import('../lib/report-delivery.js')
const personaDefaults = await import('../lib/persona-defaults.js')
const persona = await import('../lib/persona.js')
const proactive = await import('../lib/proactive-reminder.js')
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

const SUPERVISOR_ID = 'session-supervisor-071'
const GHOST_ID = 'session-ghost-071'
const ALIVE_ID = 'session-alive-071'
const REPORT_WORKER_ID = 'session-report-worker-071'
const REPORT_CALL_ID = 'call-report-071'
  let supervisorCallSeq = 0
  const supervisorExec = {
    agent: { id: SUPERVISOR_ID },
    signal: new AbortController().signal,
    get callId() { return `call-supervisor-071-${++supervisorCallSeq}` },
  }
const goodTag = { primary: '实现', purpose: 'Verify supervisor behavior.' }

const calls = {
  prompts: [], cancels: [], asks: [], resolved: [], followups: [], archives: [], deletes: [],
  factories: [], notifications: [], flushes: [],
}
const behavior = {
  listError: null,
  resolveError: null,
  followupError: null,
  promptError: null,
  factoryError: null,
  onAsk: null,
  askResponse: 'approve',
}
let nativeSessions = []
const agent = {
  id: 'agent-supervisor',
  status: 'idle',
  session: { id: 'supervisor-native-session' },
  followup(message) {
    calls.followups.push(message)
    if (behavior.followupError) throw new Error('followup rejected')
  },
}
const ctx = {
  logger: { info() {}, warn(message) { calls.notifications.push(String(message)) } },
  get(name) {
    if (name === 'sessions') return { async flush(session) { calls.flushes.push(session) } }
    return undefined
  },
  sessionController: {
    async list() {
      if (behavior.listError) throw new Error('list unavailable')
      return { items: nativeSessions.map(item => ({ ...item })) }
    },
    async resolveAgent(sessionId) {
      calls.resolved.push(sessionId)
      if (behavior.resolveError) throw new Error('agent unavailable')
      return { agent }
    },
    async prompt(request, signal) {
      signal?.throwIfAborted?.()
      calls.prompts.push(request)
      if (behavior.promptError) throw new Error('prompt rejected')
      return { accepted: true }
    },
    async cancel(request) {
      calls.cancels.push(request)
      return { accepted: true }
    },
  },
  workspaceRegistry: {
    archivedSessionIds: [],
    list() { return [] },
    async archiveSession(sessionId) {
      calls.archives.push(sessionId)
      throw new Error('purge must not call archiveSession')
    },
    async unarchiveSession(sessionId) {
      throw new Error('purge must not call unarchiveSession')
    },
  },
  sessionDelete(sessionId) {
    calls.deletes.push(sessionId)
    throw new Error('purge must not call session delete')
  },
  userQuestions: {
    async ask(request) {
      calls.asks.push(request)
      if (behavior.onAsk) await behavior.onAsk(request)
      if (behavior.askResponse === 'reject') {
        return { answers: [{ id: 'supervisor-confirm', selected: ['退回修改'] }] }
      }
      return { answers: [{ id: 'supervisor-confirm', selected: ['确认执行'] }] }
    },
  },
  permissionPresets: {
    async catalog() { return { options: [], defaultPreset: 'workspace-write' } },
  },
}
const effects = []
const sections = []
const tools = []
const applyCtx = {
  ...ctx,
  effect(fn, label) { effects.push(label); return fn() },
  systemPrompt: { section(section) { sections.push(section); return () => {} } },
  tools: { register(tool) { tools.push(tool); return () => {} }, restrict() { return () => {} } },
  userQuestions: ctx.userQuestions,
  sessionController: ctx.sessionController,
  workspaceRegistry: ctx.workspaceRegistry,
  permissionPresets: ctx.permissionPresets,
}
preset.apply(applyCtx)
const tool = name => {
  const found = tools.find(item => item.name === name)
  assert.ok(found, `missing tool ${name}`)
  return found
}

function workerRecord(sessionId, title, tag = goodTag) {
  return {
    sessionId,
    title,
    workspaceId: 'ws-alive',
    workspaceTitle: 'Workspace',
    workspacePath: path.join(workspaceRoot, 'Workspace'),
    kind: 'worker',
    supervisorId: SUPERVISOR_ID,
    tag: JSON.parse(JSON.stringify(tag)),
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
}

function resetCalls() {
  for (const value of Object.values(calls)) value.length = 0
  calls.archives = []
  calls.deletes = []
  behavior.listError = null
  behavior.resolveError = null
  behavior.followupError = null
  behavior.promptError = null
  behavior.factoryError = null
  behavior.onAsk = null
  behavior.askResponse = 'approve'
  agent.status = 'idle'
  ctx.workspaceRegistry.archivedSessionIds = []
}

function clearStorageFiles() {
  const dir = store.stateDir()
  fs.mkdirSync(dir, { recursive: true })
  for (const name of ['state.json', 'state.json.bak', 'inbox.json', 'inbox.json.bak', 'report-deliveries.json', 'report-deliveries.json.bak']) {
    fs.rmSync(path.join(dir, name), { force: true })
  }
  inbox.resetInboxCache()
}

function seedState() {
  resetCalls()
  clearStorageFiles()
  const state = store.defaultState()
  state.workspaceRoot = workspaceRoot
  state.supervisor = {
    sessionId: SUPERVISOR_ID,
    workspaceId: 'ws-supervisor',
    workspacePath: path.join(workspaceRoot, '主管'),
    title: '主管',
    tag: JSON.parse(JSON.stringify(store.SUPERVISOR_TAG)),
    createdAt: 1,
  }
  state.sessions = {
    [GHOST_ID]: workerRecord(GHOST_ID, 'Ghost Worker'),
    [ALIVE_ID]: workerRecord(ALIVE_ID, 'Alive Worker'),
    [REPORT_WORKER_ID]: workerRecord(REPORT_WORKER_ID, 'Report Worker'),
  }
  state.notes = [
    {
      id: 'note-1', text: 'Keep the history link to the ghost session.', kind: 'fact', scope: 'global',
      status: 'active', session_id: GHOST_ID, source: 'test fixture', createdAt: 1, updatedAt: 1,
    },
    {
      id: 'note-2', text: 'A second note must survive untouched.', kind: 'decision', scope: 'global',
      status: 'active', createdAt: 2, updatedAt: 2,
    },
  ]
  state.noteSeq = 2
  store.saveState(state)
  nativeSessions = [
    { sessionId: ALIVE_ID, title: 'Alive Worker', running: false, blank: false, cwd: path.join(workspaceRoot, 'Workspace') },
    { sessionId: REPORT_WORKER_ID, title: 'Report Worker', running: false, blank: false, cwd: path.join(workspaceRoot, 'Workspace') },
  ]
  return state
}

function backupFiles() {
  const dir = store.stateDir()
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(name => name.startsWith('state.json.pre-purge-missing-')).sort()
}

function reportExec(callId = REPORT_CALL_ID) {
  return { agent: { id: REPORT_WORKER_ID }, callId, signal: new AbortController().signal }
}

function messageFactory(input) {
  calls.factories.push(input)
  if (behavior.factoryError) throw new Error('message factory unavailable')
  return { id: 'msg-test', role: 'user', content: input.content, source: input.source }
}

function cjkFree(text, allowed = []) {
  let remaining = String(text)
  for (const token of allowed) remaining = remaining.split(token).join('')
  return !/[\u3400-\u9fff]/.test(remaining)
}

function collectDescriptions(value, out = []) {
  if (!value || typeof value !== 'object') return out
  if (typeof value.description === 'string') out.push(value.description)
  for (const [key, child] of Object.entries(value)) {
    if (key === 'enum') continue
    if (child && typeof child === 'object') collectDescriptions(child, out)
  }
  return out
}

let toolNames = []
await check('config and settings expose reportNotification, default off', async () => {
  const parsed = Config({})
  assert.equal(parsed.reportNotification.get(), false)
  assert.equal(delivery.resolveReportNotificationSetting(parsed), false)
  assert.equal(delivery.resolveReportNotificationSetting({ reportNotification: true }), true)
  assert.equal(delivery.resolveReportNotificationSetting({ reportNotification: { get: () => true } }), true)
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /reportNotification/)
  assert.match(client, /回报通知卡/)
  assert.match(client, /setField\('reportNotification'/)
  assert.match(client, /默认关闭/)
  assert.match(client, /不可用时自动回退原消息通道/)
})

await check('default report path keeps sessionController.prompt unchanged', async () => {
  seedState()
  calls.resolved.length = 0
  const exec = reportExec()
  const identity = delivery.reportIdentityFor(exec, REPORT_WORKER_ID)
  const result = await core.handleReport(ctx, { message: 'Finished the job.' }, exec, { reportNotification: false })
  assert.equal(result.ok, true)
  assert.equal(result.reportedTo, 'supervisor')
  assert.equal(result.deliveryMethod, 'prompt')
  assert.equal(result.deduplicated, undefined)
  assert.equal(result.reportId, identity.reportId)
  assert.equal(calls.resolved.length, 0)
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.prompts[0].sessionId, SUPERVISOR_ID)
  assert.equal(calls.prompts[0].mode, 'queue')
  assert.equal(calls.prompts[0].requestId, identity.requestId)
  assert.match(identity.reportId, /^report-[0-9a-f]{32}$/)
  assert.match(identity.requestId, /^supervisor-report-[0-9a-f]{32}$/)
  const text = calls.prompts[0].content[0].text
  assert.ok(text.startsWith('[Session report] (automatically forwarded from a worker session)'))
  assert.match(text, /Session ID: session-report-worker-071/)
  assert.match(text, /Report:\nFinished the job\./)
  assert.ok(cjkFree(text, ['实现', '主管']))
  const loaded = inbox.loadInbox()
  assert.equal(loaded.reports.length, 1)
  assert.equal(loaded.reports[0].text, 'Finished the job.')
  assert.equal(loaded.reports[0].reportId, identity.reportId)
  assert.equal(store.loadState().sessions[REPORT_WORKER_ID].lastReportAt > 0, true)
  // Every delivered report is recorded in the ledger, including the default prompt path.
  assert.equal(fs.existsSync(delivery.reportDeliveriesFile()), true)
  assert.equal(delivery.wasReportDelivered(identity.reportId, REPORT_WORKER_ID), true)
  assert.equal(delivery.wasReportDelivered(identity.reportId, ALIVE_ID), false)
  const rendered = core.renderReport(result)
  assert.match(rendered, /Report delivered to the supervisor/)
  assert.ok(cjkFree(rendered))
})

await check('report notification uses resolveAgent + custom source + followup for running and idle supervisors', async () => {
  seedState()
  agent.status = 'running'
  const first = await core.handleReport(ctx, { message: 'Running report.' }, reportExec('call-running'), {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(first.deliveryMethod, 'notification')
  assert.equal(calls.prompts.length, 0)
  assert.equal(calls.resolved[0], SUPERVISOR_ID)
  assert.equal(calls.followups.length, 1)
  const message = calls.followups[0]
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, {
    kind: delivery.REPORT_SOURCE_KIND,
    form: delivery.REPORT_SOURCE_FORM,
    summary: delivery.REPORT_SOURCE_SUMMARY,
  })
  assert.equal(message.source.kind, 'supervisor-report')
  assert.equal(message.source.kind === 'agent-message', false)
  assert.equal(message.source.form, 'notice')
  const text = message.content[0].text
  assert.ok(text.startsWith('[Session report] (automatically forwarded from a worker session)'))
  assert.match(text, /Report:\nRunning report\./)
  assert.ok(cjkFree(text, ['实现', '主管']))
  const runningIdentity = delivery.reportIdentityFor(reportExec('call-running'), REPORT_WORKER_ID)
  assert.equal(first.reportId, runningIdentity.reportId)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(inbox.loadInbox().reports[0].text, 'Running report.')
  assert.equal(inbox.loadInbox().reports[0].reportId, runningIdentity.reportId)
  assert.equal(delivery.wasReportDelivered(runningIdentity.reportId, REPORT_WORKER_ID), true)
  assert.ok(fs.existsSync(delivery.reportDeliveriesFile()))

  agent.status = 'idle'
  const second = await core.handleReport(ctx, { message: 'Idle report.' }, reportExec('call-idle'), {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(second.deliveryMethod, 'notification')
  assert.equal(calls.prompts.length, 0)
  assert.equal(calls.followups.length, 2)
  assert.equal(inbox.loadInbox().reports.length, 2)
})

await check('report notification falls back to prompt on live-agent/followup failures without losing the report', async () => {
  seedState()
  behavior.resolveError = true
  const first = await core.handleReport(ctx, { message: 'Agent unavailable report.' }, reportExec('call-resolve-fail'), {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(first.deliveryMethod, 'prompt-fallback')
  assert.equal(calls.followups.length, 0)
  assert.equal(calls.prompts.length, 1)
  assert.ok(calls.prompts[0].content[0].text.startsWith('[Session report] (automatically forwarded from a worker session)'))
  const resolveIdentity = delivery.reportIdentityFor(reportExec('call-resolve-fail'), REPORT_WORKER_ID)
  assert.equal(calls.prompts[0].requestId, resolveIdentity.requestId)
  assert.equal(first.reportId, resolveIdentity.reportId)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(delivery.wasReportDelivered(resolveIdentity.reportId, REPORT_WORKER_ID), true)
  assert.ok(fs.existsSync(delivery.reportDeliveriesFile()))

  seedState()
  behavior.followupError = true
  const second = await core.handleReport(ctx, { message: 'Followup failure report.' }, reportExec('call-followup-fail'), {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(second.deliveryMethod, 'prompt-fallback')
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.prompts.length, 1)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(inbox.loadInbox().reports[0].text, 'Followup failure report.')
  assert.ok(fs.existsSync(delivery.reportDeliveriesFile()))

  seedState()
  behavior.resolveError = true
  behavior.promptError = true
  await assert.rejects(
    () => core.handleReport(ctx, { message: 'Both paths fail.' }, reportExec('call-both-fail'), {
      reportNotification: true,
      reportDelivery: { createUserMessage: messageFactory },
    }),
    /Failed to deliver the report to the supervisor/,
  )
  assert.equal(inbox.loadInbox().reports.length, 0)
  assert.equal(store.loadState().sessions[REPORT_WORKER_ID].lastReportAt, undefined)
})

await check('reportId makes notification followup and inbox writes idempotent', async () => {
  seedState()
  const exec = reportExec()
  const identity = delivery.reportIdentityFor(exec, REPORT_WORKER_ID)
  const first = await core.handleReport(ctx, { message: 'Only once.' }, exec, {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  const second = await core.handleReport(ctx, { message: 'Only once.' }, exec, {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(first.reportId, identity.reportId)
  assert.equal(second.reportId, identity.reportId)
  assert.equal(second.deduplicated, true)
  assert.equal(second.deliveryMethod, 'already-delivered')
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.prompts.length, 0)
  const reports = inbox.loadInbox().reports
  assert.equal(reports.length, 1)
  assert.equal(reports[0].reportId, identity.reportId)
  assert.equal(delivery.loadReportDeliveries().filter(entry => entry.reportId === identity.reportId).length, 1)
  const distinct = await core.handleReport(ctx, { message: 'A genuinely new report.' }, reportExec('call-report-072'), {
    reportNotification: true,
    reportDelivery: { createUserMessage: messageFactory },
  })
  assert.equal(distinct.deduplicated, undefined)
  assert.equal(calls.followups.length, 2)
  assert.equal(inbox.loadInbox().reports.length, 2)

  // The default prompt path shares the same ledger and dedupe behavior.
  seedState()
  const defaultExec = reportExec('call-default-once')
  const defaultIdentity = delivery.reportIdentityFor(defaultExec, REPORT_WORKER_ID)
  const defaultFirst = await core.handleReport(ctx, { message: 'Default once.' }, defaultExec, { reportNotification: false })
  const defaultSecond = await core.handleReport(ctx, { message: 'Default once.' }, defaultExec, { reportNotification: false })
  assert.equal(defaultFirst.deliveryMethod, 'prompt')
  assert.equal(defaultFirst.reportId, defaultIdentity.reportId)
  assert.equal(defaultSecond.deliveryMethod, 'already-delivered')
  assert.equal(defaultSecond.deduplicated, true)
  assert.equal(defaultSecond.reportId, defaultIdentity.reportId)
  assert.equal(calls.prompts.length, 1)
  assert.equal(calls.prompts[0].requestId, defaultIdentity.requestId)
  assert.equal(inbox.loadInbox().reports.length, 1)
  assert.equal(delivery.loadReportDeliveries().filter(entry => entry.reportId === defaultIdentity.reportId).length, 1)
  // A second distinct report writes the ledger again and rotates the previous copy to .bak.
  assert.equal(fs.existsSync(`${delivery.reportDeliveriesFile()}.bak`), false)
  const defaultAnother = await core.handleReport(ctx, { message: 'Another default report.' }, reportExec('call-default-second'), { reportNotification: false })
  assert.equal(defaultAnother.deliveryMethod, 'prompt')
  assert.equal(calls.prompts.length, 2)
  assert.ok(fs.existsSync(`${delivery.reportDeliveriesFile()}.bak`), 'second ledger write should rotate a backup')
  assert.equal(delivery.loadReportDeliveries().length, 2)
  assert.equal(inbox.loadInbox().reports.length, 2)
})

await check('purge removes only the missing roster entry and writes a restorable independent backup', async () => {
  const before = seedState()
  const beforeFiles = backupFiles()
  const beforeNative = nativeSessions.length
  const result = await tool('supervisor_purge_missing_session').execute({ session: GHOST_ID }, supervisorExec)
  assert.equal(result.ok, true)
  assert.equal(result.status, 'approved_and_executed')
  assert.equal(result.results.length, 1)
  const item = result.results[0]
  assert.equal(item.action, 'purge_missing_session')
  assert.equal(item.ok, true)
  assert.equal(item.metadataOnly, true)
  assert.equal(calls.asks.length, 1)
  assert.equal(calls.asks[0].questions[0].header, '主管请确认')
  assert.match(calls.asks[0].questions[0].question, /主管名册/)
  assert.match(calls.asks[0].questions[0].question, /不会删除 DSH 真实会话、日志、消息或用户数据/)
  assert.deepEqual(calls.asks[0].questions[0].options.map(option => option.label), ['确认执行', '退回修改'])
  assert.equal(calls.archives.length, 0)
  const after = store.loadState()
  assert.equal(after.sessions[GHOST_ID], undefined)
  assert.deepEqual(after.sessions[ALIVE_ID], before.sessions[ALIVE_ID])
  assert.deepEqual(after.sessions[REPORT_WORKER_ID], before.sessions[REPORT_WORKER_ID])
  assert.deepEqual(after.notes, before.notes)
  assert.equal(nativeSessions.length, beforeNative)
  const newFiles = backupFiles().filter(name => !beforeFiles.includes(name))
  assert.equal(newFiles.length, 1)
  const backupPath = path.join(store.stateDir(), newFiles[0])
  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'))
  assert.ok(backup.sessions[GHOST_ID])
  assert.deepEqual(backup.notes, before.notes)
  assert.equal(item.backupFile, newFiles[0])
  const rendered = core.renderSingleAct(result)
  assert.match(rendered, /Removed missing-session roster metadata/)
  assert.match(rendered, /No DSH session, log, message or user data was deleted/)
  assert.ok(cjkFree(rendered, ['主管']))
  store.saveState(backup)
  assert.ok(store.loadState().sessions[GHOST_ID], 'backup should restore the roster metadata')
})

await check('purge rejects confirm:false and sends no side effects', async () => {
  const before = seedState()
  const beforeFiles = backupFiles()
  const beforeJson = JSON.stringify(store.loadState())
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: GHOST_ID, confirm: false }, supervisorExec),
    /requires the confirmation card \(do not pass confirm:false\)/,
  )
  assert.equal(calls.asks.length, 0)
  assert.equal(JSON.stringify(store.loadState()), beforeJson)
  assert.deepEqual(backupFiles(), beforeFiles)
  assert.deepEqual(store.loadState().sessions[GHOST_ID], before.sessions[GHOST_ID])
})

await check('purge rejects live, archived, non-roster, supervisor and unknown-list targets', async () => {
  seedState()
  let beforeFiles = backupFiles()
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: ALIVE_ID }, supervisorExec),
    /still exists in the live DSH session list/,
  )
  assert.equal(calls.asks.length, 0)
  ctx.workspaceRegistry.archivedSessionIds = [GHOST_ID]
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: GHOST_ID }, supervisorExec),
    /is archived in DSH \(not missing\)/,
  )
  ctx.workspaceRegistry.archivedSessionIds = []
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: 'not-in-roster' }, supervisorExec),
    /no managed session found/,
  )
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: SUPERVISOR_ID }, supervisorExec),
    /cannot target the supervisor itself/,
  )
  behavior.listError = true
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: GHOST_ID }, supervisorExec),
    /cannot read the live DSH session list/,
  )
  assert.equal(calls.asks.length, 0)
  assert.deepEqual(backupFiles(), beforeFiles)
  assert.ok(store.loadState().sessions[GHOST_ID])
})

await check('purge rechecks under the state lock and refuses when the session reappears after confirmation', async () => {
  seedState()
  const beforeFiles = backupFiles()
  behavior.onAsk = async () => {
    nativeSessions = [...nativeSessions, { sessionId: GHOST_ID, title: 'Ghost Worker', running: false, blank: false }]
  }
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: GHOST_ID }, supervisorExec),
    /still exists in the live DSH session list/,
  )
  assert.equal(calls.asks.length, 1)
  assert.deepEqual(backupFiles(), beforeFiles)
  assert.ok(store.loadState().sessions[GHOST_ID])
  assert.equal(JSON.stringify(store.loadState()).includes('Keep the history link'), true)
})

await check('purge rejects when a different session holds the live roster entry shape (not missing)', async () => {
  seedState()
  ctx.workspaceRegistry.archivedSessionIds = []
  nativeSessions = [...nativeSessions, { sessionId: GHOST_ID, title: 'Ghost Worker', running: true, blank: false }]
  await assert.rejects(
    () => tool('supervisor_purge_missing_session').execute({ session: GHOST_ID }, supervisorExec),
    /still exists in the live DSH session list/,
  )
  assert.equal(calls.asks.length, 0)
  assert.ok(store.loadState().sessions[GHOST_ID])
})

await check('tool surfaces are English; confirmation cards remain Chinese; canonical enums and aliases stay compatible', async () => {
  toolNames = tools.map(item => item.name)
  assert.equal(toolNames.length, 17)
  assert.equal(toolNames.includes('supervisor_purge_missing_session'), true)
  assert.equal(toolNames.includes('supervisor_act'), false)
  assert.equal(toolset.NATIVE_ALLOW_NAMES.includes('supervisor_purge_missing_session'), true)
  assert.match(fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'), /supervisor_purge_missing_session/)
  for (const item of tools) {
    assert.ok(cjkFree(item.description), `${item.name} description has Chinese`)
    for (const description of collectDescriptions(item.parameters)) {
      assert.ok(cjkFree(description), `${item.name} parameter description has Chinese: ${description}`)
    }
  }
  for (const spec of splitTools.SPLIT_ACTION_TOOL_SPECS) {
    const guide = actionGuide.ACTION_GUIDES[spec.action]
    assert.ok(cjkFree(guide.example, ['实现']), `${spec.action} example has Chinese other than canonical enum values`)
    const guidance = actionGuide.splitActionValidationGuidance(spec.action, {})
    assert.ok(cjkFree(guidance, ['实现']), `${spec.action} validation guidance has Chinese other than canonical enum values`)
  }
  const note = await import('../lib/note-schema.js')
  assert.equal(note.parseNoteKind('偏好', 'test'), 'preference')
  assert.equal(note.parseNoteScope('工作区', 'test'), 'workspace')
  assert.equal(note.parseNoteStatus('已归档', 'test'), 'archived')
  assert.equal(actionGuide.ACTION_GUIDES.purge_missing_session.allowed.includes('session'), true)
  assert.equal(splitTools.splitToolSpec('purge_missing_session').schema.required.includes('session'), true)
  assert.equal(actionGuide.ACTION_GUIDES.purge_missing_session !== undefined, true)

  seedState()
  const before = stateJson()
  let error
  try {
    await tool('supervisor_send_message').execute({ session: ALIVE_ID }, supervisorExec)
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.match(error.message, /^supervisor_send_message field\/structure error: message must not be empty/)
  assert.ok(cjkFree(error.message), 'field error receipt has Chinese')
  assert.match(error.message, /Fix the fields and retry this call; do not retry unchanged\./)
  assert.equal(stateJson(), before)
  assert.equal(calls.asks.length, 0)

  const workspaceResult = await tool('supervisor_create_workspace').execute({ name: 'Release 071 Workspace', confirm: false }, supervisorExec)
  assert.ok(cjkFree(core.renderSingleAct(workspaceResult)), 'success receipt has Chinese')
})

await check('model-side policies, personas, reminders and report wrappers are English; UI card labels stay Chinese', async () => {
  for (const [label, text] of [
    ['split policy', policy.SUPERVISOR_SPLIT_POLICY],
    ['legacy policy', policy.SUPERVISOR_LEGACY_POLICY],
    ['proactive reminder', proactive.proactiveReminderText(2)],
  ]) {
    assert.ok(cjkFree(text), `${label} has Chinese`)
  }
  for (const label of ['split', 'legacy']) {
    const text = label === 'split' ? policy.SUPERVISOR_SPLIT_POLICY : policy.SUPERVISOR_LEGACY_POLICY
    assert.match(text, /Reply in the user's language\. Use Simplified Chinese/)
    assert.match(text, /\[Session report\] \(automatically forwarded from a worker session\)/)
    assert.match(text, /\[Permission approval request\]/)
    assert.match(text, /\[Automated reminder: supervisor memory check\]/)
  }
  assert.match(policy.SUPERVISOR_SPLIT_POLICY, /14 supervisor_<action> write tools/)
  assert.match(policy.SUPERVISOR_SPLIT_POLICY, /purge_missing_session/)
  assert.match(policy.SUPERVISOR_SPLIT_POLICY, /no batch entry and no cross-call transaction/i)
  assert.equal(policy.SUPERVISOR_LEGACY_POLICY.includes('purge_missing_session'), false)
  assert.match(policy.SUPERVISOR_LEGACY_POLICY, /25 actions/)
  assert.equal(policy.SUPERVISOR_SPLIT_POLICY.includes('【会话回报】'), false)

  for (const item of personaDefaults.BUILTIN_PRESETS) {
    assert.ok(cjkFree(item.text), `${item.id} persona text has Chinese`)
    assert.match(item.text, /user's language/i)
    assert.match(item.text, /Simplified Chinese/i)
  }
  const composed = persona.composePersonaPrompt({
    preset: 'steady',
    verbosity: 'concise',
    emoji: 'off',
    customInstructions: 'Be direct.',
  })
  assert.ok(cjkFree(composed), 'composed persona wrapper has Chinese')
  assert.match(composed, /Verbosity:/)
  assert.match(composed, /Emoji use:/)
  assert.match(composed, /Advanced expression preferences/)

  const approvalSource = fs.readFileSync(new URL('../lib/approval.js', import.meta.url), 'utf8')
  assert.match(approvalSource, /\[Permission approval request\]/)
  assert.doesNotMatch(approvalSource, /【权限审批请求】/)
  const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(indexSource, /Report a concise result, blocker, or question to the supervisor/)
  assert.ok(cjkFree(indexSource.match(/const reportTool = \{[\s\S]*?description: '([^']+)'/)?.[1] ?? ''))
})

console.log(`\n${passed}/${passed + failures.length} report-and-purge checks passed`)
try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
if (failures.length) {
  for (const failure of failures) console.error(failure.error)
  process.exit(1)
}

function stateJson() {
  return JSON.stringify(store.loadState())
}
