/**
 * Native notification delivery for worker permission approval requests.
 *
 * Managed worker approval requests are routed by the Host approval waterfall
 * into this plugin. Their complete text is delivered to the supervisor as a
 * custom non-user notice through resolveAgent -> createUserMessage -> followup.
 * The stable message id and the historical prompt requestId both derive from
 * the same approval ticket identity, so retries cannot enqueue twice. Any
 * pre-acceptance failure falls back to sessionController.prompt with the exact
 * same text; no approval field is dropped by this layer.
 *
 * Kept in a standalone module so updated notice support can load without
 * asking a cached older module for new exports.
 */
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readConfigValue } from './store.js'

export const DEFAULT_APPROVAL_NOTIFICATION = true
export const APPROVAL_SOURCE_KIND = 'supervisor-approval'
export const APPROVAL_SOURCE_FORM = 'notice'
export const APPROVAL_SOURCE_SUMMARY = 'Permission approval request'

let runtimeApprovalNotification = DEFAULT_APPROVAL_NOTIFICATION

/** Resolve the Host row's switch; only an explicit false disables notifications. */
export function resolveApprovalNotificationSetting(config, fallback = runtimeApprovalNotification) {
  const value = readConfigValue(config?.approvalNotification, undefined)
  if (value === undefined) return fallback !== false
  return value !== false
}

/** Publish the volatile Host row for the approval handler; default remains on. */
export function applyApprovalNotificationSetting(config) {
  runtimeApprovalNotification = readConfigValue(config?.approvalNotification, DEFAULT_APPROVAL_NOTIFICATION) !== false
  return runtimeApprovalNotification
}

export function isApprovalNotificationEnabled() {
  return runtimeApprovalNotification
}

/** Example: stable UUID-shaped id for a notice request, used before followup. */
export function approvalNoticeMessageIdFor(requestId) {
  const value = typeof requestId === 'string' ? requestId.trim() : ''
  if (value === '') throw new Error('Approval notice request id is missing')
  const bytes = createHash('sha256').update(`supervisor-approval-notice\u0000${value}`).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function unwrapAgent(result) {
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw result.error instanceof Error ? result.error : new Error(String(result.error))
  }
  const agent = result && typeof result === 'object' && 'agent' in result ? result.agent : result
  if (!agent || typeof agent !== 'object') throw new Error('Supervisor agent is unavailable')
  return agent
}

export async function resolveApprovalSupervisorAgent(ctx, supervisorId, options = {}) {
  const id = typeof supervisorId === 'string' ? supervisorId.trim() : ''
  if (id === '') throw new Error('Supervisor session id is missing')
  if (typeof options.resolveAgent === 'function') return unwrapAgent(await options.resolveAgent(id))
  try {
    const live = ctx?.agents?.get?.(id) ?? ctx?.get?.('agents')?.get?.(id)
    if (live) return live
  } catch {}
  const controller = ctx?.sessionController ?? ctx?.get?.('sessionController')
  const resolve = controller?.resolveAgent
  if (typeof resolve !== 'function') throw new Error('sessionController.resolveAgent is unavailable')
  return unwrapAgent(await resolve.call(controller, id))
}

async function loadDefaultMessageApis(ctx) {
  for (const specifier of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm/message']) {
    try {
      const module = await import(specifier)
      if (typeof module?.createUserMessage === 'function' && typeof module?.freezeMessage === 'function') {
        return { createUserMessage: module.createUserMessage, freezeMessage: module.freezeMessage }
      }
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
          if (typeof module?.createUserMessage === 'function' && typeof module?.freezeMessage === 'function') {
            return { createUserMessage: module.createUserMessage, freezeMessage: module.freezeMessage }
          }
        } catch {}
      }
    }
  } catch {}
  throw new Error('createUserMessage/freezeMessage are unavailable')
}

async function resolveMessageApis(ctx, options) {
  if (typeof options?.loadMessageApis === 'function') {
    const loaded = await options.loadMessageApis()
    if (typeof loaded?.createUserMessage === 'function' && typeof loaded?.freezeMessage === 'function') return loaded
    throw new Error('createUserMessage/freezeMessage are unavailable')
  }
  if (typeof options?.createUserMessage === 'function' && typeof options?.freezeMessage === 'function') {
    return { createUserMessage: options.createUserMessage, freezeMessage: options.freezeMessage }
  }
  return await loadDefaultMessageApis(ctx)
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
 * Deliver one approval request as a non-user notification. Text must already
 * be the exact `[Permission approval request]` body. Throws before acceptance
 * so the caller can fall back to the historical prompt channel.
 */
export async function deliverApprovalNotification(ctx, options = {}) {
  const supervisorId = typeof options.supervisorId === 'string' ? options.supervisorId.trim() : ''
  const text = typeof options.text === 'string' ? options.text : ''
  const requestId = typeof options.requestId === 'string' ? options.requestId.trim() : ''
  if (supervisorId === '') throw new Error('Missing supervisor session id')
  if (text.trim() === '') throw new Error('Missing approval request text')
  if (requestId === '') throw new Error('Missing approval notice request id')
  const agent = await resolveApprovalSupervisorAgent(ctx, supervisorId, options)
  if (typeof agent.followup !== 'function') throw new Error('Supervisor agent cannot accept a follow-up')
  const messageId = approvalNoticeMessageIdFor(requestId)
  if (messagePendingInInbox(agent, messageId)) {
    try { agent.wake?.() } catch {}
    return { messageId, sourceKind: APPROVAL_SOURCE_KIND, alreadyQueued: true }
  }
  const apis = await resolveMessageApis(ctx, options)
  const created = apis.createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: APPROVAL_SOURCE_KIND,
      form: APPROVAL_SOURCE_FORM,
      summary: APPROVAL_SOURCE_SUMMARY,
    },
  })
  if (!created) throw new Error('createUserMessage returned no message')
  const message = apis.freezeMessage({ ...created, id: messageId })
  if (!message || typeof message !== 'object') throw new Error('freezeMessage returned no message')
  try {
    agent.followup(message)
  } catch (error) {
    if (messagePendingInInbox(agent, messageId)) {
      try { agent.wake?.() } catch {}
    } else {
      throw error
    }
  }
  try {
    const sessions = ctx?.get?.('sessions') ?? ctx?.sessions
    if (typeof sessions?.flush === 'function' && agent.session) {
      await Promise.resolve(sessions.flush(agent.session)).catch(() => {})
    }
  } catch {}
  return { messageId, sourceKind: APPROVAL_SOURCE_KIND, alreadyQueued: false }
}
