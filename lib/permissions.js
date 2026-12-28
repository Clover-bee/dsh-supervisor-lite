/**
 * Worker permission defaults, DSH permission read-back, and supervisor authority.
 *
 * `workerPermission` is the user-selected default for NEW supervisor-created
 * workers. `workerAutoReview` is a legacy boolean mapped to `auto` only when
 * `workerPermission` is absent. Existing workers are never silently changed:
 * the live DSH `permissions` projection is the source of truth for display and
 * receipt, while plugin state only records what was requested/applied.
 */
import {
  loadState,
  readConfigValue,
  resolveWorkerAutoReview,
  saveState,
  withStateLock,
} from './store.js'

export const WORKER_PERMISSION_MODES = Object.freeze([
  'inherit',
  'read-only',
  'workspace-write',
  'auto',
  'danger-full-access',
])
export const SUPERVISOR_AUTHORITIES = Object.freeze(['full', 'readonly'])
export const DANGER_FULL_ACCESS = 'danger-full-access'

const PERMISSION_LABELS = Object.freeze({
  inherit: 'inherit DSH default',
  'read-only': 'read-only',
  'workspace-write': 'workspace-write',
  auto: 'Auto review',
  'danger-full-access': 'full access (danger)',
  custom: 'custom permission',
})

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function service(ctx, name) {
  if (!ctx) return undefined
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  try { return ctx.get?.(name) } catch { return undefined }
}

export function permissionPresetsOf(ctx) {
  return service(ctx, 'permissionPresets')
}

export function normalizeWorkerPermission(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return WORKER_PERMISSION_MODES.includes(text) ? text : null
}

export function permissionLabel(value) {
  return PERMISSION_LABELS[value] || (typeof value === 'string' && value.trim() !== '' ? value : 'unknown permission')
}

export function resolveSupervisorAuthority(config) {
  try {
    return readConfigValue(config?.supervisorAuthority, 'full') === 'readonly' ? 'readonly' : 'full'
  } catch {
    return 'full'
  }
}

export function resolveWorkerPermission(config) {
  const explicit = readConfigValue(config?.workerPermission, undefined)
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    const mode = normalizeWorkerPermission(explicit)
    if (mode) return { mode, source: 'workerPermission', warning: null }
    return {
      mode: 'inherit',
      source: 'invalid',
      warning: `workerPermission is invalid (received ${JSON.stringify(explicit)}); fell back to inheriting the DSH default permission.`,
    }
  }
  if (resolveWorkerAutoReview(config)) {
    return { mode: 'auto', source: 'legacy workerAutoReview', warning: null }
  }
  return { mode: 'inherit', source: 'default', warning: null }
}

export function updatePermissionState(state, config) {
  const policy = resolveWorkerPermission(config)
  state.workerPermission = policy.mode
  state.workerPermissionSource = policy.source
  state.supervisorAuthority = resolveSupervisorAuthority(config)
  return policy
}

export async function syncPermissionState(config, log = null) {
  return await withStateLock(async () => {
    const state = loadState()
    const before = [state.workerPermission, state.workerPermissionSource, state.supervisorAuthority]
    const policy = updatePermissionState(state, config)
    const changed = before[0] !== state.workerPermission
      || before[1] !== state.workerPermissionSource
      || before[2] !== state.supervisorAuthority
    // Volatile updates also fire for unrelated settings (persona, reminders,
    // etc.). Do not copy + fsync + rename state.json when these three values
    // are already current.
    if (changed) saveState(state)
    if (policy.warning) {
      try { log?.warn?.(`[dsh-supervisor-lite] ${policy.warning}`) } catch {}
    }
    return { ...policy, supervisorAuthority: state.supervisorAuthority }
  })
}

export function readPermissionFromSummary(summary) {
  const hint = summary?.projections?.values?.permissions
  if (typeof hint === 'string' && hint.trim() !== '') return hint.trim()
  if (hint && typeof hint === 'object' && typeof hint.currentValue === 'string' && hint.currentValue.trim() !== '') {
    return hint.currentValue.trim()
  }
  return null
}

