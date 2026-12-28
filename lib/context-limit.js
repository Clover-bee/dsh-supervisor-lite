/**
 * Supervisor-only early compaction threshold.
 *
 * DSH 0.4.0-rc.1 has no per-Agent context-window override: model capacity
 * comes from adapter metadata and compaction-basic's threshold is a global
 * plugin policy. This module uses the public `ctx.compaction.compactNow()`
 * maintenance API on the canonical supervisor Agent only, while it is idle.
 * It is deliberately a soft early-compaction threshold, never a hard input
 * limit; system prompt, tools and the unanswered tail can remain above it.
 */
import { loadState, readConfigValue } from './store.js'
import { recordDiagnostic } from './diagnostics.js'

export const DEFAULT_SUPERVISOR_CONTEXT_LIMIT = 300000
export const MIN_SUPERVISOR_CONTEXT_LIMIT = 50000
export const MAX_SUPERVISOR_CONTEXT_LIMIT = 2000000
export const SUPERVISOR_CONTEXT_SAFETY_RATIO = 0.9
export const SUPERVISOR_CONTEXT_HEADROOM_TOKENS = 32768
export const SUPERVISOR_CONTEXT_MIN_SAFE_TRIGGER = 16384
export const SUPERVISOR_CONTEXT_CHECK_COOLDOWN_MS = 60000
export const SUPERVISOR_CONTEXT_RETRY_BACKOFF_MS = 10 * 60 * 1000
export const SUPERVISOR_CONTEXT_ERROR_BACKOFF_MS = 5 * 60 * 1000

function normalizeLimit(raw) {
  if (raw === null) return { limit: null, source: 'disabled', warning: null }
  if (raw === undefined) return { limit: DEFAULT_SUPERVISOR_CONTEXT_LIMIT, source: 'default', warning: null }
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw
  if (value === 0) return { limit: null, source: 'disabled', warning: null }
  if (Number.isInteger(value) && value >= MIN_SUPERVISOR_CONTEXT_LIMIT && value <= MAX_SUPERVISOR_CONTEXT_LIMIT) {
    return { limit: value, source: 'configured', warning: null }
  }
  return {
    limit: DEFAULT_SUPERVISOR_CONTEXT_LIMIT,
    source: 'invalid',
    warning: `supervisorContextLimit must be 0 (disabled) or an integer between ${MIN_SUPERVISOR_CONTEXT_LIMIT} and ${MAX_SUPERVISOR_CONTEXT_LIMIT} tokens; fell back to ${DEFAULT_SUPERVISOR_CONTEXT_LIMIT}`,
  }
}

export function resolveSupervisorContextLimit(config) {
  const raw = readConfigValue(config?.supervisorContextLimit, undefined)
  return normalizeLimit(raw)
}

/** Safe default pressure trigger for one model window, matching DSH defaults. */
export function safePressureThreshold(contextWindow) {
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return null
  const threshold = Math.min(
    Math.floor(contextWindow * SUPERVISOR_CONTEXT_SAFETY_RATIO),
    contextWindow - SUPERVISOR_CONTEXT_HEADROOM_TOKENS,
  )
  return threshold >= SUPERVISOR_CONTEXT_MIN_SAFE_TRIGGER ? threshold : null
}

/**
 * @returns effective threshold or null; a configured value above the model's
 * safe trigger is reduced to that safe trigger rather than exceeding it.
 */
