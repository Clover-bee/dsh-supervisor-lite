/**
 * Per-session approval-routing overrides for supervisor-managed workers.
 *
 * The global `supervisorApprovalRouting` config is the default. A managed
 * worker record may store `approvalRouting: 'supervisor' | 'native'`; an
 * absent/invalid value follows the global default. Only state.sessions entries
 * whose kind is worker and whose supervisorId is the current supervisor may
 * carry an override. The preference is auxiliary metadata: losing it merely
 * falls back to the default, never to auto-approval.
 */
import { loadState, readConfigValue, saveState, withStateLock } from './store.js'
import { resolveSupervisorAuthority } from './permissions.js'

export const SESSION_APPROVAL_MODES = Object.freeze(['inherit', 'supervisor', 'native'])

function requestError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function globalApprovalEnabled(config) {
  try {
    return readConfigValue(config?.supervisorApprovalRouting, true) !== false
  } catch {
    return true
  }
}

export function normalizeApprovalOverride(value) {
  return value === 'supervisor' || value === 'native' ? value : null
}

export function effectiveApprovalRouting(override, globalEnabled) {
  const normalized = normalizeApprovalOverride(override)
  if (normalized === 'supervisor') return true
  if (normalized === 'native') return false
  return globalEnabled !== false
}

export function isManagedWorker(state, sessionId) {
  const record = state?.sessions?.[sessionId]
  const supervisorId = state?.supervisor?.sessionId
  return Boolean(record && record.kind === 'worker' && supervisorId && record.supervisorId === supervisorId && !record.isolatedFromSupervisorId)
}

export function approvalRoutingForRequest(config, request, state = loadState()) {
  if (resolveSupervisorAuthority(config) === 'readonly') return false
  const globalEnabled = globalApprovalEnabled(config)
  const sessionId = String(request?.agent?.id ?? '')
  if (!isManagedWorker(state, sessionId)) {
    // A known-but-isolated worker (or a record from an earlier supervisor)
    // must never fall back to the global supervisor route. Unknown manual
    // sessions keep the historical global default and are filtered by the
    // approval handler's own ownership check.
    return state?.sessions?.[sessionId] ? false : globalEnabled
  }
  const override = normalizeApprovalOverride(state.sessions[sessionId]?.approvalRouting)
  return effectiveApprovalRouting(override, globalEnabled)
}

/** UI/feed projection: global default plus every managed worker's override/effective value. */
export function approvalSettingsForState(state, config) {
  const global = globalApprovalEnabled(config)
  const readonly = resolveSupervisorAuthority(config) === 'readonly'
  const sessions = {}
  for (const [sessionId, record] of Object.entries(state?.sessions ?? {})) {
    if (!isManagedWorker(state, sessionId)) continue
    const override = normalizeApprovalOverride(record?.approvalRouting)
    sessions[sessionId] = {
      override,
      effective: readonly ? false : effectiveApprovalRouting(override, global),
    }
  }
  return { global, readonly, sessions }
}

export async function setSessionApprovalOverride(sessionId, mode, config) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') throw requestError('BAD_REQUEST', '缺少会话 ID。')
  if (!SESSION_APPROVAL_MODES.includes(mode)) {
    throw requestError('INVALID_MODE', '审批设置只能选择跟随全局、主管审批或用户确认。')
  }
  return await withStateLock(async () => {
    const state = loadState()
    if (!isManagedWorker(state, id)) {
      throw requestError('SESSION_NOT_FOUND', '找不到受管工作会话，无法修改本会话审批设置。')
    }
    const record = state.sessions[id]
    const before = record.approvalRouting
    if (mode === 'inherit') delete record.approvalRouting
    else record.approvalRouting = mode
    if (before !== record.approvalRouting) saveState(state)
    const approval = approvalSettingsForState(state, config)
    const override = mode === 'inherit' ? null : mode
    return {
      sessionId: id,
      override,
      effective: effectiveApprovalRouting(override, approval.global),
      approval,
    }
  })
}

export async function readJsonBody(req, limit = 16384) {
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > limit) throw requestError('BAD_REQUEST', '请求内容过大。')
      chunks.push(buffer)
    }
  } catch (error) {
    if (error?.code === 'BAD_REQUEST') throw error
    throw requestError('BAD_REQUEST', '无法读取请求内容。')
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw requestError('BAD_REQUEST', '请求内容不是有效的 JSON 对象。')
  }
}
