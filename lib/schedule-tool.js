/**
 * Supervisor-scoped scheduled work over DSH's Host-wide durable Schedule
 * service (ctx.schedule). The Host service owns persistence, timers, missed
 * occurrence catch-up, per-task execution admission and delivery. This wrapper
 * exposes only plugin-created tasks recorded in profile state whose target is
 * this supervisor's own Session, caps tracked tasks, deduplicates active
 * creates, and converts the friendly timing selectors to the service API.
 */
import { FieldValidationError, tooLongMessage } from './validation-errors.js'
import { loadState, saveState, withStateLock } from './store.js'
import { SCHEDULE_TOOL_NAME } from './toolset.js'

export const SCHEDULE_ACTIONS = Object.freeze(['create', 'list', 'view', 'update', 'cancel'])
export const DEFAULT_SCHEDULE_TIME_ZONE = 'Asia/Shanghai'
export const MAX_SCHEDULE_TASKS = 20
export const MAX_SCHEDULE_TITLE = 120
export const MAX_SCHEDULE_PROMPT = 2000
export const MAX_SCHEDULE_ID = 200
export const MIN_REPEAT_SECONDS = 60
export const MAX_SCHEDULE_COUNT = 1000
export const DEFAULT_SCHEDULE_COUNT = 100
const MAX_TIME_ZONE = 100
const TIMING_FIELDS = ['after_seconds', 'at', 'every_seconds', 'daily']
const ALL_FIELDS = new Set(['action', 'id', 'title', 'prompt', ...TIMING_FIELDS, 'time_zone', 'count', 'until', 'active', 'confirm'])
const ALLOWED_BY_ACTION = {
  list: new Set(['action']),
  view: new Set(['action', 'id']),
  cancel: new Set(['action', 'id', 'confirm']),
  create: new Set(['action', 'title', 'prompt', ...TIMING_FIELDS, 'time_zone', 'count', 'until', 'confirm']),
  update: new Set(['action', 'id', 'title', 'prompt', ...TIMING_FIELDS, 'time_zone', 'count', 'until', 'active', 'confirm']),
}
const KNOWN_SCHEDULE_ERROR_CODES = new Set([
  'invalid_prompt', 'invalid_rule', 'invalid_time_zone', 'not_future',
  'frequency_too_high', 'time_out_of_range', 'invalid_selector', 'subagent_session',
])
let scheduleMutationQueue = Promise.resolve()

function serializeScheduleMutation(work) {
  const run = scheduleMutationQueue.then(work, work)
  scheduleMutationQueue = run.then(() => {}, () => {})
  return run
}

const ACTION_FIELD_DESCRIPTION = 'Required; enum (case-insensitive).'
const ID_FIELD_DESCRIPTION = 'Optional except for view/update/cancel (then Required); non-empty <=200 chars; omit otherwise.'
const TITLE_FIELD_DESCRIPTION = 'Required create; Optional update (omit=keep); non-empty <=120 chars.'
const PROMPT_FIELD_DESCRIPTION = 'Required create; Optional update (omit=keep); non-empty <=2000 chars; delivered each time; no credentials.'
const AFTER_FIELD_DESCRIPTION = 'Optional one-shot delay: integer seconds >=1; omit if unused.'
const AT_FIELD_DESCRIPTION = 'Optional one-shot ISO time with Z/offset, or local with time_zone; must be future; omit if unused.'
const EVERY_FIELD_DESCRIPTION = 'Optional interval: integer seconds >=60 and divisible by 60; omit if unused.'
const DAILY_FIELD_DESCRIPTION = 'Optional daily wall time HH:mm[:ss] in time_zone; omit if unused.'
const TIME_ZONE_FIELD_DESCRIPTION = 'Optional IANA zone (default Asia/Shanghai); only with daily or offset-less at; omit otherwise.'
const COUNT_FIELD_DESCRIPTION = `Optional repeat bound: integer 1-${MAX_SCHEDULE_COUNT}; default ${DEFAULT_SCHEDULE_COUNT}; not with until; only with every_seconds or daily.`
const UNTIL_FIELD_DESCRIPTION = 'Optional repeat bound: ISO with Z/offset (daily may use its time_zone); not with count; only with repeats; must not precede first occurrence.'
const ACTIVE_FIELD_DESCRIPTION = 'Optional update-only; true resumes, false pauses; omit=keep.'
const CONFIRM_FIELD_DESCRIPTION = 'Optional for create/update/cancel; default true confirmation card; false only if clearly authorized/routine; omit for list/view.'

