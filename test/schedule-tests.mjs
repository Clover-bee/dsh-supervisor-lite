// Supervisor schedule tool tests. Uses an in-process fake of the official
// Host ctx.schedule service; the real DSH Schedule runtime is covered by the
// separate isolated timing smoke.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-supervisor-schedule-test-'))
process.env.DSH_HOME = path.join(tempRoot, 'dsh-home')
process.env.DSH_PROFILE = 'schedule-test-profile'
process.env.DSH_PROFILE_DIR = path.join(tempRoot, 'profile')
process.env.DSH_SUPERVISOR_TOOLSET = 'split'

const store = await import('../lib/store.js')
const schedule = await import('../lib/schedule-tool.js')
const preset = await import('../preset.js')
const toolset = await import('../lib/toolset.js')

const SUPERVISOR_ID = 'session-schedule-supervisor'
const OTHER_ID = 'session-schedule-other'
const FIXED_NOW = Date.parse('2026-12-30T00:00:00.000Z')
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

function resetState(overrides = {}) {
  const state = store.defaultState()
  state.supervisor = { sessionId: SUPERVISOR_ID, title: '主管' }
  state.supervisorAuthority = 'full'
  Object.assign(state, overrides)
  store.saveState(state)
}

function trackOwned(id, supervisorId = SUPERVISOR_ID) {
  const state = store.loadState()
  if (!Array.isArray(state.scheduleTasks)) state.scheduleTasks = []
  state.scheduleTasks.push({ id, supervisorId, createdAt: FIXED_NOW })
  store.saveState(state)
}

