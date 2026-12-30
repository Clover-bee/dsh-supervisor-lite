// Per-task preset/model/permission overrides and the read-only approval gate.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'session-overrides-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const approval = await import('../lib/approval.js')
const splitTools = await import('../lib/split-tools.js')
const actionGuide = await import('../lib/action-guide.js')
const sessionOverrides = await import('../lib/session-overrides.js')

const ALLOWED_PRESETS = ['ptc', 'standard', 'minimal']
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

const SUPERVISOR_ID = 'session-supervisor-settings'
const WORKER_ID = 'session-worker-settings'
const WORKER_TITLE = '任务级设置测试会话'
const GLOBAL_DEFAULT = { provider: 'p2', model: 'm9', reasoningEffort: 'high' }
const GOOD_MODEL = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }
const GOOD_TAG = { primary: '实现', topics: ['任务级设置'], purpose: '验证任务级预设、模型、权限与只读审批门禁。' }
const log = { info() {}, warn() {} }
let callSeq = 0
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function execFor(label = 'call') {
  return {
    agent: { id: SUPERVISOR_ID },
    signal: new AbortController().signal,
    callId: `settings-${label}-${++callSeq}`,
  }
}

function baseState(workerOverrides = {}, options = {}) {
  const worker = {
    sessionId: WORKER_ID,
    title: WORKER_TITLE,
    workspaceId: 'ws-worker',
    workspaceTitle: 'Worker Workspace',
    workspacePath: path.join(workspaceRoot, 'Worker Workspace'),
    kind: 'worker',
    supervisorId: SUPERVISOR_ID,
    tag: GOOD_TAG,
    permissionRequested: 'workspace-write',
    permissionApplied: 'workspace-write',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
    ...workerOverrides,
  }
  const sessions = options.omitWorker ? {} : { [WORKER_ID]: worker }
  if (options.extraWorker) sessions[options.extraWorker.sessionId] = options.extraWorker
  return {
    ...store.defaultState(),
    workspaceRoot,
    workerPreset: 'standard',
    workerPermission: 'inherit',
    workerAutoReview: false,
    models: {},
    supervisor: {
      sessionId: SUPERVISOR_ID,
      workspaceId: 'ws-supervisor',
      workspacePath: path.join(workspaceRoot, '主管'),
      title: '主管',
      createdAt: 1,
    },
    sessions,
  }
}