export const SCHEDULE_TOOL_SPEC = Object.freeze({
  name: SCHEDULE_TOOL_NAME,
  description: 'Manage this supervisor\'s durable DSH scheduled tasks. Due tasks arrive as messages that can start a supervisor turn; no permissions; approval/read-only rules still apply. Only plugin-created tasks targeting this supervisor are visible (max 20 incl. ended; cancel frees a slot). Identical active title+prompt+timing is reused, not duplicated; create calls are serialized. DSH must be running: tasks survive restart; due tasks deliver on restart (recurring: latest missed only); crashes may duplicate delivery. list/view are read-only. create/update/cancel show a confirmation card by default; confirm:false only when clearly authorized/routine; they need full mode and explicit user request. create=exactly one timing field; update=id plus at least one field; timing replaces the rule. Repeating every_seconds/daily are stored as bounded official RRULE: every_seconds must be a multiple of 60; daily is HH:mm[:ss]; choose count (1-1000, default 100) or until (not both). Omit unused fields. Times are local ISO with offset (rule zone, else Asia/Shanghai).',
  schema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
      action: { type: 'string', enum: SCHEDULE_ACTIONS, description: ACTION_FIELD_DESCRIPTION },
      id: { type: 'string', description: ID_FIELD_DESCRIPTION },
      title: { type: 'string', description: TITLE_FIELD_DESCRIPTION },
      prompt: { type: 'string', description: PROMPT_FIELD_DESCRIPTION },
      after_seconds: { type: 'integer', minimum: 1, description: AFTER_FIELD_DESCRIPTION },
      at: { type: 'string', description: AT_FIELD_DESCRIPTION },
      every_seconds: { type: 'integer', minimum: MIN_REPEAT_SECONDS, description: EVERY_FIELD_DESCRIPTION },
      daily: { type: 'string', description: DAILY_FIELD_DESCRIPTION },
      time_zone: { type: 'string', description: TIME_ZONE_FIELD_DESCRIPTION },
      count: { type: 'integer', minimum: 1, maximum: MAX_SCHEDULE_COUNT, description: COUNT_FIELD_DESCRIPTION },
      until: { type: 'string', description: UNTIL_FIELD_DESCRIPTION },
      active: { type: 'boolean', description: ACTIVE_FIELD_DESCRIPTION },
      confirm: { type: 'boolean', description: CONFIRM_FIELD_DESCRIPTION },
    }),
    required: ['action'],
  }),
})

function fail(message) {
  throw new FieldValidationError(message)
}

function requiredText(value, field, max, action) {
  if (value === undefined) fail(`${field} is required for ${action}`)
  return nonEmptyText(value, field, max)
}

function nonEmptyText(value, field, max) {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  const text = value.trim()
  if (text === '') fail(`${field} must not be empty`)
  if (text.length > max) fail(tooLongMessage(field, max, text.length))
  return text
}

function optionalText(value, field, max) {
  if (value === undefined) return undefined
  return nonEmptyText(value, field, max)
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatBasicUtc(ms) {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return null
  const iso = date.toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
}

function zonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  return Object.fromEntries(parts.map(part => [part.type, part.value]))
}

function formatBasicZoned(ms, timeZone) {
  const parts = zonedParts(ms, timeZone)
  return `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`
}

function nextDailyOccurrenceMs(time, timeZone, now) {
  try {
    const current = zonedParts(now, timeZone)
    const base = Date.UTC(Number(current.year), Number(current.month) - 1, Number(current.day))
    for (let offset = 0; offset <= 370; offset++) {
      const day = new Date(base + offset * 86_400_000)
      const date = `${day.getUTCFullYear()}-${pad2(day.getUTCMonth() + 1)}-${pad2(day.getUTCDate())}`
      const ms = localDateTimeToEpochMs(date, time, timeZone)
      if (!Number.isFinite(ms)) continue
      const back = zonedParts(ms, timeZone)
      if (`${back.year}-${back.month}-${back.day}T${back.hour}:${back.minute}:${back.second}` !== `${date}T${time}`) continue
      if (ms > now) return ms
    }
  } catch {}
  return null
}

function parseUntilInput(text, timeZone) {
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return parseAtInput(text, undefined)
  if (timeZone === undefined) fail('until with every_seconds must include Z or a numeric offset')
  return parseAtInput(text, timeZone)
}

function repeatBound(args, timeZone, firstMs) {
  if (args.count !== undefined && args.until !== undefined) fail('use either count or until, not both')
  if (args.count !== undefined) {
    if (!Number.isSafeInteger(args.count) || args.count < 1 || args.count > MAX_SCHEDULE_COUNT) {
      fail(`count must be an integer from 1 to ${MAX_SCHEDULE_COUNT}`)
    }
    return { rule: `COUNT=${args.count}`, key: `count:${args.count}` }
  }
  if (args.until !== undefined) {
    if (typeof args.until !== 'string' || args.until.trim() === '') fail('until must be a non-empty ISO date-time')
    const parsed = parseUntilInput(args.until.trim(), timeZone)
    const epoch = typeof parsed === 'string'
      ? Date.parse(parsed)
      : localDateTimeToEpochMs(parsed.date, parsed.time, parsed.time_zone)
    if (!Number.isFinite(epoch)) fail('until must be a valid ISO date-time')
    const untilMs = Math.floor(epoch / 1000) * 1000
    if (untilMs < firstMs) fail('until must not precede the first occurrence')
    return { rule: `UNTIL=${formatBasicUtc(untilMs)}`, key: `until:${untilMs}` }
  }
  return { rule: `COUNT=${DEFAULT_SCHEDULE_COUNT}`, key: `count:${DEFAULT_SCHEDULE_COUNT}` }
}