function makeFakeService({ file = null, now = FIXED_NOW } = {}) {
  let clock = now
  let seq = 0
  const tasks = new Map()
  const calls = []
  if (file && fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    seq = saved.seq ?? 0
    for (const task of saved.tasks ?? []) tasks.set(task.id, task)
  }
  const save = () => {
    if (file) fs.writeFileSync(file, JSON.stringify({ seq, tasks: [...tasks.values()] }, null, 2), 'utf8')
  }
  const view = record => structuredClone(record)
  const offset = zone => zone === 'Asia/Shanghai' ? '+08:00' : (zone === 'UTC' ? '+00:00' : '+00:00')
  const rruleStart = rrule => {
    const line = String(rrule).split('\n').find(item => item.startsWith('DTSTART'))
    const match = /^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(line ?? '')
    if (!match) throw new Error(`fake service could not parse DTSTART in ${rrule}`)
    const [, zoneName, year, month, day, hour, minute, second] = match
    const stamp = `${year}-${month}-${day}T${hour}:${minute}:${second}`
    return new Date(zoneName ? `${stamp}${offset(zoneName)}` : `${stamp}Z`).toISOString()
  }
  const scheduledAt = timing => {
    if (timing.kind === 'after') return new Date(clock + timing.after_seconds * 1000).toISOString()
    if (timing.kind === 'every') return new Date(clock + timing.every_seconds * 1000).toISOString()
    if (timing.kind === 'at') {
      if (typeof timing.at === 'string') return new Date(timing.at).toISOString()
      const time = timing.at.time.length === 5 ? `${timing.at.time}:00` : timing.at.time
      return new Date(`${timing.at.date}T${time}${offset(timing.at.time_zone)}`).toISOString()
    }
    if (timing.kind === 'rrule') return rruleStart(timing.rrule)
    return new Date(clock + 24 * 60 * 60 * 1000).toISOString()
  }
  const applyTiming = (record, timing) => {
    for (const key of ['afterSeconds', 'everySeconds', 'time', 'timeZone', 'rrule']) delete record[key]
    record.kind = timing.kind
    if (timing.kind === 'after') record.afterSeconds = timing.after_seconds
    else if (timing.kind === 'every') record.everySeconds = timing.every_seconds
    else if (timing.kind === 'daily') {
      record.time = timing.daily.time
      record.timeZone = timing.daily.time_zone
    }
    else if (timing.kind === 'rrule') record.rrule = timing.rrule
    record.scheduledAt = scheduledAt(timing)
  }
  return {
    calls,
    tasks,
    setClock(ms) { clock = ms },
    seed(partial = {}) {
      const id = partial.id ?? `schedule-seed-${++seq}`
      const record = {
        id, title: 'Seeded task', prompt: 'Seeded prompt', kind: 'after', afterSeconds: 60,
        scheduledAt: new Date(clock + 60_000).toISOString(),
        target: { kind: 'session', sessionId: SUPERVISOR_ID },
        involvedSessionIds: [SUPERVISOR_ID], status: 'active',
        createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
        ...structuredClone(partial),
      }
      tasks.set(id, record)
      save()
      return view(record)
    },
    async create(request, actorSessionId) {
      calls.push({ op: 'create', request: structuredClone(request), actorSessionId })
      const id = `schedule-${++seq}`
      const record = {
        id, title: request.title, prompt: request.prompt, target: structuredClone(request.target),
        involvedSessionIds: [...new Set([actorSessionId, request.target?.sessionId].filter(Boolean))],
        status: 'active', createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
      }
      applyTiming(record, request.timing)
      tasks.set(id, record)
      save()
      return view(record)
    },
    async list({ limit = 100, offset = 0 } = {}) {
      const all = [...tasks.values()]
      return {
        items: all.slice(offset, offset + limit).map(view),
        shown: Math.min(limit, Math.max(0, all.length - offset)),
        total: all.length, limit, offset,
      }
    },
    async view({ id }) {
      const record = tasks.get(id)
      return record ? view(record) : { id, code: 'schedule_not_found' }
    },
    async edit(request, actorSessionId) {
      calls.push({ op: 'edit', request: structuredClone(request), actorSessionId })
      const current = tasks.get(request.id)
      if (!current) return { id: request.id, code: 'schedule_not_found' }
      if (request.expectedUpdatedAt !== undefined
        && request.expectedUpdatedAt !== (current.updatedAt ?? null)) {
        return { id: request.id, code: 'schedule_conflict' }
      }
      if (request.action === 'delete') {
        tasks.delete(request.id)
        save()
        return { id: request.id, deleted: true }
      }
      const next = structuredClone(current)
      const patch = request.patch
      if (patch.title !== undefined) next.title = patch.title
      if (patch.prompt !== undefined) next.prompt = patch.prompt
      if (patch.timing !== undefined) {
        applyTiming(next, patch.timing)
        if (current.status === 'ended') next.status = 'active'
      }
      if (patch.active === false) next.status = 'paused'
      if (patch.active === true) {
        next.status = 'active'
        if (Date.parse(next.scheduledAt) <= clock) next.scheduledAt = new Date(clock + 60_000).toISOString()
      }
      next.updatedAt = new Date(Math.max(clock, Date.parse(current.updatedAt ?? 0) + 1)).toISOString()
      tasks.set(request.id, next)
      save()
      return view(next)
    },
  }
}

function makeUserQuestions(respond) {
  const calls = []
  return {
    calls,
    async ask(request) {
      calls.push(request)
      return typeof respond === 'function'
        ? respond(request)
        : { answers: [{ id: 'supervisor-confirm', selected: ['确认执行'] }] }
    },
  }
}

const ctxFor = (service, userQuestions = makeUserQuestions()) => ({
  get: name => name === 'schedule' ? service : undefined,
  userQuestions,
})
const supervisorExec = { agent: { id: SUPERVISOR_ID }, signal: new AbortController().signal }
const otherExec = { agent: { id: OTHER_ID }, signal: new AbortController().signal }
async function invoke(service, args, exec = supervisorExec, ctx = ctxFor(service)) {
  return schedule.handleSupervisorSchedule(ctx, args, exec, { schedule: service, now: FIXED_NOW })
}
async function rejectsWith(service, args, pattern, exec = supervisorExec) {
  let error
  try { await invoke(service, args, exec) } catch (caught) { error = caught }
  assert.ok(error, `expected rejection for ${JSON.stringify(args)}`)
  assert.match(error.message, pattern)
  return error
}

