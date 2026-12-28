/**
 * Native notification delivery for messages sent from the supervisor to a
 * managed work session.
 *
 * The official public path is resolveAgent(worker) -> createUserMessage
 * (custom non-user source) -> agent.followup for queue mode / agent.steer for
 * steer mode. A stable `[Supervisor message]` prefix is always kept in the
 * model-visible text because provider adapters do not receive the source
 * metadata. Any pre-acceptance failure falls back to the historical
 * sessionController.prompt path in the same mode. A per-message ledger plus a
 * stable prompt requestId prevents retries from enqueueing twice.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readConfigValue, stateDir } from './store.js'
import { recordDiagnostic } from './diagnostics.js'

export const DEFAULT_MESSAGE_NOTIFICATION = true
export const MESSAGE_SOURCE_KIND = 'supervisor-message'
export const MESSAGE_SOURCE_FORM = 'notice'
export const MESSAGE_SOURCE_SUMMARY = 'Message from the supervisor'
export const SUPERVISOR_MESSAGE_PREFIX = '[Supervisor message]'
export const MAX_MESSAGE_DELIVERIES = 500

let runtimeMessageNotification = DEFAULT_MESSAGE_NOTIFICATION

function errorCode(error) {
  const code = error?.code || error?.name
  return typeof code === 'string' && code !== '' ? code.slice(0, 60) : 'error'
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Read the Host row's default-true switch and publish it to preset tool code. */
export function applyMessageNotificationSetting(config) {
  runtimeMessageNotification = readConfigValue(config?.messageNotification, DEFAULT_MESSAGE_NOTIFICATION) !== false
  return runtimeMessageNotification
}

export function resolveMessageNotificationSetting(config, fallback = runtimeMessageNotification) {
  const value = readConfigValue(config?.messageNotification, undefined)
  if (value === undefined) return fallback !== false
  return value !== false
}

export function formatSupervisorMessage(text) {
  return `${SUPERVISOR_MESSAGE_PREFIX}\n${text}`
}

export function requireMessageCallId(exec) {
  const callId = typeof exec?.callId === 'string' ? exec.callId.trim() : ''
  if (callId === '') throw new Error('Message identity is unavailable: exec.callId is missing; no message action was executed.')
  return callId
}

/** Stable identity: one supervisor tool call + one target worker session. */
export function messageIdentityFor(exec, workerSessionId) {
  const callId = requireMessageCallId(exec)
  const worker = typeof workerSessionId === 'string' ? workerSessionId.trim() : ''
  if (worker === '') throw new Error('Message identity is unavailable: target session id is missing; the message was not sent.')
  const digest = createHash('sha256').update(`${worker}\u0000${callId}`).digest('hex').slice(0, 32)
  return { deliveryId: `message-${digest}`, requestId: `supervisor-message-${digest}` }
}

export function messageDeliveriesFile() {
  return path.join(stateDir(), 'message-deliveries.json')
}

function normalizeDelivery(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const deliveryId = typeof entry.deliveryId === 'string' ? entry.deliveryId.trim() : ''
  if (deliveryId === '') return null
  const messageId = typeof entry.messageId === 'string' ? entry.messageId.trim().slice(0, 300) : ''
  const rpcId = typeof entry.rpcId === 'string' ? entry.rpcId.trim().slice(0, 300) : ''
  const status = typeof entry.status === 'string' ? entry.status.trim().slice(0, 40) : ''
  return {
    deliveryId,
    deliveredAt: Number.isFinite(Number(entry.deliveredAt)) ? Number(entry.deliveredAt) : 0,
    method: typeof entry.method === 'string' ? entry.method.slice(0, 40) : '',
    mode: entry.mode === 'steer' ? 'steer' : 'queue',
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
    supervisorId: typeof entry.supervisorId === 'string' ? entry.supervisorId : '',
    ...(messageId ? { messageId } : {}),
    ...(rpcId ? { rpcId } : {}),
    ...(status ? { status } : {}),
  }
}

function readLedgerFile(file) {
  try {
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.deliveries)) return null
    return parsed.deliveries.map(normalizeDelivery).filter(Boolean)
  } catch {
    return null
  }
}

export function loadMessageDeliveries() {
  const file = messageDeliveriesFile()
  const main = readLedgerFile(file)
  if (main !== null) return main
  const backup = readLedgerFile(`${file}.bak`)
  return backup !== null ? backup : []
}

export function findMessageDelivery(deliveryId, sessionId = null) {
  if (typeof deliveryId !== 'string' || deliveryId.trim() === '') return null
  const scope = sessionId === null ? null : String(sessionId)
  return loadMessageDeliveries().find(entry => entry.deliveryId === deliveryId
    && (scope === null || entry.sessionId === scope)) ?? null
}

let ledgerSeq = 0

