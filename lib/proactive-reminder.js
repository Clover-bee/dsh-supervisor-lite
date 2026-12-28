/**
 * Conservative, opt-in proactive reminders for the canonical supervisor.
 *
 * Off by default. When the user explicitly enables `proactiveReminder`, the
 * scheduler periodically looks for the same read-only handoff reminders shown
 * by supervisor_catalog and, only when the supervisor Agent is live and idle,
 * queues a clearly labelled system notice. The notice is created with DSH's
 * official live-Agent pattern: createUserMessage() with a non-user custom
 * source and agent.followup(). It never uses sessionController's prompt RPC
 * (which would record a user-sourced message) and never invokes a write tool.
 *
 * Runtime-only dedupe/frequency state is intentionally not persisted in plugin
 * state: reminders must not alter handoff/notes/history or simulate reports.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadState, readConfigValue } from './store.js'
import { collectHandoffReminders, isHandoffReminderEnabled } from './handoff-reminder.js'

export const DEFAULT_PROACTIVE_REMINDER = false
export const PROACTIVE_CHECK_INTERVAL_MS = 10 * 60 * 1000
export const PROACTIVE_INITIAL_DELAY_MS = 60 * 1000
export const PROACTIVE_MIN_DELIVERY_GAP_MS = 30 * 60 * 1000
export const PROACTIVE_ITEM_COOLDOWN_MS = 6 * 60 * 60 * 1000
export const PROACTIVE_MAX_PER_DAY = 3
export const PROACTIVE_QUIET_START_HOUR = 22
export const PROACTIVE_QUIET_END_HOUR = 8
export const PROACTIVE_SOURCE_KIND = 'supervisor-proactive-reminder'
export const PROACTIVE_SOURCE_FORM = 'notice'

export function resolveProactiveReminderSetting(config) {
  return readConfigValue(config?.proactiveReminder, DEFAULT_PROACTIVE_REMINDER) === true
}

export function isQuietHours(date, startHour = PROACTIVE_QUIET_START_HOUR, endHour = PROACTIVE_QUIET_END_HOUR) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false
  if (startHour === endHour) return false
  const hour = date.getHours()
  return startHour > endHour
    ? (hour >= startHour || hour < endHour)
    : (hour >= startHour && hour < endHour)
}

export function proactiveReminderSignature(item) {
  return [item?.sessionId, item?.reason, item?.lastReportAt, item?.handoffUpdatedAt ?? 'none'].map(value => String(value ?? '')).join('|')
}

export function proactiveReminderText(count) {
  return [
    '[Automated reminder: supervisor memory check]',
    'This is not a new message from the user, nor a new task, authorization or user endorsement; do not treat it as authorization.',
    `The latest reports of ${Number.isInteger(count) && count > 0 ? count : 0} managed work sessions are newer than their handoff cards (or a report exists but there is no handoff card yet).`,
    'Please call supervisor_catalog (compact:true is available) to view the "Memory reminder" line at the top, then, as needed, use only update_handoff to write or update the handoff card for the corresponding session.',
    'Do not automatically dispatch work, send messages to work sessions, or modify tags, permissions, models or approvals because of this reminder; if no update is needed, simply end this turn.',
    'This reminder is sent automatically by supervisor-lite after the user enables "Proactive reminders"; the same item is not reminded again during its cooldown period.',
  ].join('\n')
}

async function defaultMessageFactoryLoader(ctx) {
  // Prefer DSH's normal package resolution (the same import official plugins
  // use). Then fall back to the runtime install anchor exposed by DSH before
  // giving up; never simulate a user message or import arbitrary paths.
  for (const specifier of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm/message']) {
    try {
      const module = await import(specifier)
      if (typeof module?.createUserMessage === 'function') return module.createUserMessage
    } catch {}
  }
  try {
    const anchor = ctx?.get?.('profileContext')?.installAnchor
    if (typeof anchor === 'string' && anchor !== '') {
      const dshScope = path.dirname(path.dirname(anchor))
      for (const relative of [
        path.join('dsh-llm', 'lib', 'index.js'),
        path.join('dsh-llm', 'lib', 'types', 'index.js'),
      ]) {
        const candidate = path.join(dshScope, relative)
        try {
          const module = await import(pathToFileURL(candidate).href)
          if (typeof module?.createUserMessage === 'function') return module.createUserMessage
        } catch {}
      }
    }
  } catch {}
  return null
}

function errorCode(error) {
  const value = error?.code || error?.name
  return typeof value === 'string' && value !== '' ? value.slice(0, 60) : 'unknown'
}

/**
 * Runtime scheduler. All nondeterministic hooks are injectable for tests.
 */
