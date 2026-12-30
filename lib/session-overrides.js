/**
 * Per-task preset/model/permission validation and application.
 *
 * Explicit overrides are validated against the live DSH registries before any
 * side effect. Model and permission changes are applied to one Agent/Session,
 * never to the global settings-card defaults, and are read back before being
 * reported or persisted. Legacy plugin-wide workerModel/workerPermission
 * behavior stays in core.js; this module only handles explicit task overrides.
 */
import { FieldValidationError, tooLongMessage } from './validation-errors.js'
import { permissionPresetsOf } from './permissions.js'

// Static create_session whitelist; never auto-expand from the live registry.
// DSH 0.4.1 removed the built-in Creator preset (`cordis`); chat, supervisor,
// removed aliases and custom presets remain excluded.
export const PRESET_ALLOWLIST = Object.freeze(['ptc', 'standard', 'minimal'])
export const OVERRIDE_PERMISSIONS = Object.freeze(['read-only', 'workspace-write'])
export const MAX_PRESET_LENGTH = 48
export const MAX_MODEL_FIELD_LENGTH = 128
export const MAX_EFFORT_LENGTH = 64

const MODEL_KEYS = ['provider', 'model', 'reasoningEffort']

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

function nonEmptyString(value, label, max) {
  if (typeof value !== 'string') throw new FieldValidationError(`${label} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new FieldValidationError(`${label} must not be empty`)
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new FieldValidationError(`${label} must not contain control characters`)
  if (trimmed.length > max) throw new FieldValidationError(tooLongMessage(label, max, trimmed.length))
  return trimmed
}

export function normalizeOverridePreset(input, label = 'preset') {
  const preset = nonEmptyString(input, label, MAX_PRESET_LENGTH)
  if (!PRESET_ALLOWLIST.includes(preset)) {
    throw new FieldValidationError(`${label} is not allowed (received ${JSON.stringify(preset)}); allowed presets: ${PRESET_ALLOWLIST.join(', ')}`)
  }
  return preset
}

export function normalizeOverridePermission(input, label = 'permission') {
  if (typeof input !== 'string') throw new FieldValidationError(`${label} must be a string`)
  const permission = input.trim()
  if (!OVERRIDE_PERMISSIONS.includes(permission)) {
    throw new FieldValidationError(`${label} must be one of ${OVERRIDE_PERMISSIONS.join(', ')} (received ${JSON.stringify(input)})`)
  }
  return permission
}

export function normalizeOverrideModel(input, label = 'model') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FieldValidationError(`${label} must be an object with provider, model and optional reasoningEffort`)
  }
  for (const key of Object.keys(input)) {
    if (!MODEL_KEYS.includes(key)) {
      throw new FieldValidationError(`${label} does not accept field "${key}"; allowed: ${MODEL_KEYS.join(', ')}`)
    }
  }
  const provider = nonEmptyString(input.provider, `${label}.provider`, MAX_MODEL_FIELD_LENGTH)
  const model = nonEmptyString(input.model, `${label}.model`, MAX_MODEL_FIELD_LENGTH)
  const normalized = { provider, model }
  if (Object.prototype.hasOwnProperty.call(input, 'reasoningEffort')) {
    normalized.reasoningEffort = nonEmptyString(input.reasoningEffort, `${label}.reasoningEffort`, MAX_EFFORT_LENGTH)
  }
  return normalized
}

function normalizedRows(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.presets)) return value.presets
  return null
}

/** Validate the allow-listed preset against the live registry before creation. */
export async function validatePresetForCreate(ctx, preset) {
  if (!PRESET_ALLOWLIST.includes(preset)) {
    throw new Error(`Agent preset "${preset}" is not allowed for create_session; allowed: ${PRESET_ALLOWLIST.join(', ')}`)
  }
  const registry = service(ctx, 'agentPresets')
  if (!registry || typeof registry.list !== 'function' || typeof registry.resolve !== 'function') {
    throw new Error('The live DSH agentPresets service is unavailable; the worker preset cannot be verified.')
  }
  let listed
  try {
    listed = normalizedRows(await registry.list())
  } catch (error) {
    throw new Error(`Could not read the live agent preset list: ${errorMessage(error)}`)
  }
  if (!listed) throw new Error('The live agent preset list is unavailable; the worker preset cannot be verified.')
  const row = listed.find(item => item && item.id === preset)
  if (!row) throw new Error(`Agent preset "${preset}" is not registered in the live DSH preset list.`)
  if (row.broken !== undefined && row.broken !== null && row.broken !== false && row.broken !== '') {
    throw new Error(`Agent preset "${preset}" is broken and cannot be used: ${String(row.broken)}`)
  }
  let resolved
  try {
    resolved = await registry.resolve(preset)
  } catch (error) {
    throw new Error(`Agent preset "${preset}" could not be resolved: ${errorMessage(error)}`)
  }
  if (!resolved || resolved.id !== preset) throw new Error(`Agent preset "${preset}" did not resolve to the requested preset.`)
  if (resolved.broken !== undefined && resolved.broken !== null && resolved.broken !== false && resolved.broken !== '') {
    throw new Error(`Agent preset "${preset}" is broken and cannot be used: ${String(resolved.broken)}`)
  }
  return preset
}

function validateCatalogModel(catalog, selection) {
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) {
    throw new Error('The live DSH model catalog is unavailable; the requested model cannot be verified.')
  }
  const failures = Array.isArray(catalog.failures) ? catalog.failures : []
  const failure = failures.find(item => item && (item.id === selection.provider || item.provider === selection.provider))
  if (failure) {
    throw new Error(`Model provider "${selection.provider}" is currently unavailable in the DSH catalog${failure.message ? `: ${String(failure.message)}` : ''}.`)
  }
  const routable = Array.isArray(catalog.routableProviders) ? catalog.routableProviders : null
  if (routable && !routable.includes(selection.provider)) {
    throw new Error(`Model provider "${selection.provider}" is not routable in the live DSH catalog.`)
  }
  const group = catalog.groups.find(item => item && item.id === selection.provider)
  if (!group) throw new Error(`Model provider "${selection.provider}" has no routable model group in the live DSH catalog.`)
  const models = Array.isArray(group.models) ? group.models : []
  const model = models.find(item => item && item.id === selection.model)
  if (!model) throw new Error(`Model "${selection.model}" is not available under provider "${selection.provider}" in the live DSH catalog.`)
  if (model.failed === true || model.broken) throw new Error(`Model "${selection.model}" is marked broken in the live DSH catalog.`)
  if (selection.reasoningEffort !== undefined) {
    const efforts = Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : []
    if (!efforts.some(item => item && item.id === selection.reasoningEffort)) {
      throw new Error(`Reasoning effort "${selection.reasoningEffort}" is not supported by ${selection.provider}/${selection.model}.`)
    }
  }
}

/** Validate model/effort against modelController.catalog and llm.resolveCallConfig. */
export async function validateModelSelection(ctx, model) {
  const controller = service(ctx, 'modelController')
  if (!controller || typeof controller.catalog !== 'function') {
    throw new Error('The live DSH modelController service is unavailable; the requested model cannot be verified.')
  }
  let catalog
  try {
    catalog = await controller.catalog()
  } catch (error) {
    throw new Error(`Could not read the live DSH model catalog: ${errorMessage(error)}`)
  }
  validateCatalogModel(catalog, model)
  const llm = service(ctx, 'llm')
  if (!llm || typeof llm.resolveCallConfig !== 'function') {
    throw new Error('The live DSH llm service is unavailable; the requested model cannot be resolved.')
  }
  try {
    await llm.resolveCallConfig({ ...model })
  } catch (error) {
    throw new Error(`The requested model could not be resolved by DSH: ${errorMessage(error)}`)
  }
  return model
}

/** Validate an explicit permission against the live permission catalog. */
export async function validatePermissionPreset(ctx, permission) {
  if (!OVERRIDE_PERMISSIONS.includes(permission)) {
    throw new Error(`Permission "${permission}" is not allowed for a per-task override; allowed: ${OVERRIDE_PERMISSIONS.join(', ')}`)
  }
  const presets = permissionPresetsOf(ctx)
  if (!presets || typeof presets.setPreset !== 'function' || typeof presets.current !== 'function') {
    throw new Error('The live DSH permissionPresets service is unavailable; the requested permission cannot be verified.')
  }
  let catalog
  try {
    catalog = await presets.catalog()
  } catch (error) {
    throw new Error(`Could not read the live DSH permission catalog: ${errorMessage(error)}`)
  }
  const options = Array.isArray(catalog?.options) ? catalog.options : []
  const option = options.find(item => item && String(item.value ?? '').trim() === permission)
  if (!option) throw new Error(`Permission "${permission}" is not present in the live DSH permission catalog.`)
  if (option.live === false || option.available === false) {
    throw new Error(`Permission "${permission}" is not live in the DSH permission catalog.`)
  }
  return permission
}

/** Resolve a live agent; an error response is a failure, never a usable agent. */
export async function resolveAgentForSession(ctx, sessionId) {
  if (typeof ctx?.sessionController?.resolveAgent !== 'function') {
    throw new Error('This DSH Host does not provide sessionController.resolveAgent; the session cannot be verified.')
  }
  const found = await ctx.sessionController.resolveAgent(String(sessionId))
  if (found instanceof Error) throw found
  if (found && typeof found === 'object' && found.error !== undefined && found.error !== null) {
    throw new Error(`Could not resolve the live session: ${errorMessage(found.error)}`)
  }
  const agent = found?.agent ?? (found && typeof found === 'object' && ('model' in found || 'session' in found || 'status' in found) ? found : null)
  return { agent, raw: found }
}

function readModel(agent) {
  if (!agent?.model || typeof agent.model.current !== 'function') {
    throw new Error('The live agent does not expose agent.model.current; the model cannot be read back.')
  }
  const current = agent.model.current()
  if (!current || typeof current !== 'object') return null
  if (typeof current.provider !== 'string' || typeof current.model !== 'string') return null
  const provider = current.provider.trim()
  const model = current.model.trim()
  if (provider === '' || model === '') return null
  const reasoningEffort = typeof current.reasoningEffort === 'string' ? current.reasoningEffort.trim() : ''
  return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
}

function sameModel(actual, requested) {
  return Boolean(actual)
    && actual.provider === requested.provider
    && actual.model === requested.model
    && (actual.reasoningEffort ?? undefined) === (requested.reasoningEffort ?? undefined)
}

export function tryReadLivePermission(ctx, sessionId, session = null) {
  try {
    const presets = permissionPresetsOf(ctx)
    if (!presets || typeof presets.current !== 'function') return { ok: false, actual: null, error: 'permissionPresets.current is unavailable' }
    let target = session
    if (!target) {
      try { target = ctx?.sessions?.get?.(String(sessionId)) } catch {}
    }
    if (!target) return { ok: false, actual: null, error: `no live session ${sessionId}` }
    const value = presets.current(target)
    if (typeof value !== 'string' || value.trim() === '') return { ok: false, actual: null, error: 'current permission is empty' }
    return { ok: true, actual: value.trim() }
  } catch (error) {
    return { ok: false, actual: null, error: errorMessage(error) }
  }
}

export function tryReadAgentModel(agent) {
  try {
    const actual = readModel(agent)
    return actual ? { ok: true, actual } : { ok: false, actual: null, error: 'agent.model.current returned no selection' }
  } catch (error) {
    return { ok: false, actual: null, error: errorMessage(error) }
  }
}

/**
 * Synchronously decide whether a managed worker is pinned/live read-only.
 * Returns the evidence (live and/or pinned) or null when the request is not
 * for a worker record in the supervisor state.
 */
export function readOnlyWorkerBlock(ctx, state, workerId, session) {
  const id = String(workerId ?? '')
  const record = state?.sessions?.[id]
  if (!record || record.kind !== 'worker') return null
  const pinned = record.pinnedReadOnly === true || record.permissionRequested === 'read-only'
  let live = false
  try {
    const presets = permissionPresetsOf(ctx)
    if (presets && typeof presets.current === 'function') {
      let target = session
      if (!target) {
        try { target = ctx?.sessions?.get?.(id) } catch {}
      }
      if (target) live = presets.current(target) === 'read-only'
    }
  } catch {}
  return live || pinned ? { live, pinned } : null
}

async function applyPermission(ctx, sessionId, requested, session = null) {
  const presets = permissionPresetsOf(ctx)
  const before = tryReadLivePermission(ctx, sessionId, session)
  const outcome = { ok: false, requested, previous: before.actual, actual: before.actual, warning: '' }
  try {
    await presets.setPreset({ sessionId: String(sessionId), preset: requested })
  } catch (error) {
    const after = tryReadLivePermission(ctx, sessionId, session)
    outcome.actual = after.actual
    outcome.warning = `Failed to set permission ${requested}: ${errorMessage(error)}`
    return outcome
  }
  const after = tryReadLivePermission(ctx, sessionId, session)
  outcome.actual = after.actual
  if (!after.ok || after.actual !== requested) {
    outcome.warning = `Permission did not read back as requested: requested=${requested}, actual=${after.actual ?? 'unknown'}${after.error ? ` (${after.error})` : ''}`
    return outcome
  }
  outcome.ok = true
  return outcome
}

async function applyModel(agent, requested) {
  const before = tryReadAgentModel(agent)
  const outcome = { ok: false, requested, previous: before.actual, actual: before.actual, warning: '', attempted: false }
  if (!agent?.model || typeof agent.model.select !== 'function' || typeof agent.model.current !== 'function') {
    outcome.warning = 'The live agent does not expose agent.model.select/current; the model cannot be changed safely.'
    return outcome
  }
  try {
    outcome.attempted = true
    const selected = agent.model.select({ ...requested })
    if (selected && typeof selected.then === 'function') await selected
  } catch (error) {
    const after = tryReadAgentModel(agent)
    outcome.actual = after.actual
    outcome.warning = `Failed to select model ${requested.provider}/${requested.model}: ${errorMessage(error)}`
    return outcome
  }
  const after = tryReadAgentModel(agent)
  outcome.actual = after.actual
  if (!after.ok || !sameModel(after.actual, requested)) {
    outcome.warning = `Model did not read back as requested: requested=${requested.provider}/${requested.model}${requested.reasoningEffort ? ` (${requested.reasoningEffort})` : ''}, actual=${after.actual ? `${after.actual.provider}/${after.actual.model}${after.actual.reasoningEffort ? ` (${after.actual.reasoningEffort})` : ''}` : 'unknown'}${after.error ? ` (${after.error})` : ''}`
    return outcome
  }
  outcome.ok = true
  return outcome
}

async function restorePermission(ctx, sessionId, previous, session = null) {
  if (!previous || previous === 'custom') return { ok: false, actual: null }
  try {
    const presets = permissionPresetsOf(ctx)
    if (!presets || typeof presets.setPreset !== 'function') return { ok: false, actual: null }
    await presets.setPreset({ sessionId: String(sessionId), preset: previous })
  } catch {}
  const after = tryReadLivePermission(ctx, sessionId, session)
  return { ok: after.ok && after.actual === previous, actual: after.actual }
}

async function restoreModel(agent, previous) {
  if (!previous || !agent?.model || typeof agent.model.select !== 'function') return { ok: false, actual: null }
  try {
    const selected = agent.model.select({ ...previous })
    if (selected && typeof selected.then === 'function') await selected
  } catch {}
  const after = tryReadAgentModel(agent)
  return { ok: after.ok && sameModel(after.actual, previous), actual: after.actual }
}

/**
 * Apply explicit permission first, then model, reading both back. On any
 * failure, attempt to restore the previously observed values in reverse order.
 * Nothing is written to plugin state here.
 */
export async function applyExplicitOverrides(ctx, sessionId, agent, overrides = {}) {
  const result = {
    ok: true,
    error: null,
    permission: null,
    model: null,
    rollback: { permission: null, model: null },
    actual: { permission: null, model: null },
  }
  let permissionAttempted = false
  let modelAttempted = false
  let failureMessage = null
  if (overrides.permission) {
    const attempt = await applyPermission(ctx, sessionId, overrides.permission, agent?.session)
    result.permission = attempt
    permissionAttempted = true
    if (!attempt.ok) failureMessage = attempt.warning
  }
  if (!failureMessage && overrides.model) {
    const attempt = await applyModel(agent, overrides.model)
    result.model = attempt
    modelAttempted = true
    if (!attempt.ok) failureMessage = attempt.warning
  }
  if (failureMessage) {
    result.ok = false
    result.error = failureMessage
    if (modelAttempted) {
      const attempt = result.model
      if (attempt?.previous) result.rollback.model = await restoreModel(agent, attempt.previous)
    }
    if (permissionAttempted) {
      const attempt = result.permission
      if (attempt?.previous) result.rollback.permission = await restorePermission(ctx, sessionId, attempt.previous, agent?.session)
    }
  }
  const permission = tryReadLivePermission(ctx, sessionId, agent?.session)
  const model = tryReadAgentModel(agent)
  result.actual.permission = permission.actual
  result.actual.model = model.actual
  return result
}

/** Best-effort reverse rollback after a later step fails (e.g. roster save). */
export async function rollbackExplicitOverrides(ctx, sessionId, agent, applied) {
  const result = {
    model: null,
    permission: null,
    actual: { permission: null, model: null },
  }
  if (applied?.model?.ok && applied.model.previous) {
    result.model = await restoreModel(agent, applied.model.previous)
  }
  if (applied?.permission?.ok && applied.permission.previous) {
    result.permission = await restorePermission(ctx, sessionId, applied.permission.previous, agent?.session)
  }
  result.actual.permission = tryReadLivePermission(ctx, sessionId, agent?.session).actual
  result.actual.model = tryReadAgentModel(agent).actual
  return result
}

/** Create-session rollback confirmation: archive without stopActivity and verify the archive set. */
export async function archiveCreatedSession(ctx, sessionId) {
  if (typeof ctx?.workspaceRegistry?.archiveSession !== 'function') {
    return { archived: false, confirmed: false, error: 'workspaceRegistry.archiveSession is unavailable' }
  }
  let returned = null
  try {
    returned = await ctx.workspaceRegistry.archiveSession(String(sessionId))
  } catch (error) {
    return { archived: false, confirmed: false, error: errorMessage(error) }
  }
  const fromResult = Array.isArray(returned?.archivedSessionIds) ? returned.archivedSessionIds : null
  const fromContext = Array.isArray(ctx.workspaceRegistry.archivedSessionIds) ? ctx.workspaceRegistry.archivedSessionIds : null
  const confirmed = (fromResult !== null && fromResult.map(String).includes(String(sessionId)))
    || (fromContext !== null && fromContext.map(String).includes(String(sessionId)))
  return confirmed
    ? { archived: true, confirmed: true, error: null }
    : { archived: false, confirmed: false, error: 'archiveSession returned but archivedSessionIds did not confirm the archive' }
}
