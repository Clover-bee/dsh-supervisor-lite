/**
 * Model-selection helpers shared by the Host runtime and tests.
 *
 * `supervisorModel` / `workerModel` stay optional and portable: absent/null
 * means inherit DSH's default model. Invalid shapes fall back per role while
 * logging one concise warning, instead of blocking supervisor initialization.
 */
import { resolveModelConfig } from './store.js'

export const MODEL_ROLES = ['supervisor', 'worker']
export const MODEL_FIELDS = Object.freeze({
  supervisor: 'supervisorModel',
  worker: 'workerModel',
})

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

export function resolveConfiguredModels(config, log = null) {
  const models = { supervisor: null, worker: null }
  for (const role of MODEL_ROLES) {
    try {
      models[role] = resolveModelConfig(config, role)
    } catch (error) {
      try { log?.warn?.(`[dsh-supervisor-lite] ${MODEL_FIELDS[role]} 配置无效，已回退继承 DSH 默认：${message(error)}`) } catch {}
      models[role] = null
    }
  }
  return models
}
