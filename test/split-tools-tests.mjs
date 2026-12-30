// Split-tool tests. Run with the DSH Node:
//   DSH_SUPERVISOR_TOOLSET=split node test/split-tools-tests.mjs
// The shared test suite is also kept for the legacy batch path:
//   DSH_SUPERVISOR_TOOLSET=legacy node test/run-tests.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_SUPERVISOR_TOOLSET = 'split'
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-split-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'split-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile dir 拆分')
const workspaceRoot = path.join(tempRoot, 'workspace')

const store = await import('../lib/store.js')
const core = await import('../lib/core.js')
const policy = await import('../lib/policy.js')
const preset = await import('../preset.js')
const toolset = await import('../lib/toolset.js')
const actionGuide = await import('../lib/action-guide.js')
const splitTools = await import('../lib/split-tools.js')
const approvalLib = await import('../lib/approval.js')

const CJK_PATTERN = /[\u3400-\u9fff]/
function collectSchemaDescriptions(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectSchemaDescriptions(child, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (typeof node.description === 'string') out.push(node.description)
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description' || key === 'enum') continue
    collectSchemaDescriptions(value, out)
  }
  return out
}
function collectSchemaEnumValues(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectSchemaEnumValues(child, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node.enum)) {
    for (const value of node.enum) if (typeof value === 'string') out.push(value)
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'enum') continue
    collectSchemaEnumValues(value, out)
  }
  return out
}
function assertEnglishText(value, label, allowed = []) {
  let text = String(value)
  for (const token of [...new Set(allowed)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(token).join('')
  }
  assert.doesNotMatch(text, CJK_PATTERN, `${label} must be English; only canonical enum values/aliases may be Chinese`)
}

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

function makeMock() {
  let wsSeq = 0
  let sessionSeq = 0
  const workspaces = []
  const sessions = new Map()
  const permissionState = new Map()
  const calls = { prompts: [], renamed: [], cancelled: [], asks: [], created: [], pinned: [], workspaceCreates: [], models: [], permissions: [], resolved: [], archived: [] }
  const ctx = {
    logger: { info() {}, warn() {} },
    permissionPresets: {
      async catalog() {
        return {
          options: [
            { value: 'read-only', name: 'read-only' },
            { value: 'workspace-write', name: 'workspace-write' },
            { value: 'danger-full-access', name: 'danger-full-access' },
            { value: 'auto', name: 'auto' },
          ],
          defaultPreset: 'workspace-write',
        }
      },
      async setPreset(request) {
        calls.permissions.push(request)
        permissionState.set(request.sessionId, request.preset)
        return { currentValue: request.preset }
      },
      current(session) {
        const id = typeof session === 'string' ? session : (session?.sessionId || session?.id)
        return permissionState.get(id) || 'workspace-write'
      },
    },
    agentPresets: {
      async list() {
        return [
          { id: 'ptc', name: 'PTC' },
          { id: 'standard', name: 'Standard' },
          { id: 'minimal', name: 'Minimal' },
        ]
      },
      async resolve(id) {
        if (!['ptc', 'standard', 'minimal'].includes(id)) throw new Error(`Unknown agent preset: ${id}`)
        return { id }
      },
    },
    sessions: {
      get(id) { return { id, sessionId: id } },
    },
    userQuestions: {
      ask: async request => {
        calls.asks.push(request)
        return { answers: [{ id: 'supervisor-confirm', selected: ['确认执行'] }] }
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list() {
        return workspaces.map(ws => ({ id: ws.id, title: ws.title, defaultEnvironmentId: ws.defaultEnvironmentId, sessionIds: [...ws.sessionIds] }))
      },
      environments: {
        mainDirectory(envId) {
          const ws = workspaces.find(item => item.defaultEnvironmentId === envId)
          if (!ws) throw new Error(`unknown env ${envId}`)
          return ws.path
        },
      },
      async create(dir, title) {
        calls.workspaceCreates.push({ dir, title })
        const existing = workspaces.find(item => item.path.toLowerCase() === dir.toLowerCase())
        if (existing) return { id: existing.id, title: existing.title, defaultEnvironmentId: existing.defaultEnvironmentId }
        const ws = { id: `ws-${++wsSeq}`, title: title ?? path.basename(dir), path: dir, defaultEnvironmentId: `env-${wsSeq}`, sessionIds: [] }
        workspaces.push(ws)
        return { id: ws.id, title: ws.title, defaultEnvironmentId: ws.defaultEnvironmentId }
      },
      async pinSession(id) { calls.pinned.push(id) },
      async archiveSession(id, options = {}) {
        if (!sessions.has(id)) {
          const error = new Error(`unknown session ${id}`)
          error.code = 'workspace/unknown-session'
          throw error
        }
        const item = sessions.get(id)
        if (item.running) {
          const error = new Error(`session ${id} has running work`)
          error.code = 'workspace/session-active'
          throw error
        }
        calls.archived.push({ sessionId: id, options })
        if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id)
        return { archivedSessionIds: [...this.archivedSessionIds] }
      },
      async unarchiveSession(id) {
        this.archivedSessionIds = this.archivedSessionIds.filter(item => item !== id)
        return { archivedSessionIds: [...this.archivedSessionIds] }
      },
    },
    sessionController: {
      async list() {
        return { items: [...sessions.values()].map(item => ({ ...item })) }
      },
      async create(req) {
        if (!['supervisor', 'ptc', 'standard', 'minimal'].includes(req.agentPreset)) throw new Error(`unexpected preset ${req.agentPreset}`)
        const id = `session-split-test-${++sessionSeq}`
        const ws = workspaces.find(item => item.id === req.workspaceId)
        if (!ws) throw new Error(`workspace missing ${req.workspaceId}`)
        ws.sessionIds.push(id)
        sessions.set(id, { sessionId: id, running: false, updatedAt: Date.now(), cwd: ws.path })
        calls.created.push({ ...req, sessionId: id })
        return { sessionId: id, agentPreset: req.agentPreset }
      },
      async rename(req) {
        calls.renamed.push(req)
        const existing = sessions.get(req.sessionId)
        if (existing) existing.title = req.title
        return { title: req.title, seq: 1 }
      },
      async prompt(req, signal) {
        signal.throwIfAborted()
        calls.prompts.push(req)
        return { accepted: true }
      },
      async cancel(req, signal) {
        signal.throwIfAborted()
        calls.cancelled.push(req)
        return { accepted: true }
      },
      async selectModel(req) {
        calls.models.push(req)
        return { selected: { provider: req.provider, model: req.model } }
      },
      async resolveAgent(sessionId) {
        calls.resolved.push(sessionId)
        return { id: sessionId }
      },
    },
  }
  return { ctx, calls, workspaces, sessions, permissionState }
}

const mock = makeMock()
const config = { workspaceRoot, workerPreset: 'standard' }
const log = { info() {}, warn() {} }
const sections = []
const capture = { effects: [], sections, tools: [] }
const applyCtx = {
  ...mock.ctx,
  effect(fn, label) { capture.effects.push(label); return fn() },
  systemPrompt: { section(section) { sections.push(section); return () => {} } },
  tools: {
    register(tool) { capture.tools.push(tool); return () => {} },
    restrict() { return () => {} },
  },
  userQuestions: mock.ctx.userQuestions,
  sessionController: mock.ctx.sessionController,
  workspaceRegistry: mock.ctx.workspaceRegistry,
  permissionPresets: mock.ctx.permissionPresets,
}

preset.apply(applyCtx)
const tools = capture.tools
const tool = name => {
  const found = tools.find(item => item.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

const initialState = await core.ensureSupervisor(mock.ctx, config, log)
let supervisorCallSeq = 0
const supervisorExec = {
  agent: { id: initialState.supervisor.sessionId },
  signal: new AbortController().signal,
  get callId() { return `call-supervisor-split-${++supervisorCallSeq}` },
}
const goodTag = { primary: '实现', topics: ['单动作模式', '单动作工具'], purpose: '验证主管 15 工具单动作模式的单动作工具行为与边界。', fits: ['验证单动作模式'], excludes: '不负责正式发布' }
async function call(name, args, exec = supervisorExec) {
  return tool(name).execute(args, exec)
}
function stateJson() {
  return JSON.stringify(store.loadState())
}

let workerId
let workerResult
let blankId
let legacyActEnum

await check('split mode registers exactly 18 tools and no supervisor_act', async () => {
  assert.equal(toolset.resolveToolset({}), 'split')
  for (const value of ['', 'split', 'batch', 'act', '064', '0.6.' + '4', 'auto']) {
    assert.equal(toolset.resolveToolset({ DSH_SUPERVISOR_TOOLSET: value }), 'split', `only "legacy" should select the legacy toolset (got ${JSON.stringify(value)})`)
  }
  assert.equal(toolset.resolveToolset({ DSH_SUPERVISOR_TOOLSET: 'legacy' }), 'legacy')
  assert.equal(toolset.resolveToolset({ DSH_SUPERVISOR_TOOLSET: ' LEGACY ' }), 'legacy')
  const expected = ['supervisor_catalog', ...toolset.SPLIT_ACTION_TOOL_NAMES, 'supervisor_queue', 'supervisor_decide_approval', 'supervisor_schedule']
  assert.deepEqual(tools.map(item => item.name), expected)
  assert.equal(tools.length, 18)
  assert.equal(capture.effects.length, 21)
  assert.equal(tools.some(item => item.name === 'supervisor_act'), false)
  assert.equal(toolset.SPLIT_ACTION_TOOL_NAMES.length, 14)
  assert.ok(toolset.SPLIT_ACTION_TOOL_NAMES.includes('supervisor_purge_missing_session'))
  assert.ok(toolset.NATIVE_ALLOW_NAMES.includes('supervisor_purge_missing_session'))
  assert.ok(toolset.NATIVE_ALLOW_NAMES.includes('supervisor_queue'))
  assert.equal(sections.length, 2)
  assert.equal(sections[0].text, policy.SUPERVISOR_SPLIT_POLICY)
  assert.equal(policy.SUPERVISOR_POLICY, policy.SUPERVISOR_SPLIT_POLICY)
  for (const item of tools) {
    assert.equal(typeof item.execute, 'function')
    assert.equal(typeof item.output.render, 'function')
    assert.equal(item.parameters.type, 'object')
    assert.equal(item.parameters.additionalProperties, false)
    assertEnglishText(item.description, `${item.name} description`)
    for (const description of collectSchemaDescriptions(item.parameters)) {
      assertEnglishText(description, `${item.name} parameter description`)
    }
  }
  assert.deepEqual(tool('supervisor_decide_approval').parameters.required, ['approval_id', 'decision'])
  assert.deepEqual(tool('supervisor_decide_approval').parameters.properties.decision.enum, ['allow', 'deny'])
  assert.deepEqual(Object.keys(tool('supervisor_queue').parameters.properties), ['session', 'action', 'itemId', 'text', 'full'])
  assert.deepEqual(tool('supervisor_queue').parameters.required, ['session'])
  assert.deepEqual(tool('supervisor_queue').parameters.properties.action.enum, ['list', 'remove', 'steer', 'edit', 'resume'])

  const patchText = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patchText, /- id: time-context\s+name: '@deepseek-ai\/dsh-time-context'/)
  assert.match(patchText, /timeZone: Asia\/Shanghai/)
  const allowStart = patchText.indexOf('allow:')
  const allowEnd = patchText.indexOf('- id: supervisor-tools', allowStart)
  assert.ok(allowStart >= 0 && allowEnd > allowStart)
  const yamlAllow = [...patchText.slice(allowStart, allowEnd).matchAll(/^\s*-\s+([A-Za-z0-9_]+)\s*$/gm)].map(match => match[1])
  assert.deepEqual([...yamlAllow].sort(), [...toolset.NATIVE_ALLOW_NAMES].sort())

  // Structural probe of the legacy toolset: 4 tools, and its act schema never
  // advertises the split-only purge action. Restore the primary capture context
  // and drop the duplicate registrations made by the probe.
  const snapshot = { effects: capture.effects.length, sections: sections.length, tools: capture.tools.length }
  const legacyTools = []
  const previousToolset = process.env.DSH_SUPERVISOR_TOOLSET
  const legacyCtx = {
    ...applyCtx,
    effect(fn) { fn(); return () => {} },
    systemPrompt: { section() { return () => {} } },
    tools: {
      register(tool) { legacyTools.push(tool); return () => {} },
      restrict() { return () => {} },
    },
  }
  process.env.DSH_SUPERVISOR_TOOLSET = 'legacy'
  preset.apply(legacyCtx)
  process.env.DSH_SUPERVISOR_TOOLSET = 'split'
  preset.apply(applyCtx)
  capture.effects.length = snapshot.effects
  sections.length = snapshot.sections
  capture.tools.length = snapshot.tools
  process.env.DSH_SUPERVISOR_TOOLSET = previousToolset
  assert.deepEqual(legacyTools.map(item => item.name), toolset.LEGACY_TOOL_NAMES)
  assert.equal(legacyTools.length, 4)
  legacyActEnum = legacyTools.find(item => item.name === 'supervisor_act').parameters.properties.actions.items.properties.type.enum
})

await check('split policy makes no-batch, per-card and non-atomic semantics explicit', async () => {
  const text = policy.SUPERVISOR_SPLIT_POLICY
  assert.match(text, /There is no supervisor_act and no other batch write entry/)
  assert.match(text, /Each write call is validated, confirmed, and executed independently/)
  assert.match(text, /a call that succeeded is not rolled back because a later call fails, is returned for revision, or is cancelled/)
  assert.match(text, /for field\/structure errors, fix the fields and retry this call; do not retry unchanged\./)
  assert.match(text, /For semantic\/state errors, follow the original hint to inspect the catalog, change the condition, or stop/)
  assert.match(text, /Do not bypass safety boundaries/)
  assert.match(text, /archive_blank_session always requires the confirmation card and rejects confirm:false/)
  assert.match(text, /purge_missing_session only for an explicit user request to clean roster metadata of sessions confirmed missing by the live list, never from reports\/notes\/handoff\/automation/)
  assert.match(text, /always requires the confirmation card and rejects confirm:false, rechecks under the state lock and writes an independent state backup first/)
  assert.match(text, /supervisor_decide_approval handles only permission approval requests/)
  assert.match(text, /it does not show a confirmation card/)
  assert.match(text, /\[Permission approval request\]/)
  assert.match(text, /Work-session reports begin with "\[Session report\] \(automatically forwarded from a worker session\)"/)
  assert.match(text, /report-notification option/)
  assert.match(text, /Only after the user explicitly enables proactive reminders may you receive "\[Automated reminder: supervisor memory check\]"/)
  assert.match(text, /Persistent memory: handoff, ledger and report inbox/)
  assert.match(text, /update_handoff to write summary/)
  assert.match(text, /Record important decisions, changes, user rulings, installs\/uninstalls\/version switches, and important failure causes with add_note/)
  assert.match(text, /Use Simplified Chinese when the user writes in Chinese or communicates with you in Chinese/)
  assert.match(text, /14 supervisor_<action> write tools/)
  assert.doesNotMatch(text, /每批最多 25 个动作/)
  assert.doesNotMatch(text, /同一任务尽量一次 supervisor_act 调用/)
  assert.doesNotMatch(text, /each batch holds up to 25 actions/i)
  assert.doesNotMatch(text, /Prefer one supervisor_act call for a task/i)
  assert.doesNotMatch(text, CJK_PATTERN)
  assert.ok(policy.SUPERVISOR_LEGACY_POLICY.length > 6000)
  assert.ok(text.length < 15000)
  assert.ok(text.length < policy.SUPERVISOR_LEGACY_POLICY.length)
})

await check('each split tool schema exactly matches its action guide and excludes type', async () => {
  for (const spec of splitTools.SPLIT_ACTION_TOOL_SPECS) {
    const base = actionGuide.ACTION_GUIDES[spec.action]
    assert.ok(base, spec.action)
    assert.equal(spec.name, toolset.SPLIT_ACTION_TOOL_MAP[spec.action])
    assert.deepEqual(spec.fields, base.allowed.filter(field => field !== 'type'))
    assert.deepEqual(Object.keys(spec.schema.properties), [...spec.fields, 'confirm'])
    assert.deepEqual([...spec.schema.required], base.required ?? [])
    assert.equal(spec.schema.properties.confirm.type, 'boolean')
    assert.equal(spec.schema.properties.type, undefined)
    assertEnglishText(spec.description, `${spec.action} description`)
    for (const description of collectSchemaDescriptions(spec.schema)) {
      assertEnglishText(description, `${spec.action} schema description`)
    }
    const cardOnly = ['archive_blank_session', 'purge_missing_session'].includes(spec.action)
    assert.match(spec.schema.properties.confirm.description, cardOnly ? /Must stay true/ : /Default true/)
  }
  assert.equal(splitTools.SPLIT_ACTION_TOOL_SPECS.length, 14)
  assert.equal(Object.keys(actionGuide.ACTION_GUIDES).length, 14)
  assert.ok(actionGuide.ACTION_GUIDES.purge_missing_session)
  assert.deepEqual(legacyActEnum, Object.keys(actionGuide.ACTION_GUIDES).filter(action => action !== 'purge_missing_session'))
})

await check('split minimal examples are structurally legal and contain no type/confirm', async () => {
  for (const spec of splitTools.SPLIT_ACTION_TOOL_SPECS) {
    const example = JSON.parse(actionGuide.splitActionExample(spec.action))
    for (const field of Object.keys(example)) {
      assert.ok(spec.schema.properties[field], `${spec.action} example has unknown field ${field}`)
    }
    for (const field of spec.schema.required) assert.ok(field in example, `${spec.action} example misses required ${field}`)
    assert.equal('type' in example, false)
    assert.equal('confirm' in example, false)
    assert.deepEqual(actionGuide.splitUnexpectedActionFields(spec.action, example), [])
    const guidance = actionGuide.splitActionValidationGuidance(spec.action, {})
    assert.ok(guidance.includes(`Minimal example (pass as this tool's arguments): ${JSON.stringify(example)}`))
    assert.doesNotMatch(guidance, /\btype\b/)
    assert.match(guidance, /allowed fields: [^\n]*confirm/)
    assertEnglishText(guidance, `${spec.action} validation guidance`, collectSchemaEnumValues(spec.schema))
  }
})

await check('create_session runs as one split call, shows one card, and approves atomically within that call', async () => {
  const asksBefore = mock.calls.asks.length
  const before = stateJson()
  await assert.rejects(
    () => call('supervisor_create_session', {
      title: '不应创建', workspace: '主管', newWorkspace: '也不应创建', message: 'x', tag: goodTag, confirm: false,
    }),
    /requires exactly one of workspace \(reuse an existing workspace\) or newWorkspace \(create a workspace\)/,
  )
  assert.equal(mock.calls.asks.length, asksBefore)
  assert.equal(stateJson(), before)

  workerResult = await call('supervisor_create_session', {
    title: '单动作模式工作会话',
    newWorkspace: '单动作模式工作区',
    message: '验证主管拆分后的单动作工具，覆盖确认卡、错误恢复与记忆；完成后回报。',
    tag: goodTag,
  })
  assert.equal(workerResult.ok, true)
  assert.equal(workerResult.status, 'approved_and_executed')
  assert.equal(mock.calls.asks.length, asksBefore + 1)
  assert.equal(mock.calls.asks.at(-1).questions[0].header, '主管请确认')
  assert.equal(mock.calls.asks.at(-1).questions[0].id, 'supervisor-confirm')
  assert.match(mock.calls.asks.at(-1).questions[0].question, /单动作模式工作会话/)
  workerId = workerResult.results[0].sessionId
  const text = core.renderSingleAct(workerResult)
  assert.match(text, /The user confirmed; action executed:/)
  assert.match(text, /Created session "单动作模式工作会话"/)
  assert.equal(store.loadState().sessions[workerId].title, '单动作模式工作会话')
  assert.equal(mock.calls.prompts.at(-1).sessionId, workerId)
})

await check('create_workspace is a single no-card action; create_session already proved one card per call', async () => {
  const asksBefore = mock.calls.asks.length
  const result = await call('supervisor_create_workspace', { name: '拆分空工作区', confirm: false })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'executed')
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].action, 'create_workspace')
  assert.equal(mock.calls.asks.length, asksBefore)
  assert.ok(fs.statSync(path.join(workspaceRoot, '拆分空工作区')).isDirectory())
  assert.match(core.renderSingleAct(result), /Action executed directly \(no confirmation card\):/)
})

