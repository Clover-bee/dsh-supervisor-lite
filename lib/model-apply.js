/**
 * Apply edited supervisorModel / workerModel settings after DSH's volatile
 * config update. Explicit supervisor selections are installed immediately;
 * the worker selection is recorded for the next worker creation/reuse. No
 * model is applied for an inherited (null) role, and selectModel's documented
 * profile-default side effect is left to DSH.
 */
import { applySessionModel } from './core.js'
import { resolveConfiguredModels } from './model-config.js'
import { loadState, modelKey, saveState, withStateLock } from './store.js'

function warningMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function applyModelConfigUpdate(ctx, config, log = null) {
  return await withStateLock(async () => {
    const models = resolveConfiguredModels(config, log)
    const state = loadState()
    const record = state.supervisor
    const before = JSON.stringify({
      models: state.models,
      model: record?.model,
      modelKey: record?.modelKey,
      modelWarning: record?.modelWarning,
    })
    state.models = models
    if (record?.sessionId && models.supervisor && record.modelKey !== modelKey(models.supervisor)) {
      const applied = await applySessionModel(ctx, record.sessionId, models.supervisor)
      if (applied.ok) {
        record.model = applied.model ?? models.supervisor
        record.modelKey = modelKey(models.supervisor)
        delete record.modelWarning
      } else {
        record.modelWarning = `Supervisor model switch failed (the original model may still be in use): ${applied.warning}`
        try { log?.warn?.(`[dsh-supervisor-lite] ${record.modelWarning}`) } catch {}
      }
    }
    const changed = before !== JSON.stringify({
      models: state.models,
      model: record?.model,
      modelKey: record?.modelKey,
      modelWarning: record?.modelWarning,
    })
    // Every volatile config save reaches this hook, including persona-only
    // edits. Persist only when the resolved models or supervisor model record
    // actually changed.
    if (changed) saveState(state)
    return {
      models,
      supervisor: record ? {
        model: record.model ?? null,
        modelKey: record.modelKey ?? '',
        ...(record.modelWarning ? { warning: record.modelWarning } : {}),
      } : null,
    }
  }).catch(error => {
    try { log?.warn?.(`[dsh-supervisor-lite] Failed to apply model settings: ${warningMessage(error)}`) } catch {}
    throw error
  })
}