function makeHarness(options = {}) {
  const behavior = {
    presets: [
      { id: 'standard', name: 'Standard' },
      { id: 'ptc', name: 'PTC' },
      { id: 'minimal', name: 'Minimal' },
      { id: 'chat', name: 'Chat' },
      { id: 'cordis', name: 'Cordis' },
      { id: 'supervisor', name: 'Supervisor' },
    ],
    resolvePresetErrorFor: null,
    resolveAgentErrorFor: null,
    createPresetOverride: null,
    modelSelectThrows: false,
    modelSelectNoop: false,
    modelCurrentOverride: null,
    resolveCallConfigError: false,
    catalogFailures: [],
    permissionCatalogMissing: [],
    permissionCatalogThrows: false,
    permissionSetThrows: false,
    permissionSetNoop: false,
    permissionCurrentOverride: null,
    archiveFail: false,
    archiveNoConfirm: false,
    promptError: false,
    ...(options.behavior ?? {}),
  }
  const calls = {
    events: [],
    created: [],
    renamed: [],
    prompts: [],
    asks: [],
    archived: [],
    permissions: [],
    models: [],
    modelCurrentCalls: [],
    resolveAgents: [],
    resolveCallConfigs: [],
    catalogs: 0,
    selectedModels: [],
    onEvents: [],
  }
  const workspaces = [
    { id: 'ws-supervisor', title: '主管', path: path.join(workspaceRoot, '主管'), defaultEnvironmentId: 'env-supervisor', sessionIds: [SUPERVISOR_ID] },
    { id: 'ws-worker', title: 'Worker Workspace', path: path.join(workspaceRoot, 'Worker Workspace'), defaultEnvironmentId: 'env-worker', sessionIds: options.omitWorker ? [] : [WORKER_ID] },
  ]
  const sessions = new Map()
  sessions.set(SUPERVISOR_ID, { sessionId: SUPERVISOR_ID, id: SUPERVISOR_ID, title: '主管', running: false, updatedAt: 1, cwd: workspaces[0].path })
  if (!options.omitWorker) sessions.set(WORKER_ID, { sessionId: WORKER_ID, id: WORKER_ID, title: WORKER_TITLE, running: false, updatedAt: 1, cwd: workspaces[1].path })
  if (options.extraWorker) {
    const extra = options.extraWorker
    const ws = workspaces.find(item => item.id === extra.workspaceId) ?? workspaces[1]
    ws.sessionIds.push(extra.sessionId)
    sessions.set(extra.sessionId, { sessionId: extra.sessionId, id: extra.sessionId, title: extra.title, running: extra.running === true, updatedAt: 1, cwd: ws.path })
  }
  const presetBySession = new Map([
    [SUPERVISOR_ID, 'supervisor'],
    ...(options.omitWorker ? [] : [[WORKER_ID, options.workerPreset ?? 'standard']]),
  ])
  if (options.extraWorker) presetBySession.set(options.extraWorker.sessionId, options.extraWorker.agentPreset ?? 'standard')
  const modelBySession = new Map([
    [SUPERVISOR_ID, { ...GLOBAL_DEFAULT }],
    ...(options.omitWorker ? [] : [[WORKER_ID, { ...GLOBAL_DEFAULT }]]),
  ])
  if (options.extraWorker) modelBySession.set(options.extraWorker.sessionId, { ...GLOBAL_DEFAULT })
  const permissionBySession = new Map([
    [SUPERVISOR_ID, 'workspace-write'],
    ...(options.omitWorker ? [] : [[WORKER_ID, options.workerLivePermission ?? 'workspace-write']]),
  ])
  if (options.extraWorker) permissionBySession.set(options.extraWorker.sessionId, options.extraWorker.livePermission ?? 'workspace-write')
  const agents = new Map()
  const statusBySession = new Map([[SUPERVISOR_ID, 'idle'], ...(options.omitWorker ? [] : [[WORKER_ID, options.workerStatus ?? 'idle']])])
  if (options.extraWorker) statusBySession.set(options.extraWorker.sessionId, options.extraWorker.status ?? 'idle')
  for (const id of statusBySession.keys()) {
    const agent = {
      id,
      session: sessions.get(id),
      get status() { return statusBySession.get(id) },
      model: {
        select(selection) {
          calls.events.push(`model:select:${id}`)
          calls.models.push({ sessionId: id, selection: { ...selection } })
          if (behavior.modelSelectThrows) throw new Error('simulated model.select failure')
          if (!behavior.modelSelectNoop) modelBySession.set(id, { ...selection })
        },
        current() {
          calls.modelCurrentCalls.push(id)
          if (typeof behavior.modelCurrentOverride === 'function') return behavior.modelCurrentOverride(id, modelBySession.get(id))
          if (behavior.modelCurrentOverride) return { ...behavior.modelCurrentOverride }
          const current = modelBySession.get(id)
          return current ? { ...current } : undefined
        },
      },
    }
    agents.set(id, agent)
  }
  const workspaceRegistry = {
    archivedSessionIds: [],
    list() {
      return workspaces.map(ws => ({
        id: ws.id,
        title: ws.title,
        defaultEnvironmentId: ws.defaultEnvironmentId,
        sessionIds: [...ws.sessionIds],
      }))
    },
    environments: {
      mainDirectory(envId) {
        const ws = workspaces.find(item => item.defaultEnvironmentId === envId)
        if (!ws) throw new Error(`unknown env ${envId}`)
        return ws.path
      },
    },
    async create(dir, title) {
      const existing = workspaces.find(item => item.path.toLowerCase() === dir.toLowerCase())
      if (existing) return { id: existing.id, title: existing.title, defaultEnvironmentId: existing.defaultEnvironmentId }
      const sequence = workspaces.length + 1
      const ws = { id: `ws-new-${sequence}`, title: title ?? path.basename(dir), path: dir, defaultEnvironmentId: `env-new-${sequence}`, sessionIds: [] }
      workspaces.push(ws)
      return { id: ws.id, title: ws.title, defaultEnvironmentId: ws.defaultEnvironmentId }
    },
    async archiveSession(sessionId, archiveOptions = {}) {
      calls.archived.push({ sessionId, options: archiveOptions })
      if (behavior.archiveFail) throw new Error('simulated archive failure')
      if (!sessions.has(sessionId)) throw new Error(`unknown session ${sessionId}`)
      if (!behavior.archiveNoConfirm && !this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId)
      return { archivedSessionIds: [...this.archivedSessionIds] }
    },
  }
  const permissionPresets = {
    async catalog() {
      calls.catalogs += 1
      if (behavior.permissionCatalogThrows) throw new Error('simulated permission catalog failure')
      return {
        options: [
          { value: 'read-only', name: 'read-only' },
          { value: 'workspace-write', name: 'workspace-write' },
          { value: 'auto', name: 'auto' },
          { value: 'danger-full-access', name: 'danger-full-access' },
        ].filter(option => !behavior.permissionCatalogMissing.includes(option.value)),
        defaultPreset: 'workspace-write',
      }
    },
    async setPreset(request) {
      calls.permissions.push({ ...request })
      calls.events.push(`permission:set:${request.preset}`)
      if (behavior.permissionSetThrows) throw new Error('simulated permission set failure')
      if (!behavior.permissionSetNoop) permissionBySession.set(request.sessionId, request.preset)
      return { currentValue: permissionBySession.get(request.sessionId) ?? 'workspace-write' }
    },
    current(session) {
      const id = typeof session === 'string' ? session : (session?.sessionId || session?.id)
      if (typeof behavior.permissionCurrentOverride === 'function') {
        const override = behavior.permissionCurrentOverride(id)
        if (override !== undefined) return override
      }
      return permissionBySession.get(id) ?? 'workspace-write'
    },
  }
  const agentPresets = {
    async list() { return behavior.presets.map(row => ({ ...row })) },
    async resolve(id) {
      if (behavior.resolvePresetErrorFor === id) throw new Error('simulated preset resolve failure')
      const row = behavior.presets.find(item => item.id === id)
      if (!row) throw new Error(`Unknown agent preset: ${id}`)
      return { ...row }
    },
    presetForSession(session) {
      const id = typeof session === 'string' ? session : (session?.sessionId || session?.id)
      return presetBySession.get(id)
    },
  }
  const modelController = {
    async catalog() {
      calls.catalogs += 1
      return {
        default: { ...GLOBAL_DEFAULT },
        routableProviders: ['p1', 'p2'],
        groups: [
          {
            id: 'p1',
            name: 'Provider 1',
            models: [
              { id: 'm1', name: 'Model 1', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } },
              { id: 'm2', name: 'Model 2' },
            ],
          },
          {
            id: 'p2',
            name: 'Provider 2',
            models: [{ id: 'm9', name: 'Model 9', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }],
          },
        ],
        failures: behavior.catalogFailures.map(item => ({ ...item })),
      }
    },
  }
  const llm = {
    async resolveCallConfig(selection) {
      calls.resolveCallConfigs.push({ ...selection })
      if (behavior.resolveCallConfigError) throw new Error('simulated resolveCallConfig failure')
      return { model: selection }
    },
  }
  const sessionController = {
    async list() {
      return {
        items: [...sessions.values()].map(item => ({
          ...item,
          running: agents.get(item.sessionId)?.status === 'running',
        })),
      }
    },
    async create(request) {
      if (request.agentPreset === undefined) throw new Error('agentPreset must be explicit')
      const ws = workspaces.find(item => item.id === request.workspaceId)
      if (!ws) throw new Error(`workspace missing ${request.workspaceId}`)
      const id = `session-created-${calls.created.length + 1}`
      ws.sessionIds.push(id)
      const session = { sessionId: id, id, title: '', running: false, updatedAt: Date.now(), cwd: ws.path }
      sessions.set(id, session)
      const actualPreset = behavior.createPresetOverride ?? request.agentPreset
      presetBySession.set(id, actualPreset)
      modelBySession.set(id, { ...GLOBAL_DEFAULT })
      permissionBySession.set(id, 'workspace-write')
      statusBySession.set(id, 'idle')
      const agent = {
        id,
        session,
        get status() { return statusBySession.get(id) },
        model: {
          select(selection) {
            calls.events.push(`model:select:${id}`)
            calls.models.push({ sessionId: id, selection: { ...selection } })
            if (behavior.modelSelectThrows) throw new Error('simulated model.select failure')
            if (!behavior.modelSelectNoop) modelBySession.set(id, { ...selection })
          },
          current() {
            calls.modelCurrentCalls.push(id)
            if (typeof behavior.modelCurrentOverride === 'function') return behavior.modelCurrentOverride(id, modelBySession.get(id))
            if (behavior.modelCurrentOverride) return { ...behavior.modelCurrentOverride }
            const current = modelBySession.get(id)
            return current ? { ...current } : undefined
          },
        },
      }
      agents.set(id, agent)
      calls.created.push({ ...request, sessionId: id, actualPreset })
      calls.events.push('create')
      return { sessionId: id, agentPreset: actualPreset }
    },
    async rename(request) {
      calls.renamed.push({ ...request })
      calls.events.push('rename')
      const session = sessions.get(request.sessionId)
      if (session) session.title = request.title
      return { title: request.title, seq: 1 }
    },
    async prompt(request, signal) {
      calls.prompts.push({ ...request })
      calls.events.push('prompt')
      if (signal?.throwIfAborted) signal.throwIfAborted()
      if (behavior.promptError) throw new Error('simulated prompt failure')
      return { accepted: true }
    },
    async cancel(request, signal) {
      if (signal?.throwIfAborted) signal.throwIfAborted()
      return { accepted: true }
    },
    async selectModel(request) {
      calls.selectedModels.push({ ...request })
      const agent = agents.get(request.sessionId)
      if (agent) agent.model.select(request)
      return { selected: { ...request } }
    },
    async resolveAgent(sessionId) {
      calls.resolveAgents.push(sessionId)
      calls.events.push(`resolve:${sessionId}`)
      if (behavior.resolveAgentErrorFor === sessionId || behavior.resolveAgentErrorFor === '*') {
        return { error: new Error(`simulated resolveAgent failure for ${sessionId}`) }
      }
      const agent = agents.get(sessionId)
      if (!agent) return { error: new Error(`missing live agent ${sessionId}`) }
      return { agent }
    },
  }
  const userQuestions = {
    async ask(request) {
      calls.asks.push(request)
      return { answers: [{ id: 'supervisor-confirm', selected: ['确认执行'] }] }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    permissionPresets,
    agentPresets,
    modelController,
    llm,
    sessions: {
      get(id) { return sessions.get(id) },
    },
    sessionController,
    workspaceRegistry,
    userQuestions,
    on(event, handler) {
      calls.onEvents.push(event)
      this._approvalHandler = handler
      return () => {}
    },
    get(name) { return ctx[name] },
  }
  fs.rmSync(store.stateDir(), { recursive: true, force: true })
  fs.mkdirSync(store.stateDir(), { recursive: true })
  const initialState = baseState(options.workerRecord ?? {}, options)
  store.saveState(initialState)
  return {
    ctx,
    calls,
    behavior,
    agents,
    sessions,
    modelBySession,
    permissionBySession,
    presetBySession,
    statusBySession,
    workspaces,
    workspaceRegistry,
    agentPresets,
    permissionPresets,
    initialState,
  }
}