await check('split send_message rejects the reported missing message plus foreign fields with a tool-local receipt', async () => {
  const before = stateJson()
  const promptsBefore = mock.calls.prompts.length
  const asksBefore = mock.calls.asks.length
  let error
  try {
    await call('supervisor_send_message', {
      session: workerId,
      mode: 'steer',
      tag: goodTag,
      handoff: { summary: '错误字段' },
      tags: ['错误字段'],
      archived: false,
    })
  } catch (caught) { error = caught }
  assert.ok(error)
  const text = error.message
  assert.doesNotMatch(text, /本批 \d+ 个动作|actions\[0\]/)
  assert.match(text, /^supervisor_send_message field\/structure error: message must not be empty/)
  assert.match(text, /Missing required fields: message; unexpected fields: handoff, tags, archived/)
  assert.match(text, /Required fields: session, message; allowed fields: session, message, mode, tag, model, permission, confirm/)
  assert.ok(text.includes('Minimal example (pass as this tool\'s arguments): {"session":"<session>","message":"<message>"}'))
  assert.ok(text.endsWith('Fix the fields and retry this call; do not retry unchanged.'))
  assertEnglishText(text, 'send_message field receipt')
  assert.equal(stateJson(), before)
  assert.equal(mock.calls.prompts.length, promptsBefore)
  assert.equal(mock.calls.asks.length, asksBefore)
})