function normalizeTiming(args, { required, action, now = Date.now() }) {
  const present = TIMING_FIELDS.filter(field => args[field] !== undefined)
  const hasBound = args.count !== undefined || args.until !== undefined
  if (present.length === 0) {
    if (required) fail('create needs exactly one of after_seconds, at, every_seconds, or daily')
    if (args.time_zone !== undefined) fail('time_zone requires a timing field: daily or local at')
    if (hasBound) fail('count/until require every_seconds or daily')
    return null
  }
  if (present.length > 1) fail(`use exactly one timing field: ${present.join(', ')} are mutually exclusive`)
  let timeZone
  if (args.time_zone !== undefined) timeZone = optionalText(args.time_zone, 'time_zone', MAX_TIME_ZONE)
  const selector = present[0]
  const repeating = selector === 'every_seconds' || selector === 'daily'
  if (hasBound && !repeating) fail('count/until are only accepted with every_seconds or daily')
  if (selector === 'after_seconds') {
    if (timeZone !== undefined) fail('omit time_zone with after_seconds or every_seconds')
    if (!Number.isSafeInteger(args.after_seconds) || args.after_seconds < 1) {
      fail('after_seconds must be an integer >= 1')
    }
    return { timing: { kind: 'after', after_seconds: args.after_seconds }, timingKey: `after:${args.after_seconds}` }
  }
  if (selector === 'every_seconds') {
    if (timeZone !== undefined) fail('omit time_zone with after_seconds or every_seconds')
    if (!Number.isSafeInteger(args.every_seconds) || args.every_seconds < MIN_REPEAT_SECONDS) {
      fail(`every_seconds must be an integer >= ${MIN_REPEAT_SECONDS}`)
    }
    if (args.every_seconds % 60 !== 0) fail('every_seconds must be a multiple of 60 for a bounded repeating task')
    const firstMs = Math.ceil((now + args.every_seconds * 1000) / 1000) * 1000
    const bound = repeatBound(args, undefined, firstMs)
    const start = formatBasicUtc(firstMs)
    const rule = `FREQ=MINUTELY;INTERVAL=${args.every_seconds / 60};${bound.rule}`
    return {
      timing: { kind: 'rrule', rrule: `DTSTART:${start}\nRRULE:${rule}` },
      timingKey: `repeat:every:${args.every_seconds}:${bound.key}`,
    }
  }
  if (selector === 'daily') {
    if (typeof args.daily !== 'string' || args.daily.trim() === '') {
      fail('daily must be HH:mm or HH:mm:ss in time_zone')
    }
    const time = normalizeWallTime(args.daily.trim())
    if (time === null) fail('daily must be HH:mm or HH:mm:ss in time_zone')
    const zone = timeZone ?? DEFAULT_SCHEDULE_TIME_ZONE
    const firstMs = nextDailyOccurrenceMs(time, zone, now)
    if (firstMs === null) fail('daily has no future occurrence in time_zone')
    const bound = repeatBound(args, zone, firstMs)
    const localStart = formatBasicZoned(firstMs, zone)
    const rule = `FREQ=DAILY;${bound.rule}`
    return {
      timing: { kind: 'rrule', rrule: `DTSTART;TZID=${zone}:${localStart}\nRRULE:${rule}` },
      timingKey: `repeat:daily:${time}:${zone}:${bound.key}`,
    }
  }
  if (typeof args.at !== 'string' || args.at.trim() === '') {
    fail('at must be an ISO date-time with explicit offset or a local date-time for time_zone')
  }
  const parsed = parseAtInput(args.at.trim(), timeZone)
  const epoch = typeof parsed === 'string'
    ? Date.parse(parsed)
    : localDateTimeToEpochMs(parsed.date, parsed.time, parsed.time_zone)
  return { timing: { kind: 'at', at: parsed }, timingKey: `at:${epoch}` }
}

function normalizeWallTime(text) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!match) return null
  const seconds = match[3] ?? '00'
  return `${match[1]}:${match[2]}:${seconds}`
}

function parseAtInput(text, timeZone) {
  if (text.length > 64) fail('at is too long; use a compact ISO date-time')
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(text)
  if (!match) {
    fail('at must use YYYY-MM-DDTHH:mm[:ss[.SSS]] with Z/numeric offset, or without offset for time_zone')
  }
  const time = match[3] === undefined
    ? `${match[2]}:00`
    : `${match[2]}:${match[3]}${match[4] === undefined ? '' : `.${match[4]}`}`
  if (match[5] !== undefined) {
    if (timeZone !== undefined) fail('omit time_zone when at includes Z or a numeric offset')
    return `${match[1]}T${time}${match[5]}`
  }
  return { date: match[1], time, time_zone: timeZone ?? DEFAULT_SCHEDULE_TIME_ZONE }
}