export async function readActualPermission(ctx, sessionId, summary = null) {
  try {
    const presets = permissionPresetsOf(ctx)
    const sessions = service(ctx, 'sessions')
    const liveSession = sessions?.get?.(String(sessionId))
    if (liveSession && typeof presets?.current === 'function') {
      const value = presets.current(liveSession)
      if (typeof value === 'string' && value.trim() !== '') return { value: value.trim(), source: 'live' }
    }
  } catch {}
  const projected = readPermissionFromSummary(summary)
  if (projected !== null) return { value: projected, source: 'projection' }
  return { value: null, source: 'unknown' }
}

export async function buildPermissionCatalog(ctx) {
  const presets = permissionPresetsOf(ctx)
  if (!presets || typeof presets.catalog !== 'function') {
    return { ok: false, error: '无法读取 DSH 权限预设目录；可使用继承 DSH 默认。', options: [], defaultPreset: null }
  }
  try {
    const catalog = await presets.catalog()
    const options = []
    for (const option of Array.isArray(catalog?.options) ? catalog.options : []) {
      const value = typeof option?.value === 'string' ? option.value.trim() : ''
      if (value === '') continue
      options.push({
        value,
        name: typeof option?.name === 'string' && option.name.trim() !== '' ? option.name : value,
        ...(typeof option?.description === 'string' ? { description: option.description } : {}),
      })
    }
    return {
      ok: true,
      options,
      defaultPreset: typeof catalog?.defaultPreset === 'string' ? catalog.defaultPreset : null,
    }
  } catch {
    return { ok: false, error: '无法读取 DSH 权限预设目录；可使用继承 DSH 默认。', options: [], defaultPreset: null }
  }
}

/**
 * Apply the user-selected default permission to a newly created worker.
 * `inherit` is a no-op. Any failure or unavailable preset leaves the worker's
 * DSH default untouched and returns a warning; it never escalates silently.
 */
export async function applyWorkerPermission(ctx, sessionId, requested, log = null, options = {}) {
  const mode = normalizeWorkerPermission(requested)
  if (!mode) {
    return { ok: false, requested, warning: `Unknown worker-session permission setting ${JSON.stringify(requested)}; worker permission was not changed.` }
  }
  if (mode === 'inherit') return { ok: true, skipped: true, requested: mode, applied: null }
  if (mode === DANGER_FULL_ACCESS && options?.allowDanger !== true) {
    return { ok: false, requested: mode, warning: 'Full-access permission must be explicitly selected by the user in settings; the supervisor cannot escalate worker permissions on its own.' }
  }
  const presets = permissionPresetsOf(ctx)
  if (!presets || typeof presets.setPreset !== 'function') {
    return { ok: false, requested: mode, warning: 'This DSH Host does not provide the permission-preset service; the worker permission cannot be set and will keep the DSH default.' }
  }
  try {
    if (typeof ctx.sessionController?.resolveAgent === 'function') {
      await ctx.sessionController.resolveAgent(String(sessionId))
    }
  } catch (error) {
    return { ok: false, requested: mode, warning: `Failed to resume the worker session to set permissions: ${errorMessage(error)}` }
  }
  try {
    if (typeof presets.catalog === 'function') {
      const catalog = await presets.catalog()
      const values = Array.isArray(catalog?.options) ? catalog.options.map(option => option?.value) : []
      if (!values.includes(mode)) {
        const label = permissionLabel(mode)
        const warning = mode === 'auto'
          ? 'Auto review is currently not enabled or unavailable; the worker keeps the DSH default permission, and the receipt will not pretend it is enabled.'
          : `Permission preset "${label}" is currently unavailable; the worker keeps the DSH default permission.`
        return { ok: false, requested: mode, warning }
      }
    }
    const selected = await presets.setPreset({ sessionId: String(sessionId), preset: mode })
    const applied = typeof selected?.currentValue === 'string' && selected.currentValue.trim() !== ''
      ? selected.currentValue.trim()
      : mode
    if (applied !== mode) {
      return {
        ok: false, requested: mode, applied,
        warning: `Permission setting did not fully apply: requested=${permissionLabel(mode)}, actual=${permissionLabel(applied)}.`,
      }
    }
    return { ok: true, requested: mode, applied }
  } catch (error) {
    const warning = `Failed to set worker-session permission: ${errorMessage(error)}`
    try { log?.warn?.(`[dsh-supervisor-lite] ${warning}`) } catch {}
    return { ok: false, requested: mode, warning }
  }
}