export function computeEffectiveContextLimit(configuredLimit, contextWindow) {
  const window = Number.isInteger(contextWindow) && contextWindow > 0 ? contextWindow : null
  if (configuredLimit === null || configuredLimit === undefined) {
    return { effective: null, configured: null, contextWindow: window, safeLimit: window === null ? null : safePressureThreshold(window), clamped: false, reason: 'disabled' }
  }
  const safeLimit = window === null ? null : safePressureThreshold(window)
  if (window === null) return { effective: null, configured: configuredLimit, contextWindow: null, safeLimit: null, clamped: false, reason: 'unknown-window' }
  if (safeLimit === null) return { effective: null, configured: configuredLimit, contextWindow: window, safeLimit: null, clamped: false, reason: 'window-too-small' }
  const effective = Math.min(configuredLimit, safeLimit)
  return {
    effective,
    configured: configuredLimit,
    contextWindow: window,
    safeLimit,
    clamped: effective < configuredLimit,
    reason: effective < configuredLimit ? 'clamped-to-window' : 'configured',
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Read one service from an exact Cordis context without leaking lookup failures. */
function readContextService(owner, name) {
  if (!owner) return undefined
  try {
    const fromGet = typeof owner.get === 'function' ? owner.get(name) : undefined
    if (fromGet !== undefined && fromGet !== null) return fromGet
  } catch {}
  try {
    const direct = owner[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  return undefined
}

function isUsableService(value, method) {
  return value !== undefined && value !== null
    && (typeof method !== 'string' || typeof value[method] === 'function')
}

/**
 * Compaction backends live inside each preset's isolated `cordis:group`.
 * Ordinary Context lookup outside that group, including `agent.ctx`, still
 * selects the Host realm, so `compaction` must be read from the agent-preset
 * registry's retained composition via `agentPresets.serviceFor(agent, name)`.
 */
function readPresetService(host, agent, name, method) {
  if (!agent) return undefined
  try {
    const registry = readContextService(host, 'agentPresets')
    if (!registry || typeof registry.serviceFor !== 'function') return undefined
    const value = registry.serviceFor(agent, name)
    return isUsableService(value, method) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * `tokenMeter` is a Host service, so ordinary scoped lookup is correct for it.
 * Keep Agent/Host lookup only as a fallback for older or non-isolated
 * compositions that expose the requested service there.
 */
function resolveGuardService(agent, host, name, method) {
  const scoped = readContextService(agent?.ctx, name)
  if (isUsableService(scoped, method)) return { value: scoped, source: 'agent' }
  const fallback = readContextService(host, name)
  if (isUsableService(fallback, method)) return { value: fallback, source: 'host' }
  return { value: undefined, source: null }
}

/**
 * Supervisor-only guard around the official compaction service.
 * `checkNow` is directly testable; production triggers it on the supervisor's
 * `agent/status: idle` event, after startup initialization and after a
 * configuration save. No worker Agent is ever passed to compactNow.
 */
export function createSupervisorContextGuard(ctx, config, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const cooldownMs = Number.isFinite(options.cooldownMs) ? Math.max(0, options.cooldownMs) : SUPERVISOR_CONTEXT_CHECK_COOLDOWN_MS
  const retryBackoffMs = Number.isFinite(options.retryBackoffMs) ? Math.max(0, options.retryBackoffMs) : SUPERVISOR_CONTEXT_RETRY_BACKOFF_MS
  const errorBackoffMs = Number.isFinite(options.errorBackoffMs) ? Math.max(0, options.errorBackoffMs) : SUPERVISOR_CONTEXT_ERROR_BACKOFF_MS
  const scheduleDelayMs = Number.isFinite(options.scheduleDelayMs) ? Math.max(0, options.scheduleDelayMs) : 0
  const logger = ctx?.logger
  const logInfo = message => { try { logger?.info?.(`[dsh-supervisor-lite] ${message}`) } catch {} }
  const logWarn = message => { try { logger?.warn?.(`[dsh-supervisor-lite] ${message}`) } catch {} }
  const records = new Map()
  let scheduled = null
  let scheduledAgent = null
  let disposed = false
  let inFlight = false
  let inFlightController = null
  let last = null
  let serviceWarning = null
  let windowWarning = null

  async function resolveSupervisorAgent(supervisorId) {
    try {
      const live = ctx?.get?.('agents')?.get?.(supervisorId)
      if (live) return live
    } catch {}
    try {
      return await ctx?.sessionController?.resolveAgent?.(supervisorId)
    } catch {
      return null
    }
  }

  function schedule(agent) {
    if (disposed) return
    if (agent && agent.id !== undefined) scheduledAgent = agent
    if (scheduled !== null) return
    scheduled = setTimeout(() => {
      scheduled = null
      const candidate = scheduledAgent
      scheduledAgent = null
      void checkNow(candidate)
    }, scheduleDelayMs)
    // Avoid keeping a short-lived non-Host test process alive just for a check.
    try { scheduled?.unref?.() } catch {}
  }

  async function checkNow(agentOverride) {
    if (disposed) return { action: 'disposed' }
    if (inFlight) return { action: 'busy', inFlight: true }
    let state
    try { state = loadState() } catch (error) {
      return { action: 'state-unavailable', error: errorText(error) }
    }
    const supervisorId = state?.supervisor?.sessionId
    if (!supervisorId) return { action: 'uninitialized' }
    const limitInfo = resolveSupervisorContextLimit(config)
    const baseInfo = { configuredLimit: limitInfo.limit, source: limitInfo.source, warning: limitInfo.warning }
    if (limitInfo.limit === null) return { action: 'disabled', ...baseInfo }
    let agent = agentOverride
    if (agent && String(agent.id) !== String(supervisorId)) return { action: 'not-supervisor', ...baseInfo }
    if (!agent) agent = await resolveSupervisorAgent(supervisorId)
    if (!agent) return { action: 'agent-unavailable', ...baseInfo }
    if (String(agent.id) !== String(supervisorId)) return { action: 'not-supervisor', ...baseInfo }
    if (agent.status !== undefined && agent.status !== 'idle') return { action: 'not-idle', ...baseInfo }
    const session = agent.session
    const checkedAt = now()
    const tokenMeterInfo = resolveGuardService(agent, ctx, 'tokenMeter', 'measure')
    const presetCompaction = readPresetService(ctx, agent, 'compaction', 'compactNow')
    const compactionInfo = presetCompaction !== undefined
      ? { value: presetCompaction, source: 'agentPresets' }
      : resolveGuardService(agent, ctx, 'compaction', 'compactNow')
    const tokenMeter = tokenMeterInfo.value
    const compaction = compactionInfo.value
    const missing = []
    if (!session) missing.push('session')
    if (typeof tokenMeter?.measure !== 'function') missing.push('tokenMeter.measure')
    if (typeof compaction?.compactNow !== 'function') missing.push('compaction.compactNow')
    if (missing.length > 0) {
      last = { ...baseInfo, action: 'services-unavailable', missing, at: checkedAt }
      const warningKey = missing.join(',')
      if (!serviceWarning || serviceWarning.key !== warningKey || checkedAt - serviceWarning.at >= errorBackoffMs) {
        logWarn(`主管上下文提前压缩服务不可用：缺少 ${missing.join('、')}（compaction=${compactionInfo.source ?? 'unavailable'}，tokenMeter=${tokenMeterInfo.source ?? 'unavailable'}）。本次跳过，未调用 compactNow；请确认主管预设已挂载 compaction-basic 且所需服务可用。`)
        recordDiagnostic('guard.services_unavailable', {
          missing: missing.join(','),
          reason: 'missing-service',
          recovered: false,
        }, { level: 'warn' })
        serviceWarning = { key: warningKey, at: checkedAt }
      }
      return last
    }
    serviceWarning = null
    let measurement
    let pressure = {}
    try {
      measurement = tokenMeter.measure(session)
      pressure = typeof tokenMeter.contextPressure === 'function' ? (tokenMeter.contextPressure(session) ?? {}) : {}
    } catch (error) {
      last = { ...baseInfo, action: 'measure-failed', error: errorText(error), at: now() }
      recordDiagnostic('guard.measure_failed', {
        reason: 'measure-failed',
        errorCode: error?.code || error?.name || 'error',
      }, { level: 'warn' })
      return last
    }
    const requestContext = typeof session.requestContext === 'function' ? session.requestContext() : undefined
    const contextWindow = Number.isInteger(pressure.contextWindow) && pressure.contextWindow > 0
      ? pressure.contextWindow
      : requestContext?.contextWindow
    const effectiveInfo = computeEffectiveContextLimit(limitInfo.limit, contextWindow)
    const base = {
      ...baseInfo,
      contextWindow: effectiveInfo.contextWindow,
      safeLimit: effectiveInfo.safeLimit,
      effectiveLimit: effectiveInfo.effective,
      clamped: effectiveInfo.clamped,
      thresholdReason: effectiveInfo.reason,
    }
    if (effectiveInfo.effective === null) {
      last = { ...base, action: 'not-applicable', reason: effectiveInfo.reason, at: now() }
      const warningKey = `${effectiveInfo.reason}:${contextWindow ?? 'none'}`
      if (!windowWarning || windowWarning.key !== warningKey || checkedAt - windowWarning.at >= errorBackoffMs) {
        logWarn(`主管上下文提前压缩未启用（${effectiveInfo.reason}）：无法从 DSH 获得有效的模型 contextWindow（配置阈值 ${limitInfo.limit}）；本次跳过，待模型窗口信息可用后重试。`)
        recordDiagnostic('guard.unknown_window', {
          reason: effectiveInfo.reason,
          configuredLimit: limitInfo.limit,
          contextWindow: Number.isInteger(contextWindow) ? contextWindow : 0,
        }, { level: 'warn' })
        windowWarning = { key: warningKey, at: checkedAt }
      }
      return last
    }
    const beforeTokens = Number(measurement.totalTokens)
    if (!Number.isFinite(beforeTokens)) {
      last = { ...base, action: 'measure-invalid', at: now() }
      return last
    }
    const recordKey = String(supervisorId)
    let record = records.get(recordKey)
    if (!record || record.configuredLimit !== limitInfo.limit || record.contextWindow !== contextWindow) {
      record = { configuredLimit: limitInfo.limit, contextWindow, nextAllowedAt: 0 }
      records.set(recordKey, record)
    }
    const evaluatedAt = now()
    // Another check can have entered compactNow while this one was resolving
    // the supervisor Agent. Never start a second early compaction concurrently.
    if (inFlight) {
      return { action: 'busy', inFlight: true, ...base, totalTokens: beforeTokens, at: evaluatedAt }
    }
    if (beforeTokens < effectiveInfo.effective) {
      record.nextAllowedAt = 0
      last = { ...base, action: 'below-threshold', totalTokens: beforeTokens, at: evaluatedAt }
      return last
    }
    if (evaluatedAt < (record.nextAllowedAt ?? 0)) {
      last = { ...base, action: 'cooldown', totalTokens: beforeTokens, at: evaluatedAt, retryAfterMs: record.nextAllowedAt - evaluatedAt }
      return last
    }
    recordDiagnostic('guard.triggered', {
      totalTokens: beforeTokens,
      threshold: effectiveInfo.effective,
      contextWindow,
      configuredLimit: limitInfo.limit,
    }, { level: 'info' })
    inFlight = true
    inFlightController = new AbortController()
    const startedAt = evaluatedAt
    try {
      logInfo(`主管上下文达到提前压缩阈值：估算 ${beforeTokens} tokens ≥ 阈值 ${effectiveInfo.effective}（模型窗口 ${contextWindow}${effectiveInfo.clamped ? '；已按模型安全阈值缩短' : ''}），主管空闲，开始压缩。`)
      const result = await compaction.compactNow(agent, inFlightController.signal)
      let afterTokens = null
      try {
        const after = Number(tokenMeter.measure(session).totalTokens)
        if (Number.isFinite(after)) afterTokens = after
      } catch {}
      const finishedAt = now()
      const succeeded = result !== null && result !== undefined
      const stillAbove = afterTokens !== null && afterTokens >= effectiveInfo.effective
      record.nextAllowedAt = finishedAt + (succeeded && !stillAbove ? cooldownMs : retryBackoffMs)
      record.lastAttemptAt = startedAt
      record.lastResultAt = finishedAt
      record.lastBeforeTokens = beforeTokens
      record.lastAfterTokens = afterTokens
      record.lastError = null
      if (!succeeded) {
        logInfo(`主管上下文提前压缩没有产生可提交摘要（当前没有安全可压缩的历史）；${Math.round(retryBackoffMs / 60000)} 分钟内不重复尝试。`)
        recordDiagnostic('guard.noop', {
          totalTokens: beforeTokens,
          threshold: effectiveInfo.effective,
          afterTokens: afterTokens ?? 0,
        }, { level: 'warn' })
      } else {
        logInfo(`主管上下文提前压缩完成：${beforeTokens} → ${afterTokens ?? '未知'} tokens${stillAbove ? '（仍高于阈值，进入冷却）' : ''}。`)
        recordDiagnostic('guard.compacted', {
          totalTokens: beforeTokens,
          afterTokens: afterTokens ?? 0,
          threshold: effectiveInfo.effective,
          shadowedTokenCount: Number.isFinite(result?.shadowedTokenCount) ? result.shadowedTokenCount : 0,
          stillAbove: stillAbove === true,
        }, { level: 'info' })
      }
      last = {
        ...base,
        action: succeeded ? 'compacted' : 'no-op',
        totalTokens: beforeTokens,
        afterTokens,
        stillAboveThreshold: stillAbove,
        ...(Number.isFinite(result?.shadowedTokenCount) ? { shadowedTokenCount: result.shadowedTokenCount } : {}),
        at: finishedAt,
      }
      return last
    } catch (error) {
      const finishedAt = now()
      const message = errorText(error)
      const busy = error?.code === 'busy' || /idle agent|already active|already maintenance/i.test(message)
      if (busy) {
        record.nextAllowedAt = finishedAt + 5000
        recordDiagnostic('guard.busy', { totalTokens: beforeTokens, reason: 'agent-busy' }, { level: 'warn' })
        last = { ...base, action: 'busy', totalTokens: beforeTokens, at: finishedAt }
        return last
      }
      record.nextAllowedAt = finishedAt + errorBackoffMs
      record.lastAttemptAt = startedAt
      record.lastError = message
      logWarn(`主管上下文提前压缩失败：${message}；${Math.round(errorBackoffMs / 60000)} 分钟内不重复尝试。`)
      recordDiagnostic('guard.failed', {
        totalTokens: beforeTokens,
        errorCode: error?.code || error?.name || 'error',
      }, { level: 'error' })
      last = { ...base, action: 'failed', totalTokens: beforeTokens, error: message, at: finishedAt }
      return last
    } finally {
      inFlight = false
      inFlightController = null
    }
  }

  function dispose() {
    disposed = true
    if (scheduled !== null) {
      clearTimeout(scheduled)
      scheduled = null
    }
    scheduledAgent = null
    try { inFlightController?.abort() } catch {}
  }

  function getState() {
    return { ...(last ?? {}), inFlight, disposed, ...(windowWarning ? { windowWarning } : {}) }
  }

  return { schedule, checkNow, dispose, getState }
}
