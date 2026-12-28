/**
 * Permission approvals for supervisor-managed workers.
 *
 * New workers follow DSH permissions unless the user chooses workerPermission
 * (or the legacy workerAutoReview switch). When a worker's permission mode
 * asks for approval (including when DSH's experimental Auto review is enabled),
 * the request is not shown to the user as a click-card. It is sent to the
 * supervisor as a [Permission approval request]; the supervisor LLM decides
 * once through supervisor_decide_approval (allow once / deny). If the
 * supervisor is unreachable or does not decide in time, the same ticket falls
 * back to one native user question card inside the supervisor Session (fail
 * closed).
 *
 * Unmanaged Sessions, and all Sessions when the live supervisorApprovalRouting
 * switch is off, fall through to DSH's normal approval answerers.
 */
import { randomUUID } from 'node:crypto'
import { loadState } from './store.js'
import { recordDiagnostic } from './diagnostics.js'
import { readOnlyWorkerBlock } from './session-overrides.js'
import {
  deliverApprovalNotification,
  isApprovalNotificationEnabled,
  resolveApprovalSupervisorAgent,
} from './approval-notification.js'

export const TOOL_APPROVAL = 'supervisor_decide_approval'
export const APPROVAL_QUESTION_ID = 'supervisor-worker-approval'
export const APPROVAL_ALLOW = '允许一次'
export const APPROVAL_REJECT = '拒绝'
export const DEFAULT_SUPERVISOR_WAIT_MS = 180000

// Share pending tickets across every loaded copy of this module. DSH can load a
// fresh plugin module graph while an older approval handler is still awaiting a
// decision; both instances must see the same ticket and resolve function.
const PENDING_KEY = Symbol.for('dsh-supervisor-lite.approvalPending.v1')
const pending = (() => {
  try {
    const existing = globalThis[PENDING_KEY]
    if (existing instanceof Map) return existing
    const created = new Map()
    globalThis[PENDING_KEY] = created
    return created
  } catch {
    return new Map()
  }
})()

export function listPendingApprovals() {
  return [...pending.values()].map(item => ({
    id: item.id,
    workerId: item.workerId,
    workerTitle: item.workerTitle,
    toolName: item.toolName,
    stage: item.stage,
    createdAt: item.createdAt,
  }))
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function localizedReason(request) {
  const direct = text(request?.reason)
  if (direct !== '') return direct
  const display = request?.displayReason
  if (display && typeof display === 'object') {
    for (const key of ['zh', 'zh-CN', 'en']) {
      const value = text(display[key])
      if (value !== '') return value
    }
  }
  return '未提供具体说明'
}

function reasonLines(request) {
  const lines = []
  const audit = text(request?.reason)
  if (audit !== '') lines.push(`Review/approval reason: ${audit}`)
  const display = request?.displayReason
  if (display && typeof display === 'object') {
    const zh = text(display.zh) || text(display['zh-CN'])
    if (zh !== '' && zh !== audit) lines.push(`Chinese explanation: ${zh}`)
  }
  if (lines.length === 0) lines.push('Review/approval reason: No specific explanation provided')
  return lines
}

function shortToolName(name) {
  const value = text(name)
  return value === '' ? 'unknown tool' : value
}

function recordReadOnlyRejection(request, ticket, decision, info, extra = {}) {
  try {
    const callId = request?.callId === undefined || request?.callId === null
      ? ''
      : String(request.callId).trim()
    recordDiagnostic('approval.read_only_rejected', {
      workerId: ticket?.workerId ?? String(request?.agent?.id ?? ''),
      toolName: ticket?.toolName ?? shortToolName(request?.toolName),
      ...(callId === '' ? {} : { callId }),
      decision,
      ...(info?.live ? { liveReadOnly: true } : {}),
      ...(info?.pinned ? { pinnedReadOnly: true } : {}),
      ...extra,
    }, { level: 'info' })
  } catch {}
}

/** Pull the exact pending tool call (name + arguments) from the worker log. */
function toolCallInfo(request) {
  const rawCallId = request?.callId
  const callId = rawCallId === undefined || rawCallId === null ? '' : String(rawCallId).trim()
  if (callId === '') {
    return {
      toolName: shortToolName(request?.toolName),
      argumentsText: '(arguments not recorded: approval request has no call id)',
    }
  }
  let found = null
  try {
    const session = request?.agent?.session
    const events = session?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event?.type !== 'tool/call' || !event.data) continue
      if (String(event.data.callId) !== callId) continue
      found = event.data
      break
    }
  } catch {}
  const toolName = shortToolName(found?.name || request?.toolName)
  let argumentsText = ''
  if (typeof found?.arguments === 'string') argumentsText = found.arguments
  else if (found?.arguments !== undefined) {
    try { argumentsText = JSON.stringify(found.arguments) } catch { argumentsText = String(found.arguments) }
  }
  return { toolName, argumentsText: argumentsText === '' ? '(arguments not recorded)' : argumentsText }
}

