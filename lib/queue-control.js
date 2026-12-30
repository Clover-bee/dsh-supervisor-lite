/**
 * Read-only and ownership helpers for supervisor-authored pending messages.
 *
 * Live queues come from the Agent inbox; cold sessions are inspected only via
 * the Session's inbox projection. Nothing here calls resolveAgent: mutations
 * delegate to sessionController.updateQueue/resumeQueue, which own resume
 * semantics and its side effects.
 */
import {
  MESSAGE_SOURCE_KIND,
  SUPERVISOR_MESSAGE_PREFIX,
  formatSupervisorMessage,
} from './message-delivery.js'
import { FieldValidationError, tooLongMessage } from './validation-errors.js'

export const QUEUE_ACTIONS = Object.freeze(['list', 'remove', 'steer', 'edit', 'resume'])
export const QUEUE_LIST_SUMMARY_CHARS = 160
export const QUEUE_EDIT_MAX_CHARS = 20000

/** Optional Host service: older DSH builds may not expose ctx.agents. */
export function agentsOf(ctx) {
  try {
    const agents = ctx?.get?.('agents')
    if (agents !== undefined && agents !== null) return agents
  } catch {}
  try {
    const agents = ctx?.agents
    if (agents !== undefined && agents !== null) return agents
  } catch {}
  return undefined
}

function messageTextOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

export function queueMessageId(message) {
  return typeof message?.id === 'string' && message.id.trim() !== '' ? message.id.trim() : null
}

export function queueMessageRpcId(message) {
  for (const candidate of [message?.rpcId, message?.source?.rpcId, message?.source?.requestId]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

function visibleSupervisorBody(message) {
  const raw = messageTextOf(message)
  let body = raw
  if (body.startsWith(SUPERVISOR_MESSAGE_PREFIX)) {
    const rest = body.slice(SUPERVISOR_MESSAGE_PREFIX.length)
    if (rest === '' || /^\s/.test(rest)) body = rest
  }
  return body.replace(/^\s+/, '').replace(/\s+$/, '')
}

function summaryOf(body) {
  const characters = Array.from(body)
  const total = characters.length
  if (total <= QUEUE_LIST_SUMMARY_CHARS) return { characters: total, summary: body }
  return {
    characters: total,
    summary: `${characters.slice(0, QUEUE_LIST_SUMMARY_CHARS).join('')}…`,
  }
}

function isoTime(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value <= 0) return null
  try { return new Date(value).toISOString() } catch { return null }
}

/**
 * Accept an edit body and keep exactly one supervisor prefix. The returned
 * content is a text-only block array suitable for sessionController.updateQueue.
 */
export function normalizeQueueEditText(input) {
  if (typeof input !== 'string') throw new FieldValidationError('text must be a string')
  let body = input.replace(/\r\n?/g, '\n').trim()
  if (body.startsWith(SUPERVISOR_MESSAGE_PREFIX)) {
    const rest = body.slice(SUPERVISOR_MESSAGE_PREFIX.length)
    if (rest === '' || /^\s/.test(rest)) body = rest.trim()
  }
  if (body === '') throw new FieldValidationError('text must not be empty')
  const editLength = Array.from(body).length
  if (editLength > QUEUE_EDIT_MAX_CHARS) {
    throw new FieldValidationError(tooLongMessage('text', QUEUE_EDIT_MAX_CHARS, editLength))
  }
  const text = formatSupervisorMessage(body)
  return { body, text, content: [{ type: 'text', text }] }
}

function inboxEntries(messages) {
  if (!Array.isArray(messages)) return null
  return messages
    .filter(message => message && typeof message === 'object')
    .map(message => ({ id: queueMessageId(message), message }))
}

/**
 * Read pending messages without activating a cold Session. A live Agent is
 * preferred; otherwise only the read-only inbox projection is consulted.
 * A missing/invalid inbox is reported as unavailable, never as empty.
 */
export async function readPendingQueue(ctx, sessionId, options = {}) {
  const agents = agentsOf(ctx)
  let agent
  if (agents && typeof agents.get === 'function') {
    try { agent = agents.get(sessionId) } catch { agent = undefined }
  }
  if (agent) {
    let inbox
    try { inbox = agent.inbox } catch {}
    if (inbox && Array.isArray(inbox.nextTurn) && Array.isArray(inbox.nextStep)) {
      return {
        ok: true,
        source: 'live',
        live: true,
        agentStatus: typeof agent.status === 'string' ? agent.status : null,
        queued: inboxEntries(inbox.nextTurn) ?? [],
        steering: inboxEntries(inbox.nextStep) ?? [],
      }
    }
    return { ok: false, code: 'queue-unavailable', live: true, error: 'The live Agent inbox is unavailable; the queue state is unknown.' }
  }
  if (options.allowProjection === false) {
    return { ok: false, code: 'queue-unavailable', live: false, error: 'No live Agent is available; the queue state is unknown.' }
  }
  const projections = ctx?.sessionController?.projections
  if (typeof projections !== 'function') {
    return { ok: false, code: 'queue-unavailable', live: false, error: 'No live Agent or read-only inbox projection is available; the queue state is unknown.' }
  }
  let projection
  try {
    const signal = options.signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(3000) : undefined)
    projection = await projections.call(ctx.sessionController, { sessionId }, signal)
  } catch {
    return { ok: false, code: 'queue-unavailable', live: false, error: 'The read-only inbox projection could not be read; the queue state is unknown.' }
  }
  const wireInbox = projection?.values?.inbox
  if (!wireInbox || typeof wireInbox !== 'object') {
    return { ok: false, code: 'queue-unavailable', live: false, error: 'The read-only inbox projection is unavailable; the queue state is unknown.' }
  }
  const queued = inboxEntries(wireInbox['next-turn'])
  const steering = inboxEntries(wireInbox['next-step'])
  if (queued === null || steering === null) {
    return { ok: false, code: 'queue-unavailable', live: false, error: 'The read-only inbox projection is incomplete; the queue state is unknown.' }
  }
  return { ok: true, source: 'projection', live: false, agentStatus: null, queued, steering }
}