function writeDurableDirect(file, text) {
  let fd
  try {
    fd = fs.openSync(file, 'w')
    fs.writeFileSync(fd, text, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

export function rememberMessageDelivery(entry) {
  const normalized = normalizeDelivery(entry)
  if (!normalized) throw new Error('Invalid message delivery ledger entry')
  const existing = loadMessageDeliveries().filter(item => item.deliveryId !== normalized.deliveryId)
  existing.push(normalized)
  const deliveries = existing.slice(-MAX_MESSAGE_DELIVERIES)
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = messageDeliveriesFile()
  const tmp = `${file}.${process.pid}.${Date.now()}.${++ledgerSeq}.tmp`
  const json = JSON.stringify({ version: 1, deliveries }, null, 2)
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    fs.writeFileSync(fd, json, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  try {
    if (fs.existsSync(file) && readLedgerFile(file) !== null) {
      try { fs.copyFileSync(file, `${file}.bak`) } catch {}
    }
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      if (error?.code && !['EPERM', 'EEXIST', 'EBUSY', 'EACCES'].includes(error.code)) throw error
      try { writeDurableDirect(file, json) } finally {
        try { fs.unlinkSync(tmp) } catch {}
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
  return normalized
}

/**
 * Update queue correlation fields on an existing delivery ledger entry.
 * Content is never stored here. Returns the normalized entry, or null when
 * the delivery id is unknown or not writable.
 */
export function updateMessageDelivery(deliveryId, patch = {}) {
  const id = typeof deliveryId === 'string' ? deliveryId.trim() : ''
  if (id === '') return null
  const existing = findMessageDelivery(id)
  if (!existing) return null
  const next = { ...existing }
  if (Object.prototype.hasOwnProperty.call(patch, 'messageId')) {
    if (patch.messageId === null) delete next.messageId
    else if (typeof patch.messageId === 'string' && patch.messageId.trim() !== '') next.messageId = patch.messageId.trim()
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'rpcId')) {
    if (patch.rpcId === null) delete next.rpcId
    else if (typeof patch.rpcId === 'string' && patch.rpcId.trim() !== '') next.rpcId = patch.rpcId.trim()
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
    if (patch.status === null) delete next.status
    else if (typeof patch.status === 'string' && patch.status.trim() !== '') next.status = patch.status.trim()
  }
  if (patch.mode === 'queue' || patch.mode === 'steer') next.mode = patch.mode
  return rememberMessageDelivery(next)
}

function unwrapAgent(result) {
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw result.error instanceof Error ? result.error : new Error(String(result.error))
  }
  const agent = result && typeof result === 'object' && 'agent' in result ? result.agent : result
  if (!agent || typeof agent !== 'object') throw new Error('Worker agent is unavailable')
  return agent
}

async function resolveWorkerAgent(ctx, sessionId, options) {
  if (typeof options?.resolveAgent === 'function') {
    return unwrapAgent(await options.resolveAgent(sessionId))
  }
  const resolve = ctx?.sessionController?.resolveAgent
  if (typeof resolve !== 'function') throw new Error('sessionController.resolveAgent is unavailable')
  return unwrapAgent(await resolve.call(ctx.sessionController, sessionId))
}

async function loadDefaultMessageFactory(ctx) {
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
        try {
          const module = await import(pathToFileURL(path.join(dshScope, relative)).href)
          if (typeof module?.createUserMessage === 'function') return module.createUserMessage
        } catch {}
      }
    }
  } catch {}
  throw new Error('createUserMessage is unavailable')
}

async function resolveMessageFactory(ctx, options) {
  if (typeof options?.createUserMessage === 'function') return options.createUserMessage
  if (typeof options?.loadMessageFactory === 'function') {
    const loaded = await options.loadMessageFactory()
    if (typeof loaded === 'function') return loaded
    throw new Error('createUserMessage is unavailable')
  }
  return loadDefaultMessageFactory(ctx)
}

function messagePendingInInbox(agent, messageId) {
  if (typeof messageId !== 'string' || messageId === '') return false
  for (const key of ['nextTurn', 'nextStep']) {
    let queue
    try { queue = agent?.inbox?.[key] } catch { continue }
    const items = Array.isArray(queue) ? queue : (Array.isArray(queue?.items) ? queue.items : null)
    if (items?.some(item => item?.id === messageId)) return true
  }
  return false
}

/**
 * Deliver one message as a non-user notification through the live Agent API.
 * Throws before accepting on failure so the caller can fall back to prompt.
 */
export async function deliverMessageNotification(ctx, options = {}) {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  const text = typeof options.text === 'string' ? options.text : ''
  const mode = options.mode === 'steer' ? 'steer' : 'queue'
  if (sessionId === '') throw new Error('Missing worker session id')
  if (text.trim() === '') throw new Error('Missing supervisor message text')
  const agent = await resolveWorkerAgent(ctx, sessionId, options)
  const method = mode === 'steer' ? 'steer' : 'followup'
  if (typeof agent[method] !== 'function') {
    throw new Error(`Worker agent cannot accept ${mode === 'steer' ? 'steering input' : 'a follow-up'}`)
  }
  const factory = await resolveMessageFactory(ctx, options)
  if (typeof factory !== 'function') throw new Error('createUserMessage is unavailable')
  const message = factory({
    content: [{ type: 'text', text }],
    source: {
      kind: MESSAGE_SOURCE_KIND,
      form: MESSAGE_SOURCE_FORM,
      summary: MESSAGE_SOURCE_SUMMARY,
    },
  })
  if (!message) throw new Error('createUserMessage returned no message')
  try {
    agent[method](message)
  } catch (error) {
    // A failed wake/persistence call may already have appended the message.
    // Never fall back (and duplicate it) when it is still in the durable inbox.
    if (messagePendingInInbox(agent, message.id)) {
      try { agent.wake?.() } catch {}
    } else {
      throw error
    }
  }
  try {
    const sessions = ctx?.get?.('sessions')
    if (typeof sessions?.flush === 'function' && agent.session) {
      await Promise.resolve(sessions.flush(agent.session)).catch(() => {})
    }
  } catch {}
  return { messageId: typeof message.id === 'string' ? message.id : null, sourceKind: MESSAGE_SOURCE_KIND }
}

/**
 * Deliver a supervisor-to-worker message with notification, fallback,
 * deduplication and bounded ledger recording. Throws only when both the
 * notification path and the prompt fallback fail (or no valid identity exists).
 */
export async function deliverWorkerMessage(ctx, options = {}) {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  const rawText = typeof options.text === 'string' ? options.text : ''
  const mode = options.mode === 'steer' ? 'steer' : 'queue'
  if (sessionId === '') throw new Error('Message delivery requires a target session id')
  if (rawText.trim() === '') throw new Error('Message delivery requires non-empty text')
  const identity = messageIdentityFor(options.exec, sessionId)
  const existing = findMessageDelivery(identity.deliveryId, sessionId)
  if (existing) {
    return {
      ok: true,
      deduplicated: true,
      method: 'already-delivered',
      deliveryId: identity.deliveryId,
      requestId: identity.requestId,
      ...(existing.messageId ? { messageId: existing.messageId } : {}),
      ...(existing.rpcId ? { rpcId: existing.rpcId } : {}),
      ...(existing.status ? { status: existing.status } : {}),
    }
  }
  const notificationEnabled = options.notificationEnabled === true
  const text = formatSupervisorMessage(rawText)
  let method = notificationEnabled ? 'notification' : 'prompt'
  let delivered = false
  let messageId = null
  let rpcId = null
  if (notificationEnabled) {
    try {
      const accepted = await deliverMessageNotification(ctx, {
        sessionId,
        text,
        mode,
        ...(options.notificationOptions ?? {}),
      })
      if (typeof accepted?.messageId === 'string' && accepted.messageId !== '') messageId = accepted.messageId
      delivered = true
    } catch (error) {
      method = 'prompt-fallback'
      recordDiagnostic('message.notification_failed', {
        operation: 'message',
        mode,
        errorCode: errorCode(error),
      }, { level: 'warn' })
      try { ctx.logger?.warn?.(`[dsh-supervisor-lite] message notification delivery failed (${errorCode(error)}); falling back to sessionController.prompt`) } catch {}
    }
  }
  if (!delivered) {
    const prompt = ctx?.sessionController?.prompt
    if (typeof prompt !== 'function') {
      recordDiagnostic('message.delivery_failed', { operation: 'message', mode, errorCode: 'prompt-unavailable' }, { level: 'error' })
      throw new Error('Failed to deliver the supervisor message: sessionController.prompt is unavailable')
    }
    try {
      await prompt.call(ctx.sessionController, {
        requestId: identity.requestId,
        sessionId,
        mode,
        content: [{ type: 'text', text }],
      }, options.signal ?? new AbortController().signal)
      rpcId = identity.requestId
      delivered = true
    } catch (error) {
      recordDiagnostic('message.delivery_failed', { operation: 'message', mode, errorCode: errorCode(error) }, { level: 'error' })
      throw new Error(errorMessage(error))
    }
  }
  const deliveredAt = Date.now()
  const status = mode === 'steer' ? 'steering' : 'queued'
  let ledgerWarning = ''
  try {
    rememberMessageDelivery({
      deliveryId: identity.deliveryId,
      deliveredAt,
      method,
      mode,
      sessionId,
      supervisorId: typeof options.supervisorId === 'string' ? options.supervisorId : '',
      ...(messageId ? { messageId } : {}),
      ...(rpcId ? { rpcId } : {}),
      status,
    })
  } catch (error) {
    ledgerWarning = errorCode(error)
    recordDiagnostic('message.ledger_failed', { operation: 'message', mode, errorCode: ledgerWarning }, { level: 'warn' })
    try { ctx.logger?.warn?.(`[dsh-supervisor-lite] could not record message delivery (${ledgerWarning})`) } catch {}
  }
  if (method === 'prompt-fallback') {
    recordDiagnostic('message.prompt_fallback', { operation: 'message', mode, recovered: true }, { level: 'warn' })
  }
  return {
    ok: true,
    deduplicated: false,
    method,
    deliveryId: identity.deliveryId,
    requestId: identity.requestId,
    ...(messageId ? { messageId } : {}),
    ...(rpcId ? { rpcId } : {}),
    status,
    ...(ledgerWarning ? { ledgerWarning } : {}),
  }
}
