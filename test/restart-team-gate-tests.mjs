// The Team gate must not call listTasks on Team-disabled agents.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as gateModule from '../lib/restart-gate.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-'))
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

function makeScenario(options = {}) {
  const dir = path.join(root, `case-${checks}-${Math.random().toString(36).slice(2, 8)}`)
  const profileDir = path.join(dir, 'profile')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  const team = options.team ?? { kind: 'disabled' }
  const calls = { isEnabled: [], listTasks: [] }
  const baseAgents = () => [
    { id: 'sup', status: 'running', inbox: { nextTurn: [], nextStep: [] } },
    { id: 'w1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
    { id: 'w2', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
  ]
  const agents = options.agents ? options.agents(baseAgents()) : baseAgents()
  const sessions = agents.map(agent => ({ id: agent.id }))
  const states = Object.fromEntries(agents.map(agent => [agent.id, {
    active: true,
    running: agent.id === 'sup' ? true : agent.status === 'running',
    queue: [],
    pendingInput: [],
  }]))
  const visible = agents.map(agent => ({
    sessionId: agent.id,
    running: agent.id === 'sup' ? true : agent.status === 'running',
  }))
  if (options.mutateWorld) options.mutateWorld({ agents, sessions, states, visible })

  function enabledFor(agent) {
    if (team.kind === 'disabled') return false
    if (team.kind === 'isEnabledThrows') {
      if (agent.id === team.agentId) throw new Error('isEnabled unavailable')
      return team.enabled?.[agent.id] === true
    }
    if (team.kind === 'unknownEnabled') {
      if (agent.id === team.agentId) return undefined
      return team.enabled?.[agent.id] === true
    }
    return team.enabled?.[agent.id] === true
  }

  const agentTeams = {
    isEnabled(agent) {
      calls.isEnabled.push(agent.id)
      return enabledFor(agent)
    },
    listTasks(agent) {
      calls.listTasks.push(agent.id)
      if (team.kind === 'listTasksThrows') throw new Error('listTasks unavailable')
      if (team.kind === 'disabled' || enabledFor(agent) !== true) {
        const error = new Error('enable Agent Teams for this Session before using the task board')
        error.code = 'TEAM_DISABLED'
        throw error
      }
      return team.tasks?.[agent.id] ?? []
    },
  }
  if (team.kind === 'missingIsEnabled') delete agentTeams.isEnabled
  if (team.kind === 'missingListTasks') delete agentTeams.listTasks

  const services = {
    agents: { list: () => agents },
    sessions: { list: () => sessions, flush: async () => true },
    sessionController: {
      list: async () => ({ items: visible }),
      state: async request => states[request.sessionId],
      resolveAgent: async sessionId => agents.find(agent => agent.id === sessionId),
      prompt: async () => {},
    },
    jobs: { list: async () => options.jobs ?? [] },
    schedule: { list: async () => ({ items: options.schedule ?? [], total: (options.schedule ?? []).length }) },
    agentTeams,
    pluginManager: { packageOperations: new Set(), installs: new Map() },
    profileContext: { dir: profileDir },
  }
  const ctx = { get(name) { return services[name] } }
  const gateOptions = {
    supervisorId: 'sup',
    getState: () => ({ supervisor: { sessionId: 'sup' }, supervisorAuthority: 'full' }),
    dir: stateDir,
    listPendingApprovals: () => options.pendingApprovals ?? [],
    samples: options.samples ?? 1,
    intervalMs: 0,
    sleep: async () => {},
  }
  return { ctx, gateOptions, calls, agents, states, visible, sessions }
}

await check('Team disabled for supervisor + multiple live ordinary sessions: full stable gate passes without listTasks', async () => {
  const s = makeScenario({ team: { kind: 'disabled' }, samples: 2 })
  const result = await gateModule.checkStableRestartGate(s.ctx, s.gateOptions)
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.equal(result.samplesChecked, 2)
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(s.calls.isEnabled, ['sup', 'w1', 'w2', 'sup', 'w1', 'w2'])
  assert.deepEqual(s.calls.listTasks, [], 'must never probe a Team-disabled task board')
})

await check('Team enabled with empty or terminal boards passes; disabled live sessions are skipped', async () => {
  const s = makeScenario({
    team: {
      kind: 'enabled',
      enabled: { sup: true, w1: true, w2: false },
      tasks: {
        sup: [{ status: 'completed' }, { status: 'deleted' }],
        w1: [],
        w2: [{ status: 'in_progress' }], // never read: w2 is Team-disabled
      },
    },
  })
  const result = await gateModule.checkRestartGate(s.ctx, s.gateOptions)
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.deepEqual(s.calls.isEnabled, ['sup', 'w1', 'w2'])
  assert.deepEqual(s.calls.listTasks, ['sup', 'w1'])
})

await check('Team enabled with pending/in_progress work blocks with team-task-active', async () => {
  for (const status of ['pending', 'in_progress']) {
    const s = makeScenario({
      team: { kind: 'enabled', enabled: { sup: false, w1: true, w2: false }, tasks: { w1: [{ status }] } },
    })
    const result = await gateModule.checkStableRestartGate(s.ctx, s.gateOptions)
    assert.equal(result.ok, false)
    assert.equal(result.samplesChecked, 1)
    assert.deepEqual(result.blockers, ['team-task-active'], `status=${status}`)
  }
  const unknown = makeScenario({
    team: { kind: 'enabled', enabled: { w1: true }, tasks: { w1: [{ status: 'mystery' }] } },
  })
  const result = await gateModule.checkRestartGate(unknown.ctx, unknown.gateOptions)
  assert.equal(result.ok, false)
  assert.ok(result.blockers.includes('team-task-status-unknown'))
})

await check('isEnabled exception or non-boolean result fails closed as team-tasks-unavailable', async () => {
  for (const team of [
    { kind: 'isEnabledThrows', agentId: 'w1' },
    { kind: 'unknownEnabled', agentId: 'w1', enabled: { sup: true } },
  ]) {
    const s = makeScenario({ team })
    const result = await gateModule.checkRestartGate(s.ctx, s.gateOptions)
    assert.equal(result.ok, false)
    assert.ok(result.blockers.includes('team-tasks-unavailable'), JSON.stringify(result.blockers))
    assert.equal(s.calls.listTasks.includes('w1'), false, 'must not fall through to listTasks when enabled state is unknown')
  }
  const missing = makeScenario({ team: { kind: 'missingIsEnabled' } })
  const result = await gateModule.checkRestartGate(missing.ctx, missing.gateOptions)
  assert.equal(result.ok, false)
  assert.ok(result.blockers.includes('team-tasks-unavailable'))
})

await check('listTasks exception or missing method fails closed as team-tasks-unavailable', async () => {
  const throwing = makeScenario({
    team: { kind: 'listTasksThrows', enabled: { sup: false, w1: true, w2: false } },
  })
  const result = await gateModule.checkRestartGate(throwing.ctx, throwing.gateOptions)
  assert.equal(result.ok, false)
  assert.ok(result.blockers.includes('team-tasks-unavailable'))
  assert.deepEqual(throwing.calls.listTasks, ['w1'])

  const missing = makeScenario({ team: { kind: 'missingListTasks' } })
  const missingResult = await gateModule.checkRestartGate(missing.ctx, missing.gateOptions)
  assert.equal(missingResult.ok, false)
  assert.ok(missingResult.blockers.includes('team-tasks-unavailable'))
})

await check('Team-disabled sessions do not mask real blockers; other gate branches still fail closed', async () => {
  const s = makeScenario({
    team: { kind: 'disabled' },
    jobs: [{ id: 'job-run', status: 'running' }],
    mutateWorld({ agents, states, visible }) {
      agents[2].status = 'running'
      states.w2.running = true
      visible[2].running = true
    },
  })
  const result = await gateModule.checkRestartGate(s.ctx, s.gateOptions)
  assert.equal(result.ok, false)
  assert.deepEqual(s.calls.listTasks, [])
  assert.ok(result.blockers.includes('agent-running'))
  assert.ok(result.blockers.includes('session-running'))
  assert.ok(result.blockers.includes('job-active'))
  assert.equal(result.blockers.includes('team-tasks-unavailable'), false, JSON.stringify(result.blockers))
  assert.equal(result.blockers.includes('team-task-active'), false)
})

fs.rmSync(root, { recursive: true, force: true })
console.log(`restart-team-gate-tests: ${checks} checks passed`)