/**
 * Ownership is conservative: a known supervisor source kind, or an exact
 * match to this supervisor's ledger messageId/rpcId. Unknown items are not
 * owned. Queue item content is never used for identity.
 */
export function classifyQueueMessage(message, options = {}) {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
  const supervisorId = typeof options.supervisorId === 'string' ? options.supervisorId : ''
  const ledger = Array.isArray(options.ledger) ? options.ledger : []
  const messageId = queueMessageId(message)
  const rpcId = queueMessageRpcId(message)
  const sourceKind = typeof message?.source?.kind === 'string' ? message.source.kind : ''
  let ledgerEntry = null
  for (const entry of ledger) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.sessionId !== 'string' || entry.sessionId !== sessionId) continue
    if (supervisorId && typeof entry.supervisorId === 'string' && entry.supervisorId !== '' && entry.supervisorId !== supervisorId) continue
    if ((messageId && entry.messageId === messageId) || (rpcId && entry.rpcId === rpcId)) {
      ledgerEntry = entry
      break
    }
  }
  return {
    owned: sourceKind === MESSAGE_SOURCE_KIND || ledgerEntry !== null,
    messageId,
    rpcId,
    sourceKind,
    entry: ledgerEntry,
  }
}

/** Flatten a snapshot with actual placement and the real full-queue position. */
export function queueEntries(snapshot) {
  const entries = []
  for (let index = 0; index < snapshot.queued.length; index += 1) {
    entries.push({ ...snapshot.queued[index], status: 'queued', position: index + 1 })
  }
  for (const entry of snapshot.steering) entries.push({ ...entry, status: 'steering' })
  return entries
}

export function findQueueEntry(snapshot, itemId) {
  if (typeof itemId !== 'string' || itemId === '') return null
  return queueEntries(snapshot).find(entry => entry.id === itemId) ?? null
}

/**
 * Build the public list view. Only owned messages appear as items; other
 * pending messages contribute a count and never text or ids.
 */
export function buildQueueListView(snapshot, options = {}) {
  const items = []
  let queuedOwned = 0
  let steeringOwned = 0
  let otherPending = 0
  for (const entry of queueEntries(snapshot)) {
    const ownership = classifyQueueMessage(entry.message, options)
    if (!ownership.owned) {
      otherPending += 1
      continue
    }
    if (entry.status === 'queued') queuedOwned += 1
    else steeringOwned += 1
    const body = visibleSupervisorBody(entry.message)
    const summarized = summaryOf(body)
    const deliveredAt = isoTime(ownership.entry?.deliveredAt)
    items.push({
      itemId: entry.id,
      status: entry.status,
      ...(entry.status === 'queued' ? { position: entry.position } : {}),
      characters: summarized.characters,
      ...(deliveredAt ? { deliveredAt } : {}),
      ...(options.full === true ? { text: body } : { summary: summarized.summary }),
    })
  }
  return {
    items,
    supervisorPending: queuedOwned + steeringOwned,
    queued: queuedOwned,
    steering: steeringOwned,
    otherPending,
  }
}

/**
 * Return a compact queue suffix for a send/report receipt after delivery.
 * Null means there is no supervisor queue to mention (idle direct delivery or
 * no pending supervisor messages).
 */
export function buildDeliveryQueueReceipt(snapshot, delivery, options = {}) {
  if (!snapshot?.ok) {
    return { state: 'unknown', supervisorPending: null }
  }
  const messageId = typeof delivery?.messageId === 'string' && delivery.messageId !== '' ? delivery.messageId : null
  const rpcId = typeof delivery?.rpcId === 'string' && delivery.rpcId !== '' ? delivery.rpcId : null
  let found = null
  let ownedCount = 0
  for (const entry of queueEntries(snapshot)) {
    const ownership = classifyQueueMessage(entry.message, options)
    const ours = Boolean((messageId && entry.id === messageId) || (rpcId && queueMessageRpcId(entry.message) === rpcId))
    if (ownership.owned || ours) ownedCount += 1
    if (ours && !found) found = entry
  }
  if (found) {
    return {
      state: found.status,
      ...(found.status === 'queued' ? { position: found.position } : {}),
      supervisorPending: ownedCount,
    }
  }
  if (ownedCount > 0) return { state: 'not-pending', supervisorPending: ownedCount }
  return null
}