const config = {
  workerPreset: 'standard',
  workerPermission: 'inherit',
  workerModel: null,
  messageNotification: false,
  reportNotification: false,
  approvalNotification: false,
}

async function act(harness, action, options = {}) {
  const confirm = options.confirm === true
  const persistState = options.persistState ?? (state => {
    harness.calls.events.push('saveState')
    store.saveState(state)
  })
  const { confirm: _confirm, ...handleOptions } = options
  return await core.handleAct(
    harness.ctx,
    { confirm, actions: [action] },
    execFor(options.label ?? action.type),
    { ...config, ...(options.config ?? {}) },
    { ...handleOptions, persistState },
  )
}

function diagnostics(harness) {
  const file = path.join(store.stateDir(), 'diagnostics.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

function approvalRequest(agent, overrides = {}) {
  return {
    agent: { id: agent.id, session: agent.session },
    toolName: 'fs_write',
    callId: 'call-readonly-settings',
    reason: 'SECRET-REASON-TEXT-MUST-NOT-LEAK',
    displayReason: { zh: 'SECRET-ZH-TEXT-MUST-NOT-LEAK' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function captureApprovalHandler(harness, isEnabled) {
  let handler = null
  harness.ctx.on = (event, fn) => {
    harness.calls.onEvents.push(event)
    if (event === 'approval/request') handler = fn
    return () => {}
  }
  approval.registerApprovalRouting(harness.ctx, log, isEnabled)
  return handler
}

async function createAction(harness, extra = {}, options = {}) {
  return await act(harness, {
    type: 'create_session',
    title: options.title ?? '新建任务级设置会话',
    workspace: '主管',
    message: options.message ?? '请执行任务级设置验证。',
    tag: GOOD_TAG,
    ...extra,
  }, { label: 'create', ...options })
}

async function sendAction(harness, extra = {}, options = {}) {
  return await act(harness, {
    type: 'send_message',
    session: WORKER_ID,
    message: '继续执行任务级设置验证。',
    ...extra,
  }, { label: 'send', ...options })
}

await check('preset allowlist accepts only ptc/standard/minimal and rejects cordis/chat/supervisor/custom/malformed values before any card or side effect', async () => {
  assert.deepEqual([...sessionOverrides.PRESET_ALLOWLIST], ALLOWED_PRESETS)
  for (const preset of ['cordis', 'chat', 'supervisor', 'unknown', 'custom']) {
    const harness = makeHarness()
    await assert.rejects(
      () => createAction(harness, { preset }, { confirm: true }),
      /preset.*not allowed|not allowed.*preset/i,
    )
    assert.equal(harness.calls.created.length, 0)
    assert.equal(harness.calls.asks.length, 0)
    assert.equal(harness.calls.prompts.length, 0)
  }
  for (const preset of ['', '   ', 'x'.repeat(49), 7, null]) {
    const harness = makeHarness()
    await assert.rejects(
      () => createAction(harness, { preset }, { confirm: false }),
      /preset/i,
    )
    assert.equal(harness.calls.created.length, 0)
  }
})

await check('explicit ptc/standard/minimal are passed to create, read back, reported, and persisted with requested/applied fields', async () => {
  for (const preset of ALLOWED_PRESETS) {
    const harness = makeHarness()
    const result = await createAction(harness, { preset })
    assert.equal(result.ok, true)
    assert.equal(harness.calls.created.length, 1)
    assert.equal(harness.calls.created[0].agentPreset, preset)
    const created = result.results[0]
    assert.equal(created.presetRequested, preset)
    assert.equal(created.presetApplied, preset)
    assert.equal(created.agentPreset, preset)
    assert.equal(created.preset, preset)
    const record = store.loadState().sessions[created.sessionId]
    assert.equal(record.presetRequested, preset)
    assert.equal(record.presetApplied, preset)
    assert.equal(record.agentPreset, undefined)
    assert.equal(harness.calls.prompts.length, 1)
  }
})

await check('broken, missing, or unresolvable live presets fail closed for every allowed preset before create', async () => {
  for (const preset of ALLOWED_PRESETS) {
    const missing = ALLOWED_PRESETS.filter(id => id !== preset).map(id => ({ id }))
    const cases = [
      { behavior: { presets: [{ id: preset, broken: 'simulated broken preset' }] }, pattern: /broken/i },
      { behavior: { presets: missing }, pattern: /not registered/i },
      { behavior: { resolvePresetErrorFor: preset }, pattern: /could not be resolved/i },
    ]
    for (const item of cases) {
      const harness = makeHarness(item)
      const result = await createAction(harness, { preset }, { confirm: true })
      assert.equal(result.ok, false)
      assert.match(result.results[0].error, item.pattern)
      assert.equal(harness.calls.created.length, 0)
      assert.equal(harness.calls.asks.length, 0, 'no confirmation card before live preflight fails')
      assert.equal(harness.calls.prompts.length, 0)
    }
  }
})

await check('model shape and catalog/effort/resolveCallConfig validation fail before create or send side effects', async () => {
  const invalidModels = [
    { provider: 'p1', model: 'm1', extra: true },
    { provider: '', model: 'm1' },
    { provider: 'p1', model: '' },
    { provider: 'p1', model: 'm1', reasoningEffort: '' },
    { provider: 'p1', model: 'm1', reasoningEffort: null },
    { provider: 'p1' },
    null,
    'p1/m1',
  ]
  for (const model of invalidModels) {
    const harness = makeHarness()
    await assert.rejects(
      () => createAction(harness, { model }, { confirm: true }),
      /model/i,
    )
    assert.equal(harness.calls.created.length, 0)
    assert.equal(harness.calls.asks.length, 0)
  }
  const catalogCases = [
    { model: { provider: 'nope', model: 'm1' }, pattern: /not routable/i, behavior: {} },
    { model: { provider: 'p1', model: 'nope' }, pattern: /not available/i, behavior: {} },
    { model: { provider: 'p1', model: 'm1', reasoningEffort: 'ultra' }, pattern: /not supported/i, behavior: {} },
    { model: { provider: 'p1', model: 'm2', reasoningEffort: 'high' }, pattern: /not supported/i, behavior: {} },
    { model: { provider: 'p1', model: 'm1' }, pattern: /unavailable/i, behavior: { catalogFailures: [{ id: 'p1', message: 'provider down' }] } },
    { model: { provider: 'p1', model: 'm1' }, pattern: /could not be resolved/i, behavior: { resolveCallConfigError: true } },
  ]
  for (const item of catalogCases) {
    const harness = makeHarness({ behavior: item.behavior })
    const result = await createAction(harness, { model: item.model }, { confirm: true })
    assert.equal(result.ok, false)
    assert.match(result.results[0].error, item.pattern)
    assert.equal(harness.calls.created.length, 0)
    assert.equal(harness.calls.asks.length, 0)
    assert.equal(harness.calls.prompts.length, 0)
  }
  const harness = makeHarness()
  const result = await sendAction(harness, { model: { provider: 'p1', model: 'm2', reasoningEffort: 'high' } }, { confirm: true })
  assert.equal(result.ok, false)
  assert.match(result.results[0].error, /not supported/i)
  assert.equal(harness.calls.asks.length, 0)
  assert.equal(harness.calls.permissions.length, 0)
  assert.equal(harness.calls.models.length, 0)
  assert.equal(harness.calls.prompts.length, 0)
})

await check('explicit model and read-only permission apply to one idle worker before title/roster/first message, with read-back and no selectModel/global-default change', async () => {
  const harness = makeHarness()
  const result = await createAction(harness, { model: GOOD_MODEL, permission: 'read-only' })
  assert.equal(result.ok, true)
  const created = result.results[0]
  assert.equal(created.modelRequested.provider, 'p1')
  assert.equal(created.model.provider, 'p1')
  assert.equal(created.model.model, 'm1')
  assert.equal(created.model.reasoningEffort, 'high')
  assert.equal(created.permissionRequested, 'read-only')
  assert.equal(created.permissionApplied, 'read-only')
  assert.equal(created.permissionActual, 'read-only')
  assert.equal(created.pinnedReadOnly, true)
  assert.deepEqual(harness.calls.resolveCallConfigs.at(-1), GOOD_MODEL)
  assert.equal(harness.calls.selectedModels.length, 0, 'per-task model must not call sessionController.selectModel')
  assert.deepEqual(GLOBAL_DEFAULT, { provider: 'p2', model: 'm9', reasoningEffort: 'high' }, 'global default must not be mutated')
  const record = store.loadState().sessions[created.sessionId]
  assert.equal(record.presetRequested, 'standard')
  assert.equal(record.presetApplied, 'standard')
  assert.deepEqual(record.modelRequested, GOOD_MODEL)
  assert.deepEqual(record.modelApplied, GOOD_MODEL)
  assert.deepEqual(record.model, GOOD_MODEL)
  assert.equal(record.modelKey, store.modelKey(GOOD_MODEL))
  assert.equal(record.permissionRequested, 'read-only')
  assert.equal(record.permissionApplied, 'read-only')
  assert.equal(record.permissionActual, 'read-only')
  assert.equal(record.pinnedReadOnly, true)
  const events = harness.calls.events
  const idx = name => events.findIndex(event => event === name || event.startsWith(name))
  assert.ok(idx('create') < idx('resolve:session-created-1'))
  assert.ok(idx('resolve:session-created-1') < idx('permission:set:read-only'))
  assert.ok(idx('permission:set:read-only') < idx('model:select:session-created-1'))
  assert.ok(idx('model:select:session-created-1') < idx('rename'))
  assert.ok(idx('rename') < idx('saveState'))
  assert.ok(idx('saveState') < idx('prompt'))
  assert.equal(harness.calls.prompts.length, 1)
})

await check('explicit permission catalog/value validation is strict (no auto/danger/inherit and missing live option fails)', async () => {
  for (const permission of ['auto', 'danger-full-access', 'inherit', 'other', '', 1, null]) {
    const harness = makeHarness()
    await assert.rejects(() => createAction(harness, { permission }, { confirm: false }), /permission/i)
    assert.equal(harness.calls.created.length, 0)
  }
  for (const permission of ['read-only', 'workspace-write']) {
    const harness = makeHarness({ behavior: { permissionCatalogMissing: [permission] } })
    const result = await createAction(harness, { permission }, { confirm: true })
    assert.equal(result.ok, false)
    assert.match(result.results[0].error, /not present in the live DSH permission catalog/i)
    assert.equal(harness.calls.created.length, 0)
    assert.equal(harness.calls.asks.length, 0)
  }
  const harness = makeHarness()
  await assert.rejects(() => sendAction(harness, { permission: 'auto' }), /permission must be one of/i)
  assert.equal(harness.calls.prompts.length, 0)
})

await check('new-session setting failure archives the empty session, never writes roster or message, and reports whether archive was confirmed', async () => {
  const mismatchedCurrent = (id, current) => current?.model === 'm1' ? { provider: 'p1', model: 'm2' } : current
  const mismatch = makeHarness({ behavior: { modelCurrentOverride: mismatchedCurrent } })
  const failed = await createAction(mismatch, { model: GOOD_MODEL, permission: 'read-only' })
  assert.equal(failed.ok, false)
  const item = failed.results[0]
  assert.equal(item.created, true)
  assert.equal(item.sessionId, 'session-created-1')
  assert.equal(item.rosterRecorded, false)
  assert.equal(item.messageSent, false)
  assert.equal(item.archived, true)
  assert.equal(item.archivedConfirmed, true)
  assert.match(item.error, /Model did not read back as requested/i)
  assert.equal(mismatch.calls.created.length, 1)
  assert.equal(mismatch.calls.archived.length, 1)
  assert.equal(mismatch.calls.archived[0].options.stopActivity, undefined)
  assert.equal(mismatch.calls.prompts.length, 0)
  assert.equal(store.loadState().sessions['session-created-1'], undefined)
  assert.equal(mismatch.permissionBySession.get('session-created-1'), 'workspace-write', 'permission rolled back before archive')
  assert.equal(mismatch.modelBySession.get('session-created-1').model, 'm9', 'model rolled back after readback mismatch')
  const diag = diagnostics(mismatch).find(entry => entry.event === 'create_session.setup_failed')
  assert.ok(diag)
  assert.equal(diag.archived, true)
  assert.equal(diag.workerId, 'session-created-1')
  const rendered = core.renderSingleAct(failed)
  assert.match(rendered, /was archived and no message was sent/)
  assert.doesNotMatch(rendered, /retry with supervisor_send_message/)

  const noConfirm = makeHarness({ behavior: { archiveNoConfirm: true, modelCurrentOverride: mismatchedCurrent } })
  const unconfirmed = await createAction(noConfirm, { model: GOOD_MODEL })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.results[0].archived, false)
  assert.match(unconfirmed.results[0].error, /Archiving the empty session failed.*did not confirm/i)

  const archiveFail = makeHarness({ behavior: { archiveFail: true, resolveAgentErrorFor: 'session-created-1' } })
  const archiveFailed = await createAction(archiveFail, { permission: 'read-only' })
  assert.equal(archiveFailed.ok, false)
  assert.equal(archiveFailed.results[0].created, true)
  assert.equal(archiveFailed.results[0].archived, false)
  assert.equal(archiveFailed.results[0].messageSent, false)
  assert.match(archiveFailed.results[0].error, /Archiving the empty session failed \(simulated archive failure\)/)
  assert.match(archiveFailed.results[0].error, /session-created-1/)
  assert.equal(archiveFail.calls.prompts.length, 0)
  const archiveDiag = diagnostics(archiveFail).find(entry => entry.event === 'create_session.setup_failed' && entry.archived === false)
  assert.ok(archiveDiag)
  assert.equal(archiveDiag.archiveErrorCode, 'archive_failed')
})

await check('send_message explicit overrides require a managed, non-foreign, non-isolated, idle worker and running/busy rejects without settings or message', async () => {
  const running = makeHarness({ workerStatus: 'running' })
  running.sessions.get(WORKER_ID).running = true
  const runResult = await sendAction(running, { model: GOOD_MODEL, permission: 'read-only' })
  assert.equal(runResult.ok, false)
  assert.match(runResult.results[0].error, /running|not idle/i)
  assert.equal(running.calls.permissions.length, 0)
  assert.equal(running.calls.models.length, 0)
  assert.equal(running.calls.prompts.length, 0)
  assert.equal(store.loadState().sessions[WORKER_ID].permissionRequested, 'workspace-write')

  const foreign = makeHarness({ workerRecord: { supervisorId: 'some-other-supervisor' } })
  const foreignResult = await sendAction(foreign, { tag: GOOD_TAG, model: GOOD_MODEL })
  assert.equal(foreignResult.ok, false)
  assert.match(foreignResult.results[0].error, /another supervisor/i)
  assert.equal(foreign.calls.permissions.length, 0)
  assert.equal(foreign.calls.models.length, 0)
  assert.equal(foreign.calls.prompts.length, 0)

  const isolated = makeHarness({ workerRecord: { isolatedFromSupervisorId: 'old-supervisor' } })
  const isolatedResult = await sendAction(isolated, { tag: GOOD_TAG, model: GOOD_MODEL })
  assert.equal(isolatedResult.ok, false)
  assert.match(isolatedResult.results[0].error, /isolated/i)
  assert.equal(isolated.calls.permissions.length, 0)
  assert.equal(isolated.calls.models.length, 0)
  assert.equal(isolated.calls.prompts.length, 0)

  const unmanaged = makeHarness({ omitWorker: true })
  unmanaged.ctx.workspaceRegistry.list().forEach(() => {})
  const ws = unmanaged.workspaces[1]
  ws.sessionIds.push('session-unmanaged-settings')
  unmanaged.sessions.set('session-unmanaged-settings', { sessionId: 'session-unmanaged-settings', id: 'session-unmanaged-settings', title: 'Unmanaged', running: false, updatedAt: 1, cwd: ws.path })
  unmanaged.permissionBySession.set('session-unmanaged-settings', 'workspace-write')
  const unmanagedResult = await act(unmanaged, {
    type: 'send_message',
    session: 'session-unmanaged-settings',
    message: 'try override',
    tag: GOOD_TAG,
    model: GOOD_MODEL,
  }, { label: 'unmanaged-send', confirm: false })
  assert.equal(unmanagedResult.ok, false)
  assert.match(unmanagedResult.results[0].error, /managed worker|managed roster|live worker Agent/i)
  assert.equal(unmanaged.calls.permissions.length, 0)
  assert.equal(unmanaged.calls.models.length, 0)
  assert.equal(unmanaged.calls.prompts.length, 0)
})

await check('send_message applies both overrides, reads back actual values, persists them, sends one message, and clears pinned read-only on workspace-write', async () => {
  const harness = makeHarness({
    workerRecord: { permissionRequested: 'read-only', permissionApplied: 'read-only', pinnedReadOnly: true },
    workerLivePermission: 'read-only',
  })
  const first = await sendAction(harness, { model: GOOD_MODEL })
  assert.equal(first.ok, true)
  assert.equal(harness.calls.prompts.length, 1)
  let record = store.loadState().sessions[WORKER_ID]
  assert.equal(record.pinnedReadOnly, true)
  assert.deepEqual(record.modelRequested, GOOD_MODEL)
  assert.deepEqual(record.modelApplied, GOOD_MODEL)
  assert.deepEqual(record.model, GOOD_MODEL)
  assert.equal(harness.calls.selectedModels.length, 0)
  assert.equal(harness.permissionBySession.get(WORKER_ID), 'read-only')

  const second = await sendAction(harness, { model: { provider: 'p1', model: 'm2' }, permission: 'workspace-write' })
  assert.equal(second.ok, true)
  const receipt = second.results[0]
  assert.equal(receipt.permissionRequested, 'workspace-write')
  assert.equal(receipt.permissionApplied, 'workspace-write')
  assert.equal(receipt.permissionActual, 'workspace-write')
  assert.equal(receipt.pinnedReadOnly, undefined)
  assert.equal(receipt.model.model, 'm2')
  assert.equal(receipt.modelRequested.model, 'm2')
  assert.equal(receipt.modelApplied.model, 'm2')
  record = store.loadState().sessions[WORKER_ID]
  assert.equal(record.permissionRequested, 'workspace-write')
  assert.equal(record.permissionApplied, 'workspace-write')
  assert.equal(record.permissionActual, 'workspace-write')
  assert.equal(record.pinnedReadOnly, undefined)
  assert.equal(record.modelKey, store.modelKey({ provider: 'p1', model: 'm2' }))
  assert.equal(harness.calls.selectedModels.length, 0)
  assert.equal(harness.permissionBySession.get(WORKER_ID), 'workspace-write')
  assert.equal(harness.calls.prompts.length, 2)
  // Once live and persisted read-only are cleared, the approval gate lets the
  // request continue to normal routing (here isEnabled=false -> next()).
  const handler = captureApprovalHandler(harness, () => false)
  let nextCount = 0
  const outcome = await handler(approvalRequest(harness.agents.get(WORKER_ID)), async () => {
    nextCount += 1
    return 'next'
  })
  assert.equal(outcome, 'next')
  assert.equal(nextCount, 1)
})

await check('send_message second-setting failure rolls back the first setting, sends no message, and returns actual receipt', async () => {
  const harness = makeHarness({
    behavior: { modelSelectThrows: true },
    workerRecord: { permissionRequested: 'workspace-write', permissionApplied: 'workspace-write' },
    workerLivePermission: 'workspace-write',
  })
  const before = store.loadState()
  const result = await sendAction(harness, { permission: 'read-only', model: GOOD_MODEL }, { label: 'rollback-send' })
  assert.equal(result.ok, false)
  const item = result.results[0]
  assert.equal(item.messageSent, false)
  assert.equal(item.permissionRequested, 'read-only')
  assert.equal(item.modelRequested.provider, 'p1')
  assert.equal(item.permissionActual, 'workspace-write')
  assert.equal(item.rollback.permission.ok, true)
  assert.match(item.error, /model\.select failure/i)
  assert.equal(harness.calls.permissions.length, 2, 'requested read-only then best-effort restore to workspace-write')
  assert.equal(harness.calls.permissions[0].preset, 'read-only')
  assert.equal(harness.calls.permissions[1].preset, 'workspace-write')
  assert.equal(harness.permissionBySession.get(WORKER_ID), 'workspace-write')
  assert.equal(harness.calls.prompts.length, 0)
  const after = store.loadState()
  assert.equal(after.sessions[WORKER_ID].permissionRequested, before.sessions[WORKER_ID].permissionRequested)
  assert.equal(after.sessions[WORKER_ID].pinnedReadOnly, before.sessions[WORKER_ID].pinnedReadOnly)
  assert.equal(after.sessions[WORKER_ID].model, before.sessions[WORKER_ID].model)
  assert.deepEqual(after.sessions[WORKER_ID].modelRequested, before.sessions[WORKER_ID].modelRequested)
})

await check('permission-only send failure restores the previous live permission, leaves state unchanged, and emits no message', async () => {
  const harness = makeHarness({ behavior: { permissionSetNoop: true } })
  const result = await sendAction(harness, { permission: 'read-only' })
  assert.equal(result.ok, false)
  const item = result.results[0]
  assert.match(item.error, /Permission did not read back as requested/i)
  assert.equal(item.permissionActual, 'workspace-write')
  assert.equal(harness.calls.prompts.length, 0)
  const record = store.loadState().sessions[WORKER_ID]
  assert.equal(record.permissionRequested, 'workspace-write')
  assert.equal(record.pinnedReadOnly, undefined)
  assert.equal(harness.permissionBySession.get(WORKER_ID), 'workspace-write')
})

await check('read-only workers are rejected before approval routing on/off/native, without ticket, notification, human card, or reason leak', async () => {
  for (const mode of ['live', 'pinned']) {
    const harness = makeHarness(mode === 'pinned'
      ? { workerRecord: { permissionRequested: 'read-only', pinnedReadOnly: true }, workerLivePermission: 'workspace-write' }
      : { workerLivePermission: 'read-only' })
    let enabledCalls = 0
    const handler = captureApprovalHandler(harness, () => {
      enabledCalls += 1
      return false
    })
    let nextCalls = 0
    const request = approvalRequest(harness.agents.get(WORKER_ID))
    const outcome = await handler(request, async () => {
      nextCalls += 1
      return 'next'
    })
    assert.equal(outcome, 'rejected')
    assert.equal(nextCalls, 0)
    assert.equal(enabledCalls, 0, 'read-only check must run before isEnabled')
    assert.equal(harness.calls.asks.length, 0)
    assert.equal(harness.calls.prompts.length, 0)
    assert.equal(approval.listPendingApprovals().length, 0)
    const lines = diagnostics(harness).filter(entry => entry.event === 'approval.read_only_rejected')
    assert.equal(lines.length, 1)
    assert.equal(lines[0].workerId, WORKER_ID)
    assert.equal(lines[0].toolName, 'fs_write')
    assert.equal(lines[0].callId, 'call-readonly-settings')
    assert.equal(lines[0].decision, 'rejected')
    const raw = fs.readFileSync(path.join(store.stateDir(), 'diagnostics.jsonl'), 'utf8')
    assert.doesNotMatch(raw, /SECRET-REASON-TEXT-MUST-NOT-LEAK/)
    assert.doesNotMatch(raw, /SECRET-ZH-TEXT-MUST-NOT-LEAK/)
  }
})

await check('unmanaged read-only sessions are left to normal DSH approval routing and do not create a supervisor ticket', async () => {
  const extra = {
    sessionId: 'session-unmanaged-ro',
    title: 'Unmanaged Read Only',
    workspaceId: 'ws-worker',
    kind: 'worker',
    supervisorId: 'not-current',
    tag: GOOD_TAG,
    livePermission: 'read-only',
  }
  const harness = makeHarness({ extraWorker: extra })
  // The extraWorker option seeds the session for routing; to make it genuinely
  // unmanaged for this gate, seed state without any worker record for it.
  const state = store.loadState()
  delete state.sessions[extra.sessionId]
  store.saveState(state)
  const handler = captureApprovalHandler(harness, () => true)
  let nextCalls = 0
  const outcome = await handler(approvalRequest(harness.agents.get(extra.sessionId)), async () => {
    nextCalls += 1
    return 'next'
  })
  assert.equal(outcome, 'next')
  assert.equal(nextCalls, 1)
  assert.equal(harness.calls.asks.length, 0)
  assert.equal(approval.listPendingApprovals().length, 0)
  assert.equal(diagnostics(harness).some(entry => entry.event === 'approval.read_only_rejected'), false)
})

await check('handleApprovalDecision cannot allow a worker that is live read-only at decision time; it resolves rejected and reports blockedByReadOnly', async () => {
  const harness = makeHarness({ workerLivePermission: 'workspace-write' })
  const request = approvalRequest(harness.agents.get(WORKER_ID), { callId: 'call-decision-ro' })
  const pendingPromise = approval.handleApprovalRequest(harness.ctx, request, log, {
    notifyAttempts: 1,
    notifyRetryDelayMs: 0,
    notificationEnabled: false,
    timeoutMs: 5000,
  })
  await waitFor(() => approval.listPendingApprovals().length === 1, 'approval ticket')
  const pending = approval.listPendingApprovals()[0]
  assert.ok(pending.id)
  // The ticket was created while the worker was workspace-write; it becomes
  // live read-only before the supervisor tries to allow it.
  harness.permissionBySession.set(WORKER_ID, 'read-only')
  const decision = approval.handleApprovalDecision(harness.ctx, {
    approval_id: pending.id,
    decision: 'allow',
    reason: 'try to allow',
  }, execFor('decision'))
  assert.equal(decision.ok, true)
  assert.equal(decision.decision, 'deny')
  assert.equal(decision.requestedDecision, 'allow')
  assert.equal(decision.blockedByReadOnly, true)
  assert.match(decision.message, /Refused to allow/i)
  assert.equal(await pendingPromise, 'rejected')
  assert.equal(approval.listPendingApprovals().length, 0)
  assert.equal(harness.calls.asks.length, 0)
  const diag = diagnostics(harness).find(entry => entry.event === 'approval.read_only_rejected' && entry.phase === 'decision')
  assert.ok(diag)
  assert.equal(diag.decision, 'deny')
  assert.equal(diag.requestedDecision, 'allow')
  assert.equal(diag.workerId, WORKER_ID)
  assert.equal(diag.toolName, 'fs_write')
  assert.equal(diag.callId, 'call-decision-ro')
})

await check('an explicit model marker is not overwritten by legacy workerModel on a later no-model send, while records without one keep old behavior', async () => {
  const legacy = { provider: 'p2', model: 'm9', reasoningEffort: 'high' }
  const harness = makeHarness()
  const created = await createAction(harness, { model: GOOD_MODEL }, { config: { workerModel: legacy } })
  assert.equal(created.ok, true)
  assert.equal(harness.calls.selectedModels.length, 0, 'explicit create must not invoke legacy selectModel')
  const createdId = created.results[0].sessionId
  assert.deepEqual(store.loadState().sessions[createdId].modelRequested, GOOD_MODEL)
  const sent = await sendAction(harness, { session: createdId }, { config: { workerModel: legacy } })
  assert.equal(sent.ok, true)
  assert.equal(harness.calls.selectedModels.length, 0, 'later no-model send must not overwrite the explicit model with workerModel')
  assert.equal(store.loadState().sessions[createdId].model.model, 'm1')
  assert.equal(harness.calls.prompts.length, 2)

  const control = makeHarness()
  const legacyCreated = await createAction(control, {}, { config: { workerModel: legacy } })
  assert.equal(legacyCreated.ok, true)
  assert.equal(control.calls.selectedModels.length, 1, 'old workerModel behavior remains for records without an explicit marker')
  assert.equal(store.loadState().sessions[legacyCreated.results[0].sessionId].model.model, 'm9')
})

await check('split schema/action guide expose the new optional fields only on the intended actions', async () => {
  const create = splitTools.splitToolSpec('create_session')
  const send = splitTools.splitToolSpec('send_message')
  for (const field of ['preset', 'model', 'permission']) {
    assert.ok(create.fields.includes(field))
    assert.ok(create.schema.properties[field])
    assert.ok(actionGuide.ACTION_GUIDES.create_session.allowed.includes(field))
  }
  for (const field of ['model', 'permission']) {
    assert.ok(send.fields.includes(field))
    assert.ok(send.schema.properties[field])
    assert.ok(actionGuide.ACTION_GUIDES.send_message.allowed.includes(field))
  }
  assert.equal(send.fields.includes('preset'), false)
  assert.equal(send.schema.properties.preset, undefined)
  assert.equal(create.schema.properties.model.additionalProperties, false)
  assert.deepEqual(create.schema.properties.model.required, ['provider', 'model'])
  assert.deepEqual(create.schema.properties.permission.enum, ['read-only', 'workspace-write'])
  assert.equal(create.schema.properties.preset.type, 'string')
  const presetDescription = create.schema.properties.preset.description
  assert.match(presetDescription, /^create_session: optional;/)
  assert.match(presetDescription, /default workerPreset \(package ptc\)/)
  assert.match(presetDescription, /<=48/)
  for (const preset of ALLOWED_PRESETS) assert.ok(presetDescription.includes(preset), `preset field should mention ${preset}`)
  assert.doesNotMatch(presetDescription, /cordis/)
  assert.doesNotMatch(presetDescription, /standard only/i)

  const sendHarness = makeHarness()
  const created = await createAction(sendHarness, { preset: 'minimal' })
  assert.equal(created.ok, true)
  const id = created.results[0].sessionId
  const createdCount = sendHarness.calls.created.length
  const sent = await sendAction(sendHarness, { session: id })
  assert.equal(sent.ok, true)
  assert.equal(sendHarness.calls.created.length, createdCount, 'send_message must not create or reconfigure a worker preset')
  assert.equal(store.loadState().sessions[id].presetApplied, 'minimal')
})

if (failures.length) {
  console.error(`session-overrides-tests: ${failures.length} failed, ${passed} passed`)
  for (const failure of failures) console.error(`FAILED: ${failure.name}`, failure.error)
  process.exitCode = 1
} else {
  console.log(`session-overrides-tests: ${passed} checks passed`)
}