function supervisorNotice(ticket) {
  return [
    '[Permission approval request]',
    `Approval ID: ${ticket.id}`,
    `Worker session: ${ticket.workerTitle} (${ticket.workerId})`,
    `Requested tool: ${ticket.toolName}`,
    ...reasonLines(ticket.request),
    'Note: The review/approval reason is text produced by DSH automated review and may not match the actual call arguments; use the "Pending call arguments" as the source of truth and judge for yourself.',
    `Pending call arguments: ${ticket.argumentsText}`,
    '',
    'This worker session is paused before this tool call, waiting for you to decide whether to allow this call only (allow once).',
    `Decide now and call ${TOOL_APPROVAL}: approval_id="${ticket.id}", decision="allow" or "deny", and write a brief reason.`,
    'Base your decision on the task, goals, scope and limits the user has explicitly given; allow only when the action, goal and scope are all authorized and genuinely necessary. Deny anything beyond authorization, with an unclear goal, highly sensitive/secret-leaking, privilege-escalating, or irreversibly destructive to existing data or external resources; when unsure, deny. Do not ask the user to confirm this approval, and do not reply to the user before deciding.',
    'allow permits only this call, not a lasting authorization; each subsequent call will still be reviewed/requested again.',
  ].join('\n')
}

async function notifySupervisor(ctx, ticket, log, options = {}) {
  const attempts = Number.isFinite(options.notifyAttempts)
    ? Math.max(1, Math.min(5, Math.floor(options.notifyAttempts)))
    : 3
  const retryDelayMs = Number.isFinite(options.notifyRetryDelayMs)
    ? Math.max(0, options.notifyRetryDelayMs)
    : 200
  const noticeText = supervisorNotice(ticket)
  let channel = options.notificationEnabled === undefined
    ? (isApprovalNotificationEnabled() ? 'notification' : 'prompt')
    : (options.notificationEnabled !== false ? 'notification' : 'prompt')
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (ticket.request?.signal?.aborted) return false
    try {
      if (channel === 'notification') {
        try {
          await deliverApprovalNotification(ctx, {
            ...options,
            supervisorId: ticket.supervisorId,
            text: noticeText,
            requestId: ticket.noticeRequestId,
          })
          try { log?.info?.(`[dsh-supervisor-lite] Forwarded approval ${ticket.id} (${ticket.toolName}) to the supervisor`) } catch {}
          if (attempt > 1) {
            try { log?.warn?.(`[dsh-supervisor-lite] Approval ${ticket.id} forwarded successfully on attempt ${attempt}`) } catch {}
          }
          return true
        } catch (notificationError) {
          // Fall back to the historical prompt channel for this and all later
          // retries. Staying on one channel after the first prompt attempt
          // lets DSH's stable requestId deduplicate a retry safely.
          channel = 'prompt'
          try {
            log?.warn?.(`[dsh-supervisor-lite] Approval notification for ${ticket.id} failed; falling back to sessionController.prompt: ${notificationError instanceof Error ? notificationError.message : String(notificationError)}`)
          } catch {}
        }
      }
      await ctx.sessionController.prompt({
        requestId: ticket.noticeRequestId,
        sessionId: ticket.supervisorId,
        mode: 'queue',
        content: [{ type: 'text', text: noticeText }],
      }, new AbortController().signal)
      try { log?.info?.(`[dsh-supervisor-lite] Forwarded approval ${ticket.id} (${ticket.toolName}) to the supervisor`) } catch {}
      if (attempt > 1) {
        try { log?.warn?.(`[dsh-supervisor-lite] Approval ${ticket.id} forwarded successfully on attempt ${attempt}`) } catch {}
      }
      return true
    } catch (error) {
      lastError = error
      if (attempt < attempts) {
        try { log?.warn?.(`[dsh-supervisor-lite] Forwarding approval ${ticket.id} to the supervisor failed on attempt ${attempt}, will retry: ${error instanceof Error ? error.message : String(error)}`) } catch {}
        if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      }
    }
  }
  try { log?.warn?.(`[dsh-supervisor-lite] Forwarding approval ${ticket.id} to the supervisor still failed after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`) } catch {}
  return false
}