function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * If a future DSH changes an item's MessageId during edit/steer, recover the
 * single new owned item with the same source and expected content. Anything
 * ambiguous is left alone rather than guessed into a ledger mapping.
 */
export function findRelocatedQueueMessage(before, after, options = {}) {
  if (!after?.ok) return null
  const knownIds = new Set(queueEntries(before).map(entry => entry.id).filter(Boolean))
  const expectedContent = stableValue(options.expectedContent)
  const expectedSource = stableValue(options.expectedSource ?? null)
  const candidates = queueEntries(after).filter(entry => {
    if (!entry.id || knownIds.has(entry.id)) return false
    if (!classifyQueueMessage(entry.message, options).owned) return false
    return stableValue(entry.message?.content) === expectedContent
      && stableValue(entry.message?.source ?? null) === expectedSource
  })
  return candidates.length === 1 ? candidates[0] : null
}

function oneLine(value, max = 240) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Compact text rendering for the supervisor_queue tool. */
export function renderQueueResult(value) {
  if (!value || typeof value !== 'object') return 'No queue result was returned.'
  const target = `${oneLine(value.title || value.sessionId || 'session')} (id=${oneLine(value.sessionId || 'unknown')})`
  if (!value.ok) {
    return `Queue ${oneLine(value.action || 'operation')} for session ${target} did not succeed (${oneLine(value.code || 'error')}): ${oneLine(value.error || 'No details were returned.', 500)}${value.warning ? ` Warning: ${oneLine(value.warning, 400)}` : ''}`
  }
  const warning = value.warning ? ` Warning: ${oneLine(value.warning, 400)}` : ''
  if (value.action === 'list') {
    const header = [
      `Queue for session ${target} (source=${oneLine(value.source || 'unknown')})`,
      `supervisor pending=${value.supervisorPending ?? 0} (queued=${value.queued ?? 0}, steering=${value.steering ?? 0})`,
      ...(value.otherPending > 0 ? [`other pending=${value.otherPending} (not shown and not manageable here)`] : []),
    ].join('; ')
    const lines = [header]
    for (const item of value.items ?? []) {
      const meta = [
        `[${item.status}${item.status === 'queued' && item.position ? ` #${item.position}` : ''}]`,
        `id=${oneLine(item.itemId)}`,
        ...(item.deliveredAt ? [`at=${oneLine(item.deliveredAt)}`] : []),
        `chars=${item.characters ?? 0}`,
      ].join(' ')
      lines.push(`- ${meta}`)
      lines.push(`  ${JSON.stringify(item.text !== undefined ? item.text : item.summary ?? '')}`)
    }
    if ((value.items ?? []).length === 0) lines.push('- no pending supervisor messages')
    return `${lines.join('\n')}${warning}`
  }
  const targetId = value.itemId ? ` id=${oneLine(value.itemId)}` : ''
  if (value.action === 'remove') return `Removed pending supervisor message${targetId} from session ${target}; it will not run.${warning}`
  if (value.action === 'resume') return `Resumed pending queue for session ${target} (queued=${value.queued ?? 0}, steering=${value.steering ?? 0} pending before resume).${warning}`
  if (value.action === 'steer') {
    if (value.status === 'steering') {
      const changed = value.previousItemId ? `; ledger mapping refreshed from id=${oneLine(value.previousItemId)}` : ''
      return `Promoted supervisor message${targetId} to steering (next step) in session ${target}${changed}.${warning}`
    }
    if (value.status === 'queued') return `DSH accepted the steering request for supervisor message${targetId} in session ${target}, but the item is still queued; no further action was taken.${warning}`
    if (value.status === 'not-pending') return `The steering request for supervisor message${targetId} in session ${target} was accepted, but the item is no longer pending (already claimed or removed).${warning}`
    return `The steering request for supervisor message${targetId} in session ${target} was accepted; pending queue state is unavailable.${warning}`
  }
  if (value.action === 'edit') {
    if (value.status === 'queued' || value.status === 'steering') {
      const changed = value.previousItemId ? `; ledger mapping refreshed from id=${oneLine(value.previousItemId)}` : ''
      return `Edited supervisor message${targetId} in session ${target}; status=${value.status}${changed}. The [Supervisor message] prefix was kept.${warning}`
    }
    if (value.status === 'not-pending') return `Edited supervisor message${targetId} in session ${target}; it is no longer pending (already claimed or removed). The [Supervisor message] prefix was kept.${warning}`
    return `Edited supervisor message${targetId} in session ${target}; pending queue state is unavailable. The [Supervisor message] prefix was kept.${warning}`
  }
  return `Queue action ${oneLine(value.action)} completed for session ${target}.${warning}`
}