function comparableWallTime(value) {
  const match = /^(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(String(value ?? ''))
  if (!match) return null
  return `${match[1]}:${match[2] ?? '00'}.${(match[3] ?? '').padEnd(3, '0')}`
}

function localDateTimeToEpochMs(date, time, timeZone) {
  try {
    const [year, month, day] = date.split('-').map(Number)
    const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(time)
    if (!match) return null
    const millisecond = Number((match[4] ?? '').padEnd(3, '0'))
    const target = Date.UTC(year, month - 1, day, Number(match[1]), Number(match[2]), Number(match[3]), millisecond)
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
    const offsetAt = ms => {
      const whole = Math.floor(ms / 1000) * 1000
      const parts = Object.fromEntries(formatter.formatToParts(new Date(whole)).map(part => [part.type, part.value]))
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
        Number(parts.hour), Number(parts.minute), Number(parts.second)) - whole
    }
    let guess = target - offsetAt(target)
    guess = target - offsetAt(guess)
    return Number.isFinite(guess) ? guess : null
  } catch {
    return null
  }
}

function timingMatches(task, timing) {
  if (timing.kind === 'after') return task.kind === 'after' && Number(task.afterSeconds) === timing.after_seconds
  if (timing.kind === 'every') return task.kind === 'every' && Number(task.everySeconds) === timing.every_seconds
  if (timing.kind === 'daily') {
    return task.kind === 'daily' && task.timeZone === timing.daily.time_zone
      && comparableWallTime(task.time) === comparableWallTime(timing.daily.time)
  }
  if (task.kind !== 'at') return false
  const actual = Date.parse(task.scheduledAt)
  const expected = typeof timing.at === 'string'
    ? Date.parse(timing.at)
    : localDateTimeToEpochMs(timing.at.date, timing.at.time, timing.at.time_zone)
  return Number.isFinite(actual) && Number.isFinite(expected) && actual === expected
}

function findDuplicateActiveTask(tasks, { title, prompt, timing, timingKey }, ownedById) {
  return tasks.find(task => task && task.status === 'active'
    && task.title === title && task.prompt === prompt
    && (ownedById?.get(String(task.id))?.timingKey
      ? ownedById.get(String(task.id)).timingKey === timingKey
      : timingMatches(task, timing))) ?? null
}

function formatLocalIso(iso, timeZone) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]))
  let offset = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(date).find(part => part.type === 'timeZoneName')?.value ?? 'GMT'
  if (offset === 'GMT') offset = '+00:00'
  else offset = offset.replace(/^GMT/, '')
  if (/^[+-]\d{2}$/.test(offset)) offset += ':00'
  else if (/^[+-]\d{4}$/.test(offset)) offset = `${offset.slice(0, 3)}:${offset.slice(3)}`
  else if (!/^[+-]\d{2}:\d{2}$/.test(offset)) offset = '+00:00'
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
}

function displayZoneFor(task) {
  if (typeof task.timeZone === 'string' && task.timeZone !== '') return task.timeZone
  if (task.kind === 'rrule') {
    const match = /^DTSTART;TZID=([^:]+):/m.exec(String(task.rrule ?? ''))
    if (match) return match[1]
  }
  return DEFAULT_SCHEDULE_TIME_ZONE
}

function publicTask(task, { includePrompt = false } = {}) {
  const zone = displayZoneFor(task)
  const result = {
    id: String(task.id),
    title: typeof task.title === 'string' ? task.title : '',
    status: String(task.status),
    kind: String(task.kind),
    scheduledAt: String(task.scheduledAt),
    scheduledAtLocal: formatLocalIso(task.scheduledAt, zone),
    displayTimeZone: zone,
  }
  if (task.kind === 'after') result.afterSeconds = task.afterSeconds
  if (task.kind === 'every') result.everySeconds = task.everySeconds
  if (task.kind === 'daily') {
    result.time = task.time
    result.timeZone = task.timeZone
  }
  if (task.kind === 'rrule' && typeof task.rrule === 'string') result.rrule = task.rrule
  if (task.executionActive === true) result.executionActive = true
  if (task.lastDelivery && typeof task.lastDelivery === 'object') {
    const deliveredAt = typeof task.lastDelivery.deliveredAt === 'string' ? task.lastDelivery.deliveredAt : null
    if (deliveredAt !== null) {
      result.lastDelivery = {
        deliveredAt,
        deliveredAtLocal: formatLocalIso(deliveredAt, zone),
      }
    }
  }
  if (includePrompt) result.prompt = typeof task.prompt === 'string' ? task.prompt : ''
  return result
}

function isTargeted(task, supervisorId) {
  return Boolean(task && task.target && task.target.kind === 'session'
    && String(task.target.sessionId) === supervisorId)
}

function trackedTaskIds(state, supervisorId) {
  return new Set((Array.isArray(state?.scheduleTasks) ? state.scheduleTasks : [])
    .filter(entry => entry && String(entry.supervisorId) === supervisorId && typeof entry.id === 'string' && entry.id !== '')
    .map(entry => entry.id))
}

function ownedRecordMap(state, supervisorId) {
  return new Map((Array.isArray(state?.scheduleTasks) ? state.scheduleTasks : [])
    .filter(entry => entry && String(entry.supervisorId) === supervisorId && typeof entry.id === 'string' && entry.id !== '')
    .map(entry => [entry.id, entry]))
}

