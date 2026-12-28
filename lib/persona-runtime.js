/**
 * Process-local bridge between the Host plugin (which owns the validated
 * `supervisor-host` config) and the supervisor preset plugin (which renders the
 * dynamic `supervisor:persona` section). Both entries are the same package, so
 * they share this ESM module in the Host process.
 */
import { normalizePersona, resolvePersonaConfig } from './persona.js'

let current = null

export function setPersonaRuntime(persona) {
  current = persona === undefined || persona === null ? null : normalizePersona(persona)
  return current
}

export function getPersonaRuntime() {
  return current
}

/** Resolve the volatile config into the runtime persona; invalid input falls back to lively. */
export function updatePersonaRuntimeFromConfig(config, log) {
  try {
    current = resolvePersonaConfig(config)
  } catch (error) {
    current = resolvePersonaConfig({})
    try {
      log?.warn?.(`[dsh-supervisor-lite] 人格配置无效，已回退 lively：${error instanceof Error ? error.message : String(error)}`)
    } catch {}
  }
  return current
}