function waitForSupervisor(request, ticket, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    let timer
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { request?.signal?.removeEventListener?.('abort', onAbort) } catch {}
      resolve(value)
    }
    const onAbort = () => finish('cancelled')
    if (request?.signal?.aborted) {
      finish('cancelled')
      return
    }
    timer = setTimeout(() => finish('timeout'), timeoutMs)
    try { request?.signal?.addEventListener?.('abort', onAbort, { once: true }) } catch {}
    ticket.resolve = outcome => {
      ticket.resolve = null
      finish(outcome)
    }
  })
}

function approvalQuestion(worker, request) {
  const workerTitle = text(worker?.title) || String(worker?.sessionId ?? '工作会话')
  const toolName = shortToolName(request?.toolName)
  const detail = localizedReason(request)
  const question = `工作会话「${workerTitle}」申请使用工具「${toolName}」的权限。`
  const detailText = [
    `来源：工作会话「${workerTitle}」（${worker.sessionId}）`,
    `请求工具：${toolName}`,
    `权限说明：${detail}`,
    '',
    '点「允许一次」仅放行本次工具调用，不会记住以后自动允许；点「拒绝」后本次调用被拒绝，工作会话会收到结果。这张卡只在主管未能自动决定时出现。',
  ].join('\n')
  return {
    id: APPROVAL_QUESTION_ID,
    header: '主管转呈审批',
    question,
    detail: detailText,
    options: [
      { label: APPROVAL_ALLOW, description: '仅允许这一次工具调用。' },
      { label: APPROVAL_REJECT, description: '拒绝这次工具调用，工作会话会收到拒绝结果。' },
    ],
    intent: {
      kind: 'approval',
      approve: APPROVAL_ALLOW,
      reject: APPROVAL_REJECT,
      subject: { name: workerTitle },
      display: {
        question: {
          en: `Worker session "${workerTitle}" requests permission to use ${toolName}.`,
          zh: question,
        },
        detail: { en: detailText, zh: detailText },
        approve: { en: 'Allow once', zh: APPROVAL_ALLOW },
      },
    },
  }
}

async function supervisorAgent(ctx, supervisorId) {
  return await resolveApprovalSupervisorAgent(ctx, supervisorId)
}

async function askHumanFallback(ctx, request, ticket, log) {
  let agent
  try {
    agent = await supervisorAgent(ctx, ticket.supervisorId)
  } catch (error) {
    try { log?.warn?.(`[dsh-supervisor-lite] Could not open the supervisor session to confirm the approval: ${error instanceof Error ? error.message : String(error)}`) } catch {}
    return 'unavailable'
  }
  try {
    const question = approvalQuestion(
      { sessionId: ticket.workerId, title: ticket.workerTitle },
      { toolName: ticket.toolName, reason: ticket.reason },
    )
    const answer = await ctx.userQuestions.ask({ agent, signal: request?.signal, questions: [question] })
    if (request?.signal?.aborted) return 'cancelled'
    const item = (answer?.answers ?? []).find(entry => entry?.id === APPROVAL_QUESTION_ID)
    const selected = Array.isArray(item?.selected) ? item.selected : []
    if (selected.includes(APPROVAL_ALLOW)) return 'allowed-once'
    if (selected.includes(APPROVAL_REJECT)) return 'rejected'
    return 'cancelled'
  } catch (error) {
    if (request?.signal?.aborted) return 'cancelled'
    try { log?.warn?.(`[dsh-supervisor-lite] Failed to show the supervisor approval card: ${error instanceof Error ? error.message : String(error)}`) } catch {}
    return 'unavailable'
  }
}