await check('schedule arguments enforce action-specific fields and timing limits', async () => {
  resetState()
  const service = makeFakeService()
  const base = { action: 'create', title: 'Check', prompt: 'Do it', after_seconds: 5 }
  await rejectsWith(service, null, /arguments must be an object/)
  await rejectsWith(service, [], /arguments must be an object/)
  await rejectsWith(service, {}, /action is required/)
  await rejectsWith(service, { action: 'Dance' }, /action must be one of/)
  await rejectsWith(service, { ...base, extra: 1 }, /unsupported field: extra/)
  await rejectsWith(service, { ...base, id: 'schedule-x' }, /id is not accepted for supervisor_schedule create/)
  await rejectsWith(service, { ...base, active: true }, /active is not accepted for supervisor_schedule create/)
  await rejectsWith(service, { ...base, confirm: 'false' }, /confirm must be a boolean \(default true\)/)
  await rejectsWith(service, { action: 'list', confirm: true }, /confirm is not accepted for supervisor_schedule list/)
  await rejectsWith(service, { ...base, title: '' }, /title must not be empty/)
  await rejectsWith(service, { ...base, title: 'x'.repeat(121) }, /title is too long \(maximum 120 characters; received 121, over by 1; remove at least 1\)/)
  await rejectsWith(service, { ...base, prompt: '   ' }, /prompt must not be empty/)
  await rejectsWith(service, { ...base, prompt: 'x'.repeat(2001) }, /prompt is too long \(maximum 2000 characters; received 2001, over by 1; remove at least 1\)/)
  const { after_seconds: _drop, ...noTiming } = base
  await rejectsWith(service, noTiming, /create needs exactly one of after_seconds, at, every_seconds, or daily/)
  await rejectsWith(service, { ...base, at: '2026-12-31T00:00:00Z' }, /exactly one timing field/)
  await rejectsWith(service, { ...base, after_seconds: 0 }, /after_seconds must be an integer >= 1/)
  await rejectsWith(service, { ...base, after_seconds: 1.5 }, /after_seconds must be an integer >= 1/)
  await rejectsWith(service, { ...noTiming, every_seconds: 59 }, /every_seconds must be an integer >= 60/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60.5 }, /every_seconds must be an integer >= 60/)
  await rejectsWith(service, { ...noTiming, every_seconds: 90 }, /every_seconds must be a multiple of 60/)
  await rejectsWith(service, { ...noTiming, count: 5 }, /create needs exactly one of after_seconds, at, every_seconds, or daily/)
  await rejectsWith(service, { action: 'update', id: 'schedule-x', title: 'x', count: 5 }, /count\/until require every_seconds or daily/)
  await rejectsWith(service, { ...base, count: 5 }, /count\/until are only accepted with every_seconds or daily/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, count: 0 }, /count must be an integer from 1 to 1000/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, count: 1001 }, /count must be an integer from 1 to 1000/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, count: 2, until: '2027-01-01T00:00:00Z' }, /use either count or until, not both/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, until: '2027-01-01T00:00' }, /until with every_seconds must include Z or a numeric offset/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, until: '2026-12-29T00:00:00Z' }, /until must not precede the first occurrence/)
  await rejectsWith(service, { ...base, time_zone: 'Asia/Shanghai' }, /omit time_zone with after_seconds or every_seconds/)
  await rejectsWith(service, { ...noTiming, every_seconds: 60, time_zone: 'UTC' }, /omit time_zone with after_seconds or every_seconds/)
  await rejectsWith(service, { ...noTiming, daily: '9am' }, /daily must be HH:mm or HH:mm:ss in time_zone/)
  await rejectsWith(service, { ...noTiming, daily: '09:30:00.5' }, /daily must be HH:mm or HH:mm:ss in time_zone/)
  await rejectsWith(service, { ...noTiming, at: 'tomorrow' }, /at must use YYYY-MM-DDTHH:mm/)
  await rejectsWith(service, { ...noTiming, at: '2026-12-31T01:00:00Z', time_zone: 'UTC' }, /omit time_zone when at includes Z or a numeric offset/)
  await rejectsWith(service, { ...base, time_zone: '' }, /time_zone must not be empty/)
  await rejectsWith(service, { action: 'view' }, /id is required for view/)
  await rejectsWith(service, { action: 'view', id: '' }, /id must not be empty/)
  await rejectsWith(service, { action: 'view', id: 'x', title: 'no' }, /title is not accepted for supervisor_schedule view/)
  await rejectsWith(service, { action: 'list', title: 'no' }, /title is not accepted for supervisor_schedule list/)
  await rejectsWith(service, { action: 'update', id: 'schedule-x' }, /update needs at least one of title, prompt, timing fields, or active/)
  await rejectsWith(service, { action: 'update', id: 'schedule-x', time_zone: 'UTC' }, /time_zone requires a timing field/)
  await rejectsWith(service, { action: 'update', id: 'schedule-x', active: 'yes' }, /active must be a boolean/)
  assert.equal(service.calls.length, 0, 'invalid calls must not reach the schedule service')
})