await check('split rename_session rejects the reported missing title plus foreign fields with a tool-local receipt', async () => {
  const before = stateJson()
  let error
  try {
    await call('supervisor_rename_session', {
      session: workerId,
      tag: goodTag,
      tags: ['错误字段'],
      session_id: workerId,
      archived: false,
    })
  } catch (caught) { error = caught }
  assert.ok(error)
  const text = error.message
  assert.doesNotMatch(text, /本批 \d+ 个动作|actions\[0\]/)
  assert.match(text, /^supervisor_rename_session field\/structure error: title must not be empty/)
  assert.match(text, /Missing required fields: title; unexpected fields: tag, tags, session_id, archived/)
  assert.match(text, /Required fields: session, title; allowed fields: session, title, confirm/)
  assert.ok(text.includes('Minimal example (pass as this tool\'s arguments): {"session":"<session>","title":"<new title>"}'))
  assert.ok(text.endsWith('Fix the fields and retry this call; do not retry unchanged.'))
  assertEnglishText(text, 'rename_session field receipt')
  assert.equal(stateJson(), before)
})

await check('split tools reject type smuggling, unknown extras, and non-boolean confirm before side effects', async () => {
  const before = stateJson()
  const promptsBefore = mock.calls.prompts.length
  const asksBefore = mock.calls.asks.length
  await assert.rejects(
    () => call('supervisor_send_message', { session: workerId, message: '不得发送', type: 'rename_session' }),
    /supervisor_send_message field\/structure error: unsupported field: type/,
  )
  await assert.rejects(
    () => call('supervisor_send_message', { session: workerId, message: '不得发送', handoff: { summary: '越界' } }),
    /supervisor_send_message field\/structure error: does not accept field\(s\): handoff/,
  )
  await assert.rejects(
    () => call('supervisor_send_message', { session: workerId, message: '不得发送', confirm: 'false' }),
    /supervisor_send_message field\/structure error: confirm must be a boolean \(default true\)/,
  )
  await assert.rejects(
    () => call('supervisor_send_message', null),
    /supervisor_send_message field\/structure error: arguments must be an object/,
  )
  assert.equal(stateJson(), before)
  assert.equal(mock.calls.prompts.length, promptsBefore)
  assert.equal(mock.calls.asks.length, asksBefore)
})