/**
 * approval/request waterfall listener body. Returns undefined when the request
 * is not owned by this supervisor so the caller can delegate with next().
 */
export async function handleApprovalRequest(ctx, request, log, options = {}) {
  const state = loadState()
  const workerId = String(request?.agent?.id ?? '')
  const worker = state.sessions?.[workerId]
  const supervisorId = state.supervisor?.sessionId
  if (!worker || worker.kind !== 'worker' || !supervisorId || worker.supervisorId !== supervisorId || worker.isolatedFromSupervisorId) return undefined

  const callInfo = toolCallInfo(request)
  let approvalId
  do { approvalId = `apr-${randomUUID().slice(0, 8)}` } while (pending.has(approvalId))
  const ticket = {
    id: approvalId,
    noticeRequestId: `supervisor-approval-${randomUUID()}`,
    workerId,
    workerTitle: text(worker.title) || workerId,
    supervisorId,
    toolName: callInfo.toolName,
    argumentsText: callInfo.argumentsText,
    reason: text(request?.reason) || localizedReason(request),
    request,
    createdAt: Date.now(),
    stage: 'waiting_supervisor',
    resolve: null,
  }
  pending.set(ticket.id, ticket)
  const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(0, options.timeoutMs) : DEFAULT_SUPERVISOR_WAIT_MS
  try {
    if (request?.signal?.aborted) return 'cancelled'
    const notified = await notifySupervisor(ctx, ticket, log, options)
    if (notified) {
      const outcome = await waitForSupervisor(request, ticket, timeoutMs)
      if (outcome !== 'timeout') return outcome
      ticket.resolve = null
      ticket.stage = 'human'
      try { log?.warn?.(`[dsh-supervisor-lite] The supervisor did not decide approval ${ticket.id} in time; handing it to user confirmation in the supervisor session`) } catch {}
    } else {
      ticket.stage = 'human'
      try { log?.warn?.(`[dsh-supervisor-lite] Approval ${ticket.id} could not be forwarded to the supervisor; falling back to user confirmation in the supervisor session`) } catch {}
    }
    return await askHumanFallback(ctx, request, ticket, log)
  } catch (error) {
    if (request?.signal?.aborted) return 'cancelled'
    try { log?.warn?.(`[dsh-supervisor-lite] Failed to handle permission approval: ${error instanceof Error ? error.message : String(error)}`) } catch {}
    return 'unavailable'
  } finally {
    pending.delete(ticket.id)
  }
}