async function rememberOwnedTask(id, supervisorId, timingKey) {
  await withStateLock(() => {
    const state = loadState()
    if (!Array.isArray(state.scheduleTasks)) state.scheduleTasks = []
    if (!state.scheduleTasks.some(entry => entry?.id === id && String(entry?.supervisorId) === supervisorId)) {
      state.scheduleTasks.push({ id, supervisorId, createdAt: Date.now(), ...(typeof timingKey === 'string' && timingKey ? { timingKey } : {}) })
      saveState(state)
    } else if (typeof timingKey === 'string' && timingKey) {
      const entry = state.scheduleTasks.find(item => item?.id === id && String(item?.supervisorId) === supervisorId)
      if (entry && entry.timingKey !== timingKey) {
        entry.timingKey = timingKey
        saveState(state)
      }
    }
  })
}

async function updateOwnedTimingKey(id, supervisorId, timingKey) {
  if (typeof timingKey !== 'string' || !timingKey) return
  await withStateLock(() => {
    const state = loadState()
    if (!Array.isArray(state.scheduleTasks)) return
    const entry = state.scheduleTasks.find(item => item?.id === id && String(item?.supervisorId) === supervisorId)
    if (entry && entry.timingKey !== timingKey) {
      entry.timingKey = timingKey
      saveState(state)
    }
  })
}

async function forgetOwnedTask(id, supervisorId) {
  try {
    await withStateLock(() => {
      const state = loadState()
      if (!Array.isArray(state.scheduleTasks)) return
      const next = state.scheduleTasks.filter(entry => !(entry?.id === id && String(entry?.supervisorId) === supervisorId))
      if (next.length === state.scheduleTasks.length) return
      state.scheduleTasks = next
      saveState(state)
    })
  } catch {}
}

function formatTaskLine(task) {
  const parts = [
    `[${task.id}] ${JSON.stringify(task.title)}`,
    `status=${task.status}`,
    `kind=${task.kind}`,
  ]
  if (task.kind === 'after') parts.push(`after=${task.afterSeconds}s`)
  else if (task.kind === 'every') parts.push(`every=${task.everySeconds}s`)
  else if (task.kind === 'daily') parts.push(`daily=${task.time} ${task.timeZone}`)
  else if (task.kind === 'rrule') {
    const rule = String(task.rrule ?? '').split('\n').find(line => line.startsWith('RRULE:'))?.slice(6) ?? ''
    parts.push(`rrule=${rule}`)
  }
  parts.push(`${task.status === 'active' && task.kind !== 'after' && task.kind !== 'at' ? 'next' : 'at'}=${task.scheduledAtLocal} (${task.displayTimeZone})`)
  if (task.kind === 'after' || task.kind === 'at') {
    const label = task.status === 'active' ? 'next' : 'at'
    parts[parts.length - 1] = `${label}=${task.scheduledAtLocal} (${task.displayTimeZone})`
  }
  if (task.executionActive === true) parts.push('executing')
  if (task.lastDelivery?.deliveredAtLocal) parts.push(`last=${task.lastDelivery.deliveredAtLocal}`)
  return parts.join(' | ')
}

export function renderSupervisorSchedule(value) {
  if (!value) return 'No schedule result was returned.'
  if (value.status === 'needs_revision') return `Scheduled task change was not executed: ${value.feedback || value.message || 'the user requested revision.'}`
  if (value.status === 'confirmation-unavailable') return `Scheduled task change was not executed: the confirmation card could not be displayed (${value.error || value.feedback || 'unavailable'}). Restate the proposal directly, wait for explicit confirmation, then retry with confirm:false.`
  if (value.ok === false) {
    return value.error ? `Schedule error${value.code ? ` (${value.code})` : ''}: ${value.error}` : 'Schedule operation failed.'
  }
  const action = value.action
  if (action === 'list') {
    const tasks = Array.isArray(value.tasks) ? value.tasks : []
    if (tasks.length === 0) return 'No scheduled tasks for this supervisor.'
    const lines = [`Scheduled tasks for this supervisor: ${tasks.length} shown of ${value.total} total.`]
    for (const task of tasks) lines.push(`- ${formatTaskLine(task)}`)
    if (Number.isFinite(value.total) && value.total > tasks.length) lines.push(`(${value.total - tasks.length} more not shown.)`)
    return lines.join('\n')
  }
  if (action === 'cancel') {
    return `Cancelled scheduled task [${value.id}]. Future occurrences stopped; already delivered messages may still run.`
  }
  if (action === 'view') {
    return [
      `Scheduled task: ${formatTaskLine(value.task)}`,
      `UTC scheduledAt: ${value.task.scheduledAt}`,
      `Prompt: ${value.task.prompt}`,
    ].join('\n')
  }
  if ((action === 'create' || action === 'update') && value.task) {
    if (value.deduplicated) return `Scheduled task already exists; no duplicate created: ${formatTaskLine(value.task)}`
    const verb = action === 'create' ? 'Created' : 'Updated'
    return `${verb} scheduled task: ${formatTaskLine(value.task)}`
  }
  return 'Schedule operation completed.'
}