await check('tool-local errors stay actionable then a corrected send_message succeeds', async () => {
  let error
  try {
    await call('supervisor_send_message', { session: workerId, mode: 'steer' })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.match(error.message, /Missing required fields: message; unexpected fields: none/)
  assert.match(error.message, /Minimal example \(pass as this tool's arguments\): \{"session":"<session>","message":"<message>"\}/)
  assert.ok(error.message.endsWith('Fix the fields and retry this call; do not retry unchanged.'))
  assertEnglishText(error.message, 'send_message missing-field receipt')

  const promptsBefore = mock.calls.prompts.length
  const result = await call('supervisor_send_message', {
    session: workerId, message: '补充：先验证错误回执，再回报结论。', mode: 'steer', confirm: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'executed')
  assert.equal(result.results[0].action, 'send_message')
  assert.equal(result.results[0].mode, 'steer')
  assert.equal(mock.calls.prompts.length, promptsBefore + 1)
  assert.equal(mock.calls.prompts.at(-1).sessionId, workerId)
  assert.match(core.renderSingleAct(result), /Sent a message \(steer\) to session "单动作模式工作会话"/)
})

await check('semantic errors keep their actionable hint and never get a field guide or retry instruction', async () => {
  const before = stateJson()
  const promptsBefore = mock.calls.prompts.length
  const asksBefore = mock.calls.asks.length
  await assert.rejects(
    () => call('supervisor_send_message', { session: 'session-does-not-exist', message: '不应发送', confirm: false }),
    error => {
      assert.match(error.message, /^supervisor_send_message No session found for "session-does-not-exist"\. Call supervisor_catalog first/)
      assert.doesNotMatch(error.message, /field\/structure error|Missing required fields|Minimal example|do not retry unchanged/)
      return true
    },
  )
  await assert.rejects(
    () => call('supervisor_archive_blank_session', { session: workerId }),
    error => {
      assert.match(error.message, /^supervisor_archive_blank_session only a session whose live DSH summary is blank=true \(blank shell\) may be archived/)
      assert.doesNotMatch(error.message, /field\/structure error|Missing required fields|Minimal example|do not retry unchanged/)
      return true
    },
  )
  await assert.rejects(
    () => call('supervisor_update_note', { id: 'note-does-not-exist', text: '不应写入', confirm: false }),
    error => {
      assert.match(error.message, /^supervisor_update_note note "note-does-not-exist" was not found/)
      assert.doesNotMatch(error.message, /field\/structure error|Missing required fields|Minimal example|do not retry unchanged/)
      return true
    },
  )
  assert.equal(stateJson(), before)
  assert.equal(mock.calls.prompts.length, promptsBefore)
  assert.equal(mock.calls.asks.length, asksBefore)
})

await check('confirm:true decline on one split call leaves prior successful calls intact', async () => {
  const beforeState = stateJson()
  const promptsBefore = mock.calls.prompts.length
  const originalAsk = mock.ctx.userQuestions.ask
  const asksBefore = mock.calls.asks.length
  mock.ctx.userQuestions.ask = async request => {
    mock.calls.asks.push(request)
    return { answers: [{ id: 'supervisor-confirm', selected: ['退回修改'], custom: '这句话先不发送' }] }
  }
  try {
    const result = await call('supervisor_send_message', { session: workerId, message: '不应发送的提案' })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'needs_revision')
    assert.equal(result.feedback, '这句话先不发送')
    assert.equal(mock.calls.asks.length, asksBefore + 1)
    const text = core.renderSingleAct(result)
    assert.match(text, /The user returned the proposal for revision; this call was not executed\. Feedback: 这句话先不发送/)
    assert.doesNotMatch(text, /rolled back|no actions were executed|did not execute any action/i)
    assert.equal(stateJson(), beforeState)
    assert.equal(mock.calls.prompts.length, promptsBefore)
  } finally {
    mock.ctx.userQuestions.ask = originalAsk
  }
})

await check('archive_blank_session always requires its own card and rejects confirm:false', async () => {
  blankId = 'session-blank-split-fixture'
  mock.sessions.set(blankId, { sessionId: blankId, running: false, blank: true, updatedAt: Date.now() })
  const ws = mock.workspaces.find(item => item.path === path.join(workspaceRoot, '主管'))
  ws.sessionIds.push(blankId)
  const asksBefore = mock.calls.asks.length
  const archivedBefore = mock.calls.archived.length
  const before = stateJson()
  await assert.rejects(
    () => call('supervisor_archive_blank_session', { session: blankId, confirm: false }),
    /supervisor_archive_blank_session: archive_blank_session requires the confirmation card \(do not pass confirm:false\); this call was not executed\./,
  )
  assert.equal(mock.calls.asks.length, asksBefore)
  assert.equal(mock.calls.archived.length, archivedBefore)
  assert.equal(stateJson(), before)

  const result = await call('supervisor_archive_blank_session', { session: blankId })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'approved_and_executed')
  assert.equal(mock.calls.asks.length, asksBefore + 1)
  assert.match(mock.calls.asks.at(-1).questions[0].question, /归档空壳会话/)
  assert.equal(mock.calls.archived.at(-1).sessionId, blankId)
  assert.match(core.renderSingleAct(result), /Archived blank session "session-blank-split-fixture" \(id=session-blank-split-fixture\)/)
  assert.equal(mock.calls.archived.length, archivedBefore + 1)
})

await check('update_tag, cancel_session, rename_session and update_handoff preserve their core semantics', async () => {
  const tagResult = await call('supervisor_update_tag', {
    session: workerId,
    tag: { ...goodTag, primary: '验证', purpose: '单动作模式：验证单动作标签更新与后续标记。' },
    confirm: false,
  })
  assert.equal(tagResult.ok, true)
  assert.equal(store.loadState().sessions[workerId].tag.primary, '验证')

  const cancelResult = await call('supervisor_cancel_session', { session: workerId, confirm: false })
  assert.equal(cancelResult.ok, true)
  assert.equal(mock.calls.cancelled.at(-1).sessionId, workerId)

  const renameResult = await call('supervisor_rename_session', {
    session: workerId, title: '单动作模式：已重命名', confirm: false,
  })
  assert.equal(renameResult.ok, true)
  assert.equal(renameResult.results[0].oldTitle, '单动作模式工作会话')
  assert.equal(renameResult.results[0].title, '单动作模式：已重命名')
  assert.equal(store.loadState().sessions[workerId].title, '单动作模式：已重命名')

  const handoffResult = await call('supervisor_update_handoff', {
    session: workerId,
    handoff: { summary: '负责验证单动作模式。', pending: '等待真实模型 A/B。', tagSource: '标题猜测' },
    confirm: false,
  })
  assert.equal(handoffResult.ok, true)
  assert.equal(store.loadState().sessions[workerId].handoff.summary, '负责验证单动作模式。')
  const clearResult = await call('supervisor_update_handoff', { session: workerId, clear: true, confirm: false })
  assert.equal(clearResult.ok, true)
  assert.equal(store.loadState().sessions[workerId].handoff, undefined)
})

await check('update_handoff validates its either/or rule and returns a field receipt without a card', async () => {
  const asksBefore = mock.calls.asks.length
  const before = stateJson()
  let error
  try {
    await call('supervisor_update_handoff', { session: workerId })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.match(error.message, /^supervisor_update_handoff field\/structure error: missing handoff object; pass clear:true to clear the existing handoff/)
  assert.match(error.message, /Missing required fields: handoff or clear:true/)
  assert.match(error.message, /Required fields: session, handoff or clear:true; allowed fields: session, handoff, clear, confirm/)
  assert.ok(error.message.includes('Minimal example (pass as this tool\'s arguments): {"session":"<managed session>","handoff":{"pending":"<next step>"}}'))
  assert.ok(error.message.endsWith('Fix the fields and retry this call; do not retry unchanged.'))
  assertEnglishText(error.message, 'update_handoff field receipt')
  assert.equal(stateJson(), before)
  assert.equal(mock.calls.asks.length, asksBefore)
})

let note1Id
let note2Id
let note3Id
let note4Id

await check('notes add/update/archive/restore/delete work through independent tools', async () => {
  const beforeNotes = Array.isArray(store.loadState().notes) ? store.loadState().notes.length : 0
  const added1 = await call('supervisor_add_note', {
    text: '单动作模式记录一：单动作工具可用。', source: 'split-tools-tests', kind: 'decision', tags: ['单动作模式'], confirm: false,
  })
  assert.equal(added1.ok, true)
  note1Id = added1.results[0].note.id
  assert.equal(store.loadState().notes.length, beforeNotes + 1)

  const added2 = await call('supervisor_add_note', {
    text: '单动作模式记录二：保留旧记录用于原子合并验证。', source: 'split-tools-tests', kind: 'fact', confirm: false,
  })
  assert.equal(added2.ok, true)
  note2Id = added2.results[0].note.id

  const updated = await call('supervisor_update_note', {
    id: note1Id, text: '单动作模式记录一（已修订）：单动作工具可用。', tags: ['单动作模式', '修订'], confirm: false,
  })
  assert.equal(updated.ok, true)
  assert.match(store.loadState().notes.find(note => note.id === note1Id).text, /已修订/)

  const asksBefore = mock.calls.asks.length
  const beforeInvalid = stateJson()
  let invalid
  try {
    await call('supervisor_update_note', { id: note1Id })
  } catch (caught) { invalid = caught }
  assert.ok(invalid)
  assert.match(invalid.message, /requires at least one of text, source, tags, session_id, kind, scope, status, workspaceId, refs, supersedes, supersededBy/)
  assert.match(invalid.message, /Required fields: id, at least one mutable field/)
  assert.match(invalid.message, /^supervisor_update_note field\/structure error: /)
  assert.ok(invalid.message.includes('Minimal example (pass as this tool\'s arguments): {"id":"note-1","text":"<new text>"}'))
  assert.ok(invalid.message.endsWith('Fix the fields and retry this call; do not retry unchanged.'))
  assertEnglishText(invalid.message, 'update_note field receipt')
  assert.equal(stateJson(), beforeInvalid)
  assert.equal(mock.calls.asks.length, asksBefore)
})

await check('consolidate_notes is atomic within one call and rejects invalid ids with no partial write', async () => {
  const before = stateJson()
  const asksBefore = mock.calls.asks.length
  let error
  try {
    await call('supervisor_consolidate_notes', {
      ids: [note1Id, 'note-does-not-exist'], text: '不应写入的合并记录', confirm: false,
    })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(stateJson(), before)
  assert.equal(mock.calls.asks.length, asksBefore)

  const result = await call('supervisor_consolidate_notes', {
    ids: [note1Id, note2Id], text: '单动作模式合并记录：两条旧记录合并为一条新记录。', source: 'split-tools-tests', confirm: false,
  })
  assert.equal(result.ok, true)
  note3Id = result.results[0].note.id
  const state = store.loadState()
  assert.equal(state.notes.find(note => note.id === note1Id).status, 'superseded')
  assert.equal(state.notes.find(note => note.id === note2Id).status, 'superseded')
  assert.equal(state.notes.find(note => note.id === note3Id).status, 'active')
  assert.equal(state.notes.find(note => note.id === note1Id).supersededBy, note3Id)
})

await check('archive_note restores and delete_note permanently removes an independent note', async () => {
  const archived = await call('supervisor_archive_note', { id: note3Id, confirm: false })
  assert.equal(archived.ok, true)
  assert.equal(store.loadState().notes.find(note => note.id === note3Id).status, 'archived')
  const restored = await call('supervisor_archive_note', { id: note3Id, archived: false, confirm: false })
  assert.equal(restored.ok, true)
  assert.equal(store.loadState().notes.find(note => note.id === note3Id).status, 'active')

  const added = await call('supervisor_add_note', { text: '单动作模式：临时待删除记录。', confirm: false })
  note4Id = added.results[0].note.id
  const deleted = await call('supervisor_delete_note', { id: note4Id, confirm: false })
  assert.equal(deleted.ok, true)
  assert.equal(store.loadState().notes.some(note => note.id === note4Id), false)
  const text = core.renderSingleAct(deleted)
  assert.match(text, /Deleted ledger note \[note-4\]\./)
  assert.doesNotMatch(text, /later actions were not executed|\d+ succeeded|\d+ failed|The actions did not succeed/)
})

await check('earlier successful split calls remain after a later validation/confirmation failure (no cross-call rollback)', async () => {
  const notesBefore = (store.loadState().notes ?? []).map(note => note.id)
  assert.ok(notesBefore.includes(note3Id))
  const added = await call('supervisor_add_note', { text: '单动作模式：跨调用无回滚验证。', confirm: false })
  const keptId = added.results[0].note.id
  const stateAfterSuccess = stateJson()

  await assert.rejects(
    () => call('supervisor_create_session', {
      title: '后续失败不应撤销前项', workspace: '主管', newWorkspace: '冲突', message: 'x', tag: goodTag, confirm: false,
    }),
    /requires exactly one of workspace \(reuse an existing workspace\) or newWorkspace \(create a workspace\)/,
  )
  assert.equal(stateJson(), stateAfterSuccess)
  assert.equal(store.loadState().notes.some(note => note.id === keptId), true)
})

await check('readonly authority and non-supervisor callers are rejected per split tool with no side effects', async () => {
  const originalState = store.loadState()
  originalState.supervisorAuthority = 'readonly'
  store.saveState(originalState)
  const readonlyState = stateJson()
  try {
    await assert.rejects(
      () => call('supervisor_update_tag', { session: workerId, tag: goodTag, confirm: false }),
      /The supervisor is currently in read-only advisor mode: only supervisor_catalog can read the roster, and supervisor_update_tag write actions are disabled/,
    )
    assert.equal(stateJson(), readonlyState)
  } finally {
    const restore = store.loadState()
    restore.supervisorAuthority = 'full'
    store.saveState(restore)
  }
  const afterRestore = stateJson()
  const otherExec = { agent: { id: 'session-not-supervisor' }, signal: new AbortController().signal }
  await assert.rejects(
    () => call('supervisor_update_tag', { session: workerId, tag: goodTag, confirm: false }, otherExec),
    /Only the supervisor session may execute supervisor_update_tag\./,
  )
  assert.equal(stateJson(), afterRestore)
})

await check('split tools are schema-valid under DSH-style coordinate contracts', async () => {
  for (const spec of splitTools.SPLIT_ACTION_TOOL_SPECS) {
    const parameters = JSON.parse(JSON.stringify(spec.schema))
    for (const [name, property] of Object.entries(parameters.properties)) {
      assert.equal(typeof property.type, 'string', `${spec.name}.${name} type`)
      assert.equal(typeof property.description, 'string', `${spec.name}.${name} description`)
      if (property.type === 'object') {
        assert.equal(property.additionalProperties, false)
        assert.equal(typeof property.properties, 'object')
      }
    }
    assert.ok(Array.isArray(parameters.required))
    for (const required of parameters.required) assert.ok(parameters.properties[required], `${spec.name} required ${required}`)
  }
  assert.equal(typeof approvalLib.handleApprovalDecision, 'function')
  assert.equal(typeof approvalLib.renderApprovalDecision, 'function')
})

console.log(`\n${passed}/${passed + failures.length} split checks passed`)
if (failures.length > 0) {
  for (const { name, error } of failures) console.error('\nFAIL', name, '\n', error)
  process.exit(1)
}