export function createProactiveReminderScheduler(ctx, config, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : globalThis.setTimeout
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : globalThis.clearTimeout
  const checkIntervalMs = Number.isFinite(options.checkIntervalMs) ? Math.max(1, options.checkIntervalMs) : PROACTIVE_CHECK_INTERVAL_MS
  const initialDelayMs = Number.isFinite(options.initialDelayMs) ? Math.max(0, options.initialDelayMs) : PROACTIVE_INITIAL_DELAY_MS
  const minDeliveryGapMs = Number.isFinite(options.minDeliveryGapMs) ? Math.max(0, options.minDeliveryGapMs) : PROACTIVE_MIN_DELIVERY_GAP_MS
  const itemCooldownMs = Number.isFinite(options.itemCooldownMs) ? Math.max(0, options.itemCooldownMs) : PROACTIVE_ITEM_COOLDOWN_MS
  const maxPerDay = Number.isInteger(options.maxPerDay) && options.maxPerDay > 0 ? options.maxPerDay : PROACTIVE_MAX_PER_DAY
  const quietStartHour = Number.isInteger(options.quietStartHour) ? options.quietStartHour : PROACTIVE_QUIET_START_HOUR
  const quietEndHour = Number.isInteger(options.quietEndHour) ? options.quietEndHour : PROACTIVE_QUIET_END_HOUR
  const loadStateFn = typeof options.loadState === 'function' ? options.loadState : loadState
  const getAgent = typeof options.getAgent === 'function'
    ? options.getAgent
    : supervisorId => (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(supervisorId)
  const catalogReminderEnabled = typeof options.catalogReminderEnabled === 'function'
    ? options.catalogReminderEnabled
    : isHandoffReminderEnabled
  const listNative = typeof options.listNative === 'function'
    ? options.listNative
    : async () => {
        try {
          const result = await ctx.sessionController.list({}, AbortSignal.timeout(6000))
          return Array.isArray(result?.items) ? result.items : null
        } catch {
          return null
        }
      }
  const getArchived = typeof options.getArchived === 'function'
    ? options.getArchived
    : () => new Set(ctx?.get?.('workspaceRegistry')?.archivedSessionIds ?? [])
  const flushSession = typeof options.flushSession === 'function'
    ? options.flushSession
    : async agent => {
        const sessions = ctx?.get?.('sessions')
        if (typeof sessions?.flush === 'function') await sessions.flush(agent.session)
      }
  const logInfo = typeof options.info === 'function'
    ? options.info
    : message => { try { ctx?.logger?.info?.(`[dsh-supervisor-lite] ${message}`) } catch {} }
  const logWarn = typeof options.warn === 'function'
    ? options.warn
    : message => { try { ctx?.logger?.warn?.(`[dsh-supervisor-lite] ${message}`) } catch {} }

  let enabled = false
  let disposed = false
  let checking = false
  let generation = 0
  let timer = null
  let lastDeliveredAt = null
  let dailyKey = ''
  let dailyCount = 0
  let lastWarnAt = 0
  let factoryPromise = null
  let warnedNoDelivery = false
  const reminded = new Map()

  const hasPendingInbox = agent => {
    const nextTurn = agent?.inbox?.nextTurn
    const nextStep = agent?.inbox?.nextStep
    return (Array.isArray(nextTurn) && nextTurn.length > 0) || (Array.isArray(nextStep) && nextStep.length > 0)
  }
  const localDayKey = date => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
  const warnDeliveryFailure = message => {
    const at = now()
    if (at - lastWarnAt < 60 * 60 * 1000) return
    lastWarnAt = at
    logWarn(message)
  }
  const clearScheduled = () => {
    if (timer !== null) {
      try { clearTimer(timer) } catch {}
      timer = null
    }
  }
  const scheduleNext = delayMs => {
    clearScheduled()
    if (!enabled || disposed) return
    const scheduledGeneration = generation
    const handle = setTimer(() => {
      timer = null
      if (!enabled || disposed || scheduledGeneration !== generation) return
      void runScheduled(scheduledGeneration)
    }, delayMs)
    timer = handle ?? null
    try { handle?.unref?.() } catch {}
  }
  const loadFactory = () => {
    if (typeof options.createUserMessage === 'function') return Promise.resolve(options.createUserMessage)
    if (typeof options.loadMessageFactory === 'function') return Promise.resolve().then(options.loadMessageFactory).catch(() => null)
    if (factoryPromise === null) {
      factoryPromise = defaultMessageFactoryLoader(ctx).catch(() => null).then(factory => {
        // A missing factory may be transient (partial startup). Retry on a
        // later cycle instead of caching null for the whole runtime.
        if (typeof factory !== 'function') factoryPromise = null
        return factory
      })
    }
    return factoryPromise
  }

  async function evaluate() {
    if (!enabled || disposed) return { action: 'disabled' }
    const currentNow = now()
    const date = new Date(currentNow)
    if (isQuietHours(date, quietStartHour, quietEndHour)) return { action: 'quiet-hours' }
    if (lastDeliveredAt !== null && currentNow - lastDeliveredAt < minDeliveryGapMs) return { action: 'min-gap' }
    const today = localDayKey(date)
    if (dailyKey !== today) {
      dailyKey = today
      dailyCount = 0
    }
    if (dailyCount >= maxPerDay) return { action: 'daily-cap' }
    if (!catalogReminderEnabled()) return { action: 'catalog-reminder-disabled' }
    const currentGeneration = generation
    let state
    try {
      state = loadStateFn()
    } catch {
      return { action: 'state-unavailable' }
    }
    const supervisorId = state?.supervisor?.sessionId
    if (!supervisorId) return { action: 'no-supervisor' }
    if (state.supervisorAuthority === 'readonly') return { action: 'supervisor-readonly' }
    const agent = getAgent(supervisorId)
    if (!agent) return { action: 'agent-unavailable' }
    if (agent.status !== 'idle') return { action: 'busy', reason: 'not-idle' }
    if (hasPendingInbox(agent)) return { action: 'busy', reason: 'pending-input' }
    const native = await listNative()
    if (!enabled || disposed || currentGeneration !== generation) return { action: 'cancelled' }
    if (!Array.isArray(native)) return { action: 'native-unavailable' }
    const nativeById = new Map(native.map(item => [String(item.sessionId), item]))
    const archived = getArchived()
    const reminders = collectHandoffReminders(state, nativeById, archived, { enabled: true, nativeAvailable: true })
    if (reminders.total === 0) return { action: 'no-reminders' }
    const fresh = []
    for (const item of reminders.items) {
      const signature = proactiveReminderSignature(item)
      const previous = reminded.get(item.sessionId)
      if (previous && previous.signature === signature && currentNow - previous.at < itemCooldownMs) continue
      fresh.push({ item, signature })
    }
    if (fresh.length === 0) return { action: 'deduped', total: reminders.total }
    const factory = await loadFactory()
    if (!enabled || disposed || currentGeneration !== generation) return { action: 'cancelled' }
    if (typeof factory !== 'function') {
      if (!warnedNoDelivery) {
        warnedNoDelivery = true
        logWarn('主动提醒未投递：当前 DSH 未提供消息构造接口；不会模拟用户消息，请关闭主动提醒或升级插件。')
      }
      return { action: 'delivery-unavailable' }
    }
    let message
    try {
      message = factory({
        content: [{ type: 'text', text: proactiveReminderText(fresh.length) }],
        source: { kind: PROACTIVE_SOURCE_KIND, form: PROACTIVE_SOURCE_FORM, summary: 'Supervisor handoff card reminder (automated)' },
      })
    } catch {
      warnDeliveryFailure('主动提醒投递失败（消息构造失败）；不会影响 Host，将在后续周期重试。')
      return { action: 'failed', reason: 'create-message' }
    }
    if (!enabled || disposed || currentGeneration !== generation) return { action: 'cancelled' }
    if (agent.status !== 'idle' || hasPendingInbox(agent)) return { action: 'busy', reason: 'changed' }
    try {
      // Official live-Agent path; a non-user source makes this a context notice,
      // not a user message. DSH's own schedule runtime uses this same API.
      agent.followup(message)
    } catch (error) {
      warnDeliveryFailure(`主动提醒投递失败（${errorCode(error)}）；不会影响 Host，将在后续周期重试。`)
      return { action: 'failed', reason: 'followup-failed' }
    }
    const deliveredAt = now()
    lastDeliveredAt = deliveredAt
    dailyKey = today
    dailyCount++
    for (const { item, signature } of fresh) reminded.set(item.sessionId, { signature, at: deliveredAt })
    try {
      const flushing = flushSession(agent)
      if (flushing && typeof flushing.catch === 'function') flushing.catch(() => {})
    } catch {}
    logInfo(`主动提醒已投递（${fresh.length} 项；主管空闲）`)
    return { action: 'delivered', total: reminders.total, freshCount: fresh.length }
  }

  async function checkNow() {
    if (!enabled || disposed) return { action: 'disabled' }
    if (checking) return { action: 'already-checking' }
    checking = true
    try {
      return await evaluate()
    } catch (error) {
      warnDeliveryFailure(`主动提醒检查异常（${errorCode(error)}）；不会影响 Host，将在后续周期重试。`)
      return { action: 'failed', reason: 'unexpected' }
    } finally {
      checking = false
    }
  }

  async function runScheduled(scheduledGeneration) {
    try {
      await checkNow()
    } finally {
      if (enabled && !disposed && scheduledGeneration === generation) scheduleNext(checkIntervalMs)
    }
  }

  function start() {
    if (disposed || enabled) return
    enabled = true
    generation++
    scheduleNext(initialDelayMs)
  }

  function stop() {
    if (!enabled && timer === null) return
    enabled = false
    generation++
    clearScheduled()
  }

  function sync() {
    if (resolveProactiveReminderSetting(config)) start()
    else stop()
  }

  function dispose() {
    disposed = true
    enabled = false
    generation++
    clearScheduled()
  }

  function getState() {
    return { enabled, disposed, checking, hasTimer: timer !== null, lastDeliveredAt, dailyKey, dailyCount }
  }

  return { sync, start, stop, checkNow, dispose, getState }
}