async function askScheduleConfirmation(ctx, exec, text) {
  if (!ctx?.userQuestions || typeof ctx.userQuestions.ask !== 'function') {
    return { decision: 'unavailable', feedback: 'user questions are unavailable' }
  }
  let answer
  try {
    answer = await ctx.userQuestions.ask({
      agent: exec?.agent,
      signal: exec?.signal,
      questions: [{
        id: 'supervisor-confirm',
        header: '主管请确认',
        question: text,
        options: [
          { label: '确认执行', description: '按以上提案执行；确认后才创建、修改或取消定时任务。' },
          { label: '退回修改', description: '不执行；请在输入框写修改意见。' },
        ],
      }],
    })
  } catch (error) {
    return { decision: 'unavailable', feedback: error instanceof Error ? error.message : String(error) }
  }
  const item = (answer?.answers ?? []).find(entry => entry.id === 'supervisor-confirm')
  const selected = Array.isArray(item?.selected) ? item.selected : []
  const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
  if (selected.includes('确认执行') && custom === '') return { decision: 'approved' }
  return { decision: 'revise', feedback: custom || (selected.includes('退回修改') ? 'The user returned the proposal for revision without specifying changes; ask what should be revised.' : 'The user did not confirm the proposal; ask whether it should be adjusted, or wait for explicit instructions.') }
}

function describeBound(args) {
  if (args.count !== undefined) return `count=${args.count}`
  if (args.until !== undefined) return `until=${args.until}`
  return `default count=${DEFAULT_SCHEDULE_COUNT}`
}

function describeRequestedTiming(args) {
  if (args.after_seconds !== undefined) return `after_seconds=${args.after_seconds}`
  if (args.at !== undefined) return `at=${args.at}${args.time_zone !== undefined ? ` (time_zone=${args.time_zone})` : ''}`
  if (args.every_seconds !== undefined) return `every_seconds=${args.every_seconds}; ${describeBound(args)}`
  if (args.daily !== undefined) return `daily=${args.daily} (time_zone=${args.time_zone ?? DEFAULT_SCHEDULE_TIME_ZONE}); ${describeBound(args)}`
  return 'unchanged'
}

function scheduleConfirmationText(action, args, current = null) {
  if (action === 'create') {
    return [
      '请确认创建定时任务：',
      '',
      `- 标题：${String(args.title ?? '').trim()}`,
      `- 时间：${describeRequestedTiming(args)}`,
      `- 任务说明：\n${String(args.prompt ?? '').trim()}`,
    ].join('\n')
  }
  if (action === 'cancel') {
    return [
      '请确认取消定时任务：',
      '',
      `- ID：${args.id?.trim?.() ?? args.id}`,
      `- 标题：${current?.title ?? ''}`,
      `- 状态：${current?.status ?? ''}`,
      '- 后续发生将停止；已投递消息不会撤回。',
    ].join('\n')
  }
  const lines = ['请确认修改定时任务：', '', `- ID：${String(args.id ?? '').trim()}`, `- 当前标题：${current?.title ?? ''}`]
  if (args.title !== undefined) lines.push(`- 新标题：${String(args.title).trim()}`)
  if (args.prompt !== undefined) lines.push(`- 新说明：\n${String(args.prompt).trim()}`)
  if (TIMING_FIELDS.some(field => args[field] !== undefined)) lines.push(`- 新时间：${describeRequestedTiming(args)}`)
  if (args.active !== undefined) lines.push(`- active：${args.active}`)
  return lines.join('\n')
}

function readScheduleService(ctx, override) {
  let service = override
  if (!service && ctx && typeof ctx.get === 'function') {
    try { service = ctx.get('schedule') } catch {}
  }
  if (!service && ctx && ctx.schedule) service = ctx.schedule
  if (!service || typeof service !== 'object') {
    throw new Error('Scheduled tasks are unavailable: this DSH Host does not provide the schedule service.')
  }
  return service
}

function knownServiceError(error, action) {
  if (error && typeof error === 'object' && KNOWN_SCHEDULE_ERROR_CODES.has(error.code)
    && typeof error.message === 'string' && error.message.trim() !== '') {
    return new Error(error.message)
  }
  return new Error(`The supervisor schedule ${action} failed; no schedule change was confirmed.`)
}

async function listTasks(service) {
  const tasks = []
  let offset = 0
  for (let pageNumber = 0; pageNumber < 200; pageNumber++) {
    const page = await service.list({ limit: 500, offset })
    if (!page || !Array.isArray(page.items)) throw new Error('The schedule service returned an invalid task list.')
    tasks.push(...page.items)
    offset += page.items.length
    if (page.items.length === 0 || offset >= (Number.isFinite(page.total) ? page.total : offset)) break
  }
  return tasks
}

async function ownTasks(service, supervisorId, trackedIds) {
  const items = await listTasks(service)
  return items.filter(item => isTargeted(item, supervisorId) && trackedIds.has(String(item.id)))
}

async function findOwned(service, id, supervisorId, trackedIds) {
  if (!trackedIds.has(id)) return null
  try {
    const result = await service.view({ id })
    return isTargeted(result, supervisorId) ? result : null
  } catch (error) {
    throw knownServiceError(error, 'view')
  }
}