await check('schedule writes require a confirmation card by default and confirm:false bypasses only after explicit choice', async () => {
  resetState()
  const service = makeFakeService()
  const declined = makeUserQuestions(() => ({
    answers: [{ id: 'supervisor-confirm', selected: ['退回修改'], custom: '改一下标题' }],
  }))
  const refused = await invoke(service, {
    action: 'create', title: 'Card title', prompt: 'Card body', after_seconds: 10,
  }, supervisorExec, ctxFor(service, declined))
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 'needs_revision')
  assert.equal(refused.feedback, '改一下标题')
  assert.equal(service.calls.length, 0)
  assert.equal(declined.calls.length, 1)
  assert.match(declined.calls[0].questions[0].question, /请确认创建定时任务/)
  assert.match(declined.calls[0].questions[0].question, /Card title/)
  assert.match(declined.calls[0].questions[0].question, /Card body/)
  assert.match(schedule.renderSupervisorSchedule(refused), /was not executed: 改一下标题/)

  const noAsk = makeUserQuestions()
  const created = await invoke(service, {
    action: 'create', title: 'Direct create', prompt: 'Body', after_seconds: 10, confirm: false,
  }, supervisorExec, ctxFor(service, noAsk))
  assert.equal(created.ok, true)
  assert.equal(created.status, 'executed')
  assert.equal(noAsk.calls.length, 0)
  assert.equal(service.calls.filter(call => call.op === 'create').length, 1)

  const approved = makeUserQuestions()
  const update = await invoke(service, {
    action: 'update', id: created.task.id, title: 'Card rename', count: 2,
    every_seconds: 60,
  }, supervisorExec, ctxFor(service, approved))
  assert.equal(update.ok, true)
  assert.equal(update.status, 'approved_and_executed')
  assert.equal(approved.calls.length, 1)
  assert.match(approved.calls[0].questions[0].question, /请确认修改定时任务/)
  assert.match(approved.calls[0].questions[0].question, /Card rename/)
  assert.match(approved.calls[0].questions[0].question, /count=2/)

  const cancel = await invoke(service, {
    action: 'cancel', id: created.task.id,
  }, supervisorExec, ctxFor(service, approved))
  assert.equal(cancel.ok, true)
  assert.equal(cancel.status, 'approved_and_executed')
  assert.equal(approved.calls.length, 2)
  assert.match(approved.calls[1].questions[0].question, /请确认取消定时任务/)
  assert.match(schedule.renderSupervisorSchedule(cancel), /Future occurrences stopped/)

  const keep = await invoke(service, {
    action: 'create', title: 'Keep for unavailable', prompt: 'Body', after_seconds: 10, confirm: false,
  }, supervisorExec, ctxFor(service))
  const unavailable = await invoke(service, {
    action: 'cancel', id: keep.task.id,
  }, supervisorExec, ctxFor(service, {}))
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.status, 'confirmation-unavailable')
  assert.equal(service.tasks.has(keep.task.id), true)
  assert.match(schedule.renderSupervisorSchedule(unavailable), /confirmation card could not be displayed/)
})