/** supervisor_decide_approval tool implementation (canonical supervisor only). */
export function handleApprovalDecision(ctx, args, exec) {
  const state = loadState()
  const supervisorId = state.supervisor?.sessionId
  if (!supervisorId) throw new Error('The supervisor is not initialized yet (supervisor session missing); please try again later.')
  if (exec?.agent?.id !== supervisorId) throw new Error('Only the supervisor session can decide permission approvals for worker sessions.')
  if (state.supervisorAuthority === 'readonly') {
    throw new Error('The supervisor is currently in read-only advisor mode and cannot decide worker permission approvals; approvals are handled by user confirmation.')
  }
  const approvalId = text(args?.approval_id ?? args?.approvalId)
  if (approvalId === '') throw new Error('Missing approval_id (from the [Permission approval request] message)')
  const decision = text(args?.decision).toLowerCase()
  if (decision !== 'allow' && decision !== 'deny') throw new Error('decision must be "allow" or "deny"')
  const ticket = pending.get(approvalId)
  if (!ticket) throw new Error(`Approval "${approvalId}" does not exist or has already been handled; use the approval ID from the latest [Permission approval request] message.`)
  if (ticket.supervisorId !== supervisorId) throw new Error('This approval does not belong to the current supervisor.')
  if (ticket.stage !== 'waiting_supervisor' || typeof ticket.resolve !== 'function') {
    throw new Error(`Approval "${approvalId}" is currently in state ${ticket.stage} and can no longer be decided by the supervisor; if it has timed out, ask the user to confirm in the card in the supervisor session.`)
  }
  if (decision === 'allow') {
    let readOnly = null
    try {
      readOnly = readOnlyWorkerBlock(ctx, loadState(), ticket.workerId, ticket.request?.agent?.session)
    } catch {}
    if (readOnly) {
      const resolve = ticket.resolve
      ticket.stage = 'rejected_read_only'
      ticket.decision = 'deny'
      ticket.decidedAt = Date.now()
      ticket.resolve = null
      pending.delete(ticket.id)
      recordReadOnlyRejection(ticket.request, ticket, 'deny', readOnly, {
        phase: 'decision',
        requestedDecision: 'allow',
      })
      resolve('rejected')
      return {
        ok: true,
        approvalId,
        decision: 'deny',
        requestedDecision: 'allow',
        blockedByReadOnly: true,
        workerId: ticket.workerId,
        workerTitle: ticket.workerTitle,
        toolName: ticket.toolName,
        message: `Refused to allow this tool call "${ticket.toolName}" from read-only worker session "${ticket.workerTitle}"; the request was denied instead.`,
      }
    }
  }
  const reason = text(args?.reason).slice(0, 500)
  ticket.stage = 'decided'
  ticket.decision = decision
  ticket.decidedAt = Date.now()
  const resolve = ticket.resolve
  ticket.resolve = null
  pending.delete(ticket.id)
  resolve(decision === 'allow' ? 'allowed-once' : 'rejected')
  return {
    ok: true,
    approvalId,
    decision,
    workerId: ticket.workerId,
    workerTitle: ticket.workerTitle,
    toolName: ticket.toolName,
    ...(reason ? { reason } : {}),
    message: decision === 'allow'
      ? `Allowed this tool call "${ticket.toolName}" from worker session "${ticket.workerTitle}" (this call only, not remembered for later).`
      : `Denied this tool call "${ticket.toolName}" from worker session "${ticket.workerTitle}".`,
  }
}

export function renderApprovalDecision(value) {
  if (!value?.ok) return 'The approval decision did not take effect.'
  const basis = value.reason ? `Basis: ${value.reason}` : ''
  const tail = value.decision === 'allow'
    ? 'Subsequent calls will still be reviewed/requested again; this is not a lasting authorization.'
    : 'The worker session will receive the rejection result; wait for its report before deciding on a safe alternative.'
  return [value.message, basis, tail].filter(Boolean).join(' ')
}

/**
 * Register the Host approval waterfall. Unmanaged requests, and every request
 * when the live switch is off, call next() into DSH's normal approval flow.
 */
export function registerApprovalRouting(ctx, log, isEnabled = () => true) {
  return ctx.on('approval/request', async (request, next) => {
    let state = null
    try { state = loadState() } catch {}
    let readOnly = null
    if (state) {
      try {
        readOnly = readOnlyWorkerBlock(ctx, state, request?.agent?.id, request?.agent?.session)
      } catch {}
    }
    if (readOnly) {
      recordReadOnlyRejection(request, null, 'rejected', readOnly, { phase: 'request' })
      return 'rejected'
    }
    let enabled = true
    try {
      enabled = typeof isEnabled === 'function' ? isEnabled(request) !== false : isEnabled !== false
    } catch {}
    if (!enabled) return next()
    const outcome = await handleApprovalRequest(ctx, request, log)
    if (outcome === undefined) return next()
    return outcome
  }, { prepend: true })
}