function normalizeAction(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    fail('supervisor_schedule arguments must be an object')
  }
  for (const key of Object.keys(args)) {
    if (!ALL_FIELDS.has(key)) fail(`supervisor_schedule received unsupported field: ${key}`)
  }
  if (args.action === undefined) fail('action is required')
  if (typeof args.action !== 'string') fail(`action must be one of: ${SCHEDULE_ACTIONS.join(', ')}`)
  const action = args.action.trim().toLowerCase()
  if (!SCHEDULE_ACTIONS.includes(action)) fail(`action must be one of: ${SCHEDULE_ACTIONS.join(', ')}`)
  for (const key of Object.keys(args)) {
    if (key !== 'action' && args[key] !== undefined && !ALLOWED_BY_ACTION[action].has(key)) {
      fail(`${key} is not accepted for supervisor_schedule ${action}`)
    }
  }
  return action
}

function requireFreshAuthority(state, supervisorId, exec) {
  if (!state?.supervisor?.sessionId || String(state.supervisor.sessionId) !== supervisorId || exec?.agent?.id !== supervisorId) {
    throw new Error('The supervisor session changed; no schedule change was made.')
  }
  if (state.supervisorAuthority === 'readonly') {
    fail('The supervisor is in read-only advisor mode; only supervisor_schedule list and view are allowed, and no schedule change was made.')
  }
}

function updateBasePatch(args) {
  const patch = {}
  if (args.title !== undefined) patch.title = requiredText(args.title, 'title', MAX_SCHEDULE_TITLE, 'update')
  if (args.prompt !== undefined) patch.prompt = requiredText(args.prompt, 'prompt', MAX_SCHEDULE_PROMPT, 'update')
  if (args.active !== undefined) {
    if (typeof args.active !== 'boolean') fail('active must be a boolean')
    patch.active = args.active
  }
  return patch
}

async function handleScheduleMutation(ctx, service, args, action, exec, supervisorId, state, options) {
  const signal = exec?.signal
  const now = () => (Number.isFinite(options.now) ? options.now : Date.now())
  if (args.confirm !== undefined && typeof args.confirm !== 'boolean') fail('confirm must be a boolean (default true)')
  const needsConfirm = args.confirm !== false
  const trackedIds = trackedTaskIds(state, supervisorId)
  let id = ''
  let current = null
  let title = ''
  let prompt = ''
  let basePatch = null
  let preview = ''

  if (action === 'cancel') {
    id = requiredText(args.id, 'id', MAX_SCHEDULE_ID, 'cancel')
    current = await findOwned(service, id, supervisorId, trackedIds)
    if (!current) fail(`Scheduled task ${id} was not found for this supervisor.`)
    preview = scheduleConfirmationText(action, args, current)
  } else if (action === 'create') {
    title = requiredText(args.title, 'title', MAX_SCHEDULE_TITLE, 'create')
    prompt = requiredText(args.prompt, 'prompt', MAX_SCHEDULE_PROMPT, 'create')
    normalizeTiming(args, { required: true, action, now: now() })
    preview = scheduleConfirmationText(action, args)
  } else {
    id = requiredText(args.id, 'id', MAX_SCHEDULE_ID, 'update')
    if (args.title === undefined && args.prompt === undefined && args.active === undefined
      && TIMING_FIELDS.every(field => args[field] === undefined)) {
      if (args.time_zone !== undefined) fail('time_zone requires a timing field: daily or local at')
      fail('update needs at least one of title, prompt, timing fields, or active')
    }
    basePatch = updateBasePatch(args)
    normalizeTiming(args, { required: false, action, now: now() })
    current = await findOwned(service, id, supervisorId, trackedIds)
    if (!current) fail(`Scheduled task ${id} was not found for this supervisor.`)
    preview = scheduleConfirmationText(action, args, current)
  }

  if (needsConfirm) {
    const verdict = await askScheduleConfirmation(ctx, exec, preview)
    if (verdict.decision === 'unavailable') {
      return { ok: false, status: 'confirmation-unavailable', action, error: verdict.feedback }
    }
    if (verdict.decision === 'revise') {
      return { ok: false, status: 'needs_revision', action, feedback: verdict.feedback, message: 'This call was not executed.' }
    }
  }

  const freshState = loadState()
  requireFreshAuthority(freshState, supervisorId, exec)
  const freshTrackedIds = trackedTaskIds(freshState, supervisorId)
  const status = needsConfirm ? 'approved_and_executed' : 'executed'

  if (action === 'create') {
    return await serializeScheduleMutation(async () => {
      const currentState = loadState()
      requireFreshAuthority(currentState, supervisorId, exec)
      const currentRecords = ownedRecordMap(currentState, supervisorId)
      const currentTrackedIds = new Set(currentRecords.keys())
      const timingResult = normalizeTiming(args, { required: true, action, now: now() })
      let own
      try { own = await ownTasks(service, supervisorId, currentTrackedIds) } catch (error) {
        if (error?.message === 'The schedule service returned an invalid task list.') throw error
        throw knownServiceError(error, 'create')
      }
      const duplicate = findDuplicateActiveTask(own, { title, prompt, timing: timingResult.timing, timingKey: timingResult.timingKey }, currentRecords)
      if (duplicate) return { ok: true, action, task: publicTask(duplicate), deduplicated: true, status }
      if (own.length >= MAX_SCHEDULE_TASKS) {
        fail(`This supervisor already has ${own.length} scheduled tasks (max ${MAX_SCHEDULE_TASKS}); cancel an old task to free a slot.`)
      }
      let result
      try {
        result = await service.create({
          title,
          prompt,
          timing: timingResult.timing,
          target: { kind: 'session', sessionId: supervisorId },
        }, supervisorId, signal)
      } catch (error) { throw knownServiceError(error, 'create') }
      if (!result || typeof result !== 'object' || typeof result.id !== 'string') {
        throw new Error('The schedule service did not confirm creation; check the task list before retrying.')
      }
      if (!isTargeted(result, supervisorId)) throw new Error('The schedule service returned an unexpected target; check the task list.')
      try {
        await rememberOwnedTask(result.id, supervisorId, timingResult.timingKey)
      } catch {
        try {
          await service.edit({ id: result.id, action: 'delete', expectedUpdatedAt: result.updatedAt ?? null }, supervisorId, signal)
        } catch {}
        throw new Error('The schedule service created a task but its ownership could not be saved; no schedule change was confirmed. Check the list before retrying.')
      }
      return { ok: true, action, task: publicTask(result), status }
    })
  }

  if (action === 'cancel') {
    const freshly = await findOwned(service, id, supervisorId, freshTrackedIds)
    if (!freshly) fail(`Scheduled task ${id} was not found for this supervisor.`)
    let result
    try {
      result = await service.edit({
        id,
        action: 'delete',
        expectedUpdatedAt: current.updatedAt ?? null,
      }, supervisorId, signal)
    } catch (error) { throw knownServiceError(error, 'cancel') }
    if (result?.code === 'schedule_conflict') fail('The scheduled task changed concurrently; it was not cancelled. Check it and retry.')
    if (result?.code === 'schedule_not_found') fail(`Scheduled task ${id} was not found for this supervisor.`)
    if (result?.deleted !== true) throw new Error('The schedule service did not confirm cancellation; no change was confirmed.')
    await forgetOwnedTask(id, supervisorId)
    return { ok: true, action, id, deleted: true, status }
  }

  const freshly = await findOwned(service, id, supervisorId, freshTrackedIds)
  if (!freshly) fail(`Scheduled task ${id} was not found for this supervisor.`)
  const timingResult = normalizeTiming(args, { required: false, action, now: now() })
  const patch = { ...basePatch }
  if (timingResult !== null) patch.timing = timingResult.timing
  let result
  try {
    result = await service.edit({
      id,
      action: 'update',
      patch,
      expectedUpdatedAt: current.updatedAt ?? null,
    }, supervisorId, signal)
  } catch (error) { throw knownServiceError(error, 'update') }
  if (result?.code === 'schedule_conflict') fail('The scheduled task changed concurrently; it was not updated. Check it and retry.')
  if (result?.code === 'schedule_not_found') fail(`Scheduled task ${id} was not found for this supervisor.`)
  if (!result || typeof result !== 'object' || typeof result.id !== 'string' || typeof result.kind !== 'string') {
    throw new Error('The schedule service did not confirm the update; check the task list.')
  }
  if (!isTargeted(result, supervisorId)) throw new Error('The schedule service returned an unexpected target after update.')
  if (timingResult !== null) {
    try {
      await updateOwnedTimingKey(id, supervisorId, timingResult.timingKey)
    } catch {
      throw new Error('The scheduled task changed but its ownership metadata could not be updated; check the task list before retrying.')
    }
  }
  return { ok: true, action, task: publicTask(result), status }
}