await check('create forwards all timing kinds to the supervisor session', async () => {
  resetState()
  const service = makeFakeService()
  const cases = [
    { args: { action: 'create', title: 'One shot', prompt: 'Start now', after_seconds: 30 }, timing: { kind: 'after', after_seconds: 30 } },
    { args: { action: 'create', title: 'Absolute', prompt: 'Run later', at: '2026-12-31T01:00:00Z' }, timing: { kind: 'at', at: '2026-12-31T01:00:00Z' } },
    { args: { action: 'create', title: 'Local', prompt: 'Run local', at: '2026-12-31T09:00', time_zone: 'Asia/Shanghai' }, timing: { kind: 'at', at: { date: '2026-12-31', time: '09:00:00', time_zone: 'Asia/Shanghai' } } },
    { args: { action: 'create', title: 'Interval', prompt: 'Check now', every_seconds: 3600 }, timing: { kind: 'rrule', rrule: 'DTSTART:20261230T010000Z\nRRULE:FREQ=MINUTELY;INTERVAL=60;COUNT=100' } },
    { args: { action: 'create', title: 'Daily', prompt: 'Review daily', daily: '09:30', time_zone: 'Asia/Shanghai' }, timing: { kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261230T093000\nRRULE:FREQ=DAILY;COUNT=100' } },
  ]
  for (const item of cases) {
    const result = await invoke(service, item.args)
    assert.equal(result.ok, true)
    const sent = service.calls.at(-1)
    assert.equal(sent.op, 'create')
    assert.equal(sent.actorSessionId, SUPERVISOR_ID)
    assert.deepEqual(sent.request.target, { kind: 'session', sessionId: SUPERVISOR_ID })
    assert.deepEqual(sent.request.timing, item.timing)
    assert.equal(sent.request.title, item.args.title)
    assert.equal(sent.request.prompt, item.args.prompt)
    assert.equal(result.task.status, 'active')
  }
  const atResult = await schedule.handleSupervisorSchedule(ctxFor(service), {
    action: 'create', title: 'Display time', prompt: 'Display time', at: '2026-12-31T01:00:00Z',
  }, supervisorExec, { schedule: service, now: FIXED_NOW })
  assert.equal(atResult.task.scheduledAtLocal, '2026-12-31T09:00:00+08:00')
  assert.equal(atResult.task.displayTimeZone, 'Asia/Shanghai')
  assert.ok(schedule.renderSupervisorSchedule(atResult).includes('next=2026-12-31T09:00:00+08:00 (Asia/Shanghai)'))
})

await check('repeating tasks are encoded as bounded official RRULEs with count or until', async () => {
  resetState()
  const service = makeFakeService()
  const counted = await invoke(service, {
    action: 'create', title: 'Count', prompt: 'Body', every_seconds: 60, count: 2,
  })
  assert.equal(counted.task.kind, 'rrule')
  assert.equal(service.calls.at(-1).request.timing.rrule, 'DTSTART:20261230T000100Z\nRRULE:FREQ=MINUTELY;INTERVAL=1;COUNT=2')
  assert.equal(store.loadState().scheduleTasks.find(entry => entry.id === counted.task.id).timingKey, 'repeat:every:60:count:2')
  assert.match(schedule.renderSupervisorSchedule(counted), /rrule=FREQ=MINUTELY;INTERVAL=1;COUNT=2/)

  const until = await invoke(service, {
    action: 'create', title: 'Until', prompt: 'Body', every_seconds: 120, until: '2026-12-30T01:00:00Z',
  })
  assert.equal(service.calls.at(-1).request.timing.rrule, 'DTSTART:20261230T000200Z\nRRULE:FREQ=MINUTELY;INTERVAL=2;UNTIL=20261230T010000Z')
  assert.equal(until.task.kind, 'rrule')

  await invoke(service, {
    action: 'create', title: 'Daily until', prompt: 'Body', daily: '09:30', time_zone: 'Asia/Shanghai', until: '2026-12-31T09:30',
  })
  assert.equal(service.calls.at(-1).request.timing.rrule, 'DTSTART;TZID=Asia/Shanghai:20261230T093000\nRRULE:FREQ=DAILY;UNTIL=20261231T013000Z')

  await invoke(service, {
    action: 'update', id: counted.task.id, every_seconds: 60, count: 3,
  })
  assert.match(service.calls.at(-1).request.patch.timing.rrule, /COUNT=3$/)
  assert.equal(store.loadState().scheduleTasks.find(entry => entry.id === counted.task.id).timingKey, 'repeat:every:60:count:3')
  const again = await invoke(service, {
    action: 'create', title: 'Count', prompt: 'Body', every_seconds: 60, count: 3,
  })
  assert.equal(again.task.id, counted.task.id)
  assert.equal(again.deduplicated, true)
})

await check('list and view expose only plugin-created tasks targeting this supervisor', async () => {
  resetState()
  const service = makeFakeService()
  const own = service.seed({ id: 'schedule-own', title: 'Own task', prompt: 'Own instruction' })
  trackOwned(own.id)
  const external = service.seed({ id: 'schedule-external', title: 'External same target', prompt: 'EXTERNAL' })
  service.seed({ id: 'schedule-foreign', title: 'Foreign secret', prompt: 'FOREIGN SECRET', target: { kind: 'session', sessionId: OTHER_ID }, involvedSessionIds: [OTHER_ID] })
  const listed = await invoke(service, { action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 1)
  assert.deepEqual(listed.tasks.map(item => item.id), [own.id])
  const listText = schedule.renderSupervisorSchedule(listed)
  assert.ok(listText.includes('[schedule-own]'))
  assert.equal(listText.includes('FOREIGN'), false)
  assert.equal(listText.includes('External same target'), false)
  const viewed = await invoke(service, { action: 'view', id: own.id })
  assert.equal(viewed.ok, true)
  assert.equal(viewed.task.prompt, 'Own instruction')
  assert.ok(schedule.renderSupervisorSchedule(viewed).includes('Prompt: Own instruction'))
  await rejectsWith(service, { action: 'view', id: 'schedule-foreign' }, /was not found for this supervisor/)
  await rejectsWith(service, { action: 'view', id: external.id }, /was not found for this supervisor/)
})

await check('update changes fields and timing and uses optimistic concurrency', async () => {
  resetState()
  const service = makeFakeService()
  const created = await invoke(service, {
    action: 'create', title: 'Original', prompt: 'Original prompt', after_seconds: 120,
  })
  const id = created.task.id
  const before = service.tasks.get(id).updatedAt
  const updated = await invoke(service, { action: 'update', id, title: 'Renamed', prompt: 'New prompt' })
  assert.equal(updated.ok, true)
  assert.equal(updated.task.title, 'Renamed')
  assert.equal(updated.task.prompt, undefined, 'update receipt does not echo the full prompt')
  assert.equal(service.calls.at(-1).request.expectedUpdatedAt, before)
  assert.equal(service.tasks.get(id).prompt, 'New prompt')
  await invoke(service, { action: 'update', id, every_seconds: 300, count: 5 })
  const current = service.tasks.get(id)
  assert.equal(current.kind, 'rrule')
  assert.match(current.rrule, /FREQ=MINUTELY;INTERVAL=5;COUNT=5$/)
  assert.equal(current.everySeconds, undefined)
  await invoke(service, { action: 'update', id, active: false })
  assert.equal(service.tasks.get(id).status, 'paused')
  await invoke(service, { action: 'update', id, active: true })
  assert.equal(service.tasks.get(id).status, 'active')
  const viewed = await invoke(service, { action: 'view', id })
  assert.equal(viewed.task.prompt, 'New prompt')
})

await check('concurrent updates conflict instead of silently overwriting', async () => {
  resetState()
  const service = makeFakeService()
  const created = await invoke(service, {
    action: 'create', title: 'Race', prompt: 'Race prompt', after_seconds: 300,
  })
  const id = created.task.id
  const results = await Promise.allSettled([
    invoke(service, { action: 'update', id, title: 'First' }),
    invoke(service, { action: 'update', id, title: 'Second' }),
  ])
  const fulfilled = results.filter(item => item.status === 'fulfilled')
  const rejected = results.filter(item => item.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].reason.message, /changed concurrently/)
  assert.ok(['First', 'Second'].includes(service.tasks.get(id).title))
})

await check('create reuses an identical active task and serializes concurrent duplicate or capped creates', async () => {
  resetState()
  const service = makeFakeService()
  const request = { action: 'create', title: 'Once only', prompt: 'Same instruction', after_seconds: 120 }
  const [first, second] = await Promise.allSettled([invoke(service, request), invoke(service, request)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.status, 'fulfilled')
  assert.equal(first.value.task.id, second.value.task.id)
  assert.equal(service.tasks.size, 1)
  assert.equal(service.calls.filter(call => call.op === 'create').length, 1)
  assert.equal([first.value.deduplicated, second.value.deduplicated].filter(Boolean).length, 1)
  const duplicate = await invoke(service, request)
  assert.equal(duplicate.task.id, first.value.task.id)
  assert.equal(duplicate.deduplicated, true)
  assert.match(schedule.renderSupervisorSchedule(duplicate), /already exists; no duplicate created/)

  const localAt = { action: 'create', title: 'Local once', prompt: 'Local instruction', at: '2026-12-31T09:00', time_zone: 'Asia/Shanghai' }
  const localFirst = await invoke(service, localAt)
  const localAgain = await invoke(service, localAt)
  assert.equal(localAgain.task.id, localFirst.task.id)
  assert.equal(localAgain.deduplicated, true)

  const paused = service.tasks.get(localFirst.task.id)
  paused.status = 'paused'
  service.tasks.set(paused.id, paused)
  const newAfterPause = await invoke(service, localAt)
  assert.notEqual(newAfterPause.task.id, localFirst.task.id)
  assert.equal(newAfterPause.deduplicated, undefined)

  resetState()
  const capped = makeFakeService()
  for (let index = 0; index < 19; index++) {
    const seeded = capped.seed({ id: `schedule-fill-${index}`, title: `Fill ${index}`, afterSeconds: 600 })
    trackOwned(seeded.id)
  }
  const races = await Promise.allSettled([
    invoke(capped, { action: 'create', title: 'Race A', prompt: 'A', after_seconds: 60 }),
    invoke(capped, { action: 'create', title: 'Race B', prompt: 'B', after_seconds: 60 }),
  ])
  assert.equal(races.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(races.filter(item => item.status === 'rejected').length, 1)
  assert.match(races.find(item => item.status === 'rejected').reason.message, /already has 20 scheduled tasks \(max 20\)/)
  assert.equal(capped.tasks.size, 20)
})

await check('cancel deletes own tasks including ended ones and reports misses', async () => {
  resetState()
  const service = makeFakeService()
  const created = await invoke(service, {
    action: 'create', title: 'Cancel me', prompt: 'Cancel me', after_seconds: 60,
  })
  const later = service.seed({ id: 'schedule-ended', title: 'Ended task', status: 'ended', kind: 'at', scheduledAt: new Date(FIXED_NOW - 60_000).toISOString() })
  trackOwned(later.id)
  const cancelled = await invoke(service, { action: 'cancel', id: created.task.id })
  assert.equal(cancelled.ok, true)
  assert.equal(service.tasks.has(created.task.id), false)
  assert.ok(schedule.renderSupervisorSchedule(cancelled).includes('already delivered messages may still run'))
  const ended = await invoke(service, { action: 'cancel', id: later.id })
  assert.equal(ended.ok, true)
  assert.equal(service.tasks.has(later.id), false)
  await rejectsWith(service, { action: 'cancel', id: later.id }, /was not found for this supervisor/)
})

await check('readonly mode allows list/view but rejects mutations', async () => {
  resetState({ supervisorAuthority: 'readonly' })
  const service = makeFakeService()
  const own = service.seed({ id: 'schedule-ro', title: 'Read only' })
  trackOwned(own.id)
  const listed = await invoke(service, { action: 'list' })
  assert.equal(listed.ok, true)
  const viewed = await invoke(service, { action: 'view', id: own.id })
  assert.equal(viewed.ok, true)
  await rejectsWith(service, { action: 'create', title: 'No', prompt: 'No', after_seconds: 5 }, /read-only advisor mode/)
  await rejectsWith(service, { action: 'update', id: own.id, title: 'No' }, /read-only advisor mode/)
  await rejectsWith(service, { action: 'cancel', id: own.id }, /read-only advisor mode/)
  assert.equal(service.calls.length, 0)
})

await check('non-supervisor callers and missing schedule service fail closed', async () => {
  resetState()
  const service = makeFakeService()
  await rejectsWith(service, { action: 'list' }, /Only the supervisor session may execute supervisor_schedule/, otherExec)
  let error
  try {
    await schedule.handleSupervisorSchedule({ get: () => undefined }, { action: 'list' }, supervisorExec)
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.match(error.message, /schedule service/)
})

await check('at most 20 own tasks are stored; foreign tasks do not consume slots', async () => {
  resetState()
  const service = makeFakeService()
  for (let index = 0; index < 20; index++) {
    const seeded = service.seed({ id: `schedule-own-${index}`, title: `Task ${index}` })
    trackOwned(seeded.id)
  }
  for (let index = 0; index < 5; index++) {
    service.seed({ id: `schedule-foreign-${index}`, target: { kind: 'session', sessionId: OTHER_ID } })
  }
  service.seed({ id: 'schedule-external-same-target', title: 'External target', target: { kind: 'session', sessionId: SUPERVISOR_ID } })
  await rejectsWith(service, { action: 'create', title: 'Overflow', prompt: 'No slot', after_seconds: 5 }, /already has 20 scheduled tasks \(max 20\)/)
  await invoke(service, { action: 'cancel', id: 'schedule-own-0' })
  const created = await invoke(service, { action: 'create', title: 'Fits', prompt: 'Now fits', after_seconds: 5 })
  assert.equal(created.ok, true)
  const listed = await invoke(service, { action: 'list' })
  assert.equal(listed.total, 20)
  assert.ok(listed.tasks.every(item => item.id !== 'schedule-foreign-0'))
})

await check('persisted service tasks remain visible after a service reload', async () => {
  resetState()
  const file = path.join(tempRoot, 'schedule-store.json')
  const first = makeFakeService({ file })
  const created = await invoke(first, {
    action: 'create', title: 'Durable task', prompt: 'Survives reload', every_seconds: 120,
  })
  const reloaded = makeFakeService({ file })
  assert.notEqual(reloaded, first)
  const listed = await invoke(reloaded, { action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 1)
  assert.equal(listed.tasks[0].id, created.task.id)
  const viewed = await invoke(reloaded, { action: 'view', id: created.task.id })
  assert.equal(viewed.task.prompt, 'Survives reload')
  assert.match(viewed.task.rrule, /FREQ=MINUTELY;INTERVAL=2;COUNT=100$/)
})

await check('schedule tool is registered in split and legacy and uses the live service', async () => {
  resetState()
  const service = makeFakeService()
  service.seed({ id: 'schedule-preset', title: 'Preset test' })
  trackOwned('schedule-preset')
  const previous = process.env.DSH_SUPERVISOR_TOOLSET
  try {
    for (const mode of ['split', 'legacy']) {
      process.env.DSH_SUPERVISOR_TOOLSET = mode
      const tools = []
      const sections = []
      const ctx = {
        effect(fn) { return fn() },
        systemPrompt: { section(section) { sections.push(section); return () => {} } },
        tools: { register(tool) { tools.push(tool); return () => {} }, restrict() { return () => {} } },
        userQuestions: {}, sessionController: {}, workspaceRegistry: {}, permissionPresets: {},
        get: name => name === 'schedule' ? service : undefined,
      }
      preset.apply(ctx)
      const registered = tools.find(item => item.name === 'supervisor_schedule')
      assert.ok(registered, `${mode} should register supervisor_schedule`)
      assert.equal(registered.parameters.required[0], 'action')
      assert.equal(registered.parameters.additionalProperties, false)
      assert.equal(Object.keys(registered.parameters.properties).length, 13)
      const result = await registered.execute({ action: 'list' }, supervisorExec)
      assert.equal(result.ok, true)
      assert.equal(result.total, 1)
      assert.ok(schedule.renderSupervisorSchedule(result).includes('schedule-preset'))
    }
    assert.ok(toolset.LEGACY_TOOL_NAMES.includes('supervisor_schedule'))
    assert.ok(toolset.NATIVE_ALLOW_NAMES.includes('supervisor_schedule'))
  } finally {
    if (previous === undefined) delete process.env.DSH_SUPERVISOR_TOOLSET
    else process.env.DSH_SUPERVISOR_TOOLSET = previous
  }
})

console.log(`\n${passed}/${passed + failures.length} schedule checks passed`)
try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
if (failures.length) {
  for (const failure of failures) console.error(failure.error)
  process.exit(1)
}