export async function handleSupervisorSchedule(ctx, args, exec, options = {}) {
  const action = normalizeAction(args)
  const state = loadState()
  if (!state.supervisor?.sessionId) throw new Error('The supervisor session is not initialized yet; try again later.')
  const supervisorId = String(state.supervisor.sessionId)
  const trackedIds = trackedTaskIds(state, supervisorId)
  if (exec?.agent?.id !== supervisorId) throw new Error(`Only the supervisor session may execute ${SCHEDULE_TOOL_NAME}.`)
  if (state.supervisorAuthority === 'readonly' && action !== 'list' && action !== 'view') {
    fail(`The supervisor is in read-only advisor mode; only supervisor_schedule list and view are allowed, and no schedule change was made.`)
  }
  const service = readScheduleService(ctx, options.schedule)

  if (action === 'list') {
    let own
    try { own = await ownTasks(service, supervisorId, trackedIds) } catch (error) {
      if (error?.message === 'The schedule service returned an invalid task list.') throw error
      throw knownServiceError(error, 'list')
    }
    const shown = own.slice(0, MAX_SCHEDULE_TASKS)
    return { ok: true, action, total: own.length, tasks: shown.map(task => publicTask(task)) }
  }

  if (action === 'view') {
    const id = requiredText(args.id, 'id', MAX_SCHEDULE_ID, 'view')
    const task = await findOwned(service, id, supervisorId, trackedIds)
    if (!task) fail(`Scheduled task ${id} was not found for this supervisor.`)
    return { ok: true, action, task: publicTask(task, { includePrompt: true }) }
  }

  return await handleScheduleMutation(ctx, service, args, action, exec, supervisorId, state, options)
}
