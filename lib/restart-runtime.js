/**
 * Shared restart-coordination runtime.
 *
 * The feature is opt-in and default OFF. Host config publishes this small
 * snapshot; the supervisor preset subscribes and only then registers the two
 * restart tools and the conditional prompt section. Keeping the default false
 * means a normal install adds no model-visible tool or prompt text.
 */
import { readConfigValue } from './store.js'

export const DEFAULT_RESTART_COORDINATOR = false
export const DEFAULT_RESTART_FORCE_AFTER_IDLE = false
export const DEFAULT_RESTART_WINDOW_MINUTES = 15
export const MIN_RESTART_WINDOW_MINUTES = 5
export const MAX_RESTART_WINDOW_MINUTES = 60

function validWindow(value) {
  return Number.isInteger(value)
    && value >= MIN_RESTART_WINDOW_MINUTES
    && value <= MAX_RESTART_WINDOW_MINUTES
    ? value
    : null
}

let runtime = Object.freeze({
  enabled: DEFAULT_RESTART_COORDINATOR,
  windowMinutes: DEFAULT_RESTART_WINDOW_MINUTES,
  forceAfterIdle: false,
})
let coordinator = null
const listeners = new Set()

/** Read the Host row's default-false switch. */
export function resolveRestartCoordinatorSetting(config, fallback = runtime.enabled) {
  const value = readConfigValue(config?.restartCoordinator, undefined)
  if (value === undefined) return fallback === true
  return value === true
}

/** Read the bounded wait window; invalid persisted values fall back safely. */
export function resolveRestartWindowMinutes(config, fallback = runtime.windowMinutes) {
  const raw = readConfigValue(config?.restartWindowMinutes, undefined)
  if (raw === undefined) return validWindow(fallback) ?? DEFAULT_RESTART_WINDOW_MINUTES
  const value = typeof raw === 'number' ? raw : Number(raw)
  return validWindow(value) ?? DEFAULT_RESTART_WINDOW_MINUTES
}

/**
 * Read the controlled-force opt-in. It is independent in the schema but only
 * effective when restartCoordinator is also enabled.
 */
export function resolveRestartForceAfterIdleSetting(config, fallback = false) {
  const value = readConfigValue(config?.restartForceAfterIdle, undefined)
  if (value === undefined) return fallback === true
  return value === true
}

export function getRestartRuntime() {
  return runtime
}

export function getRestartCoordinator() {
  return coordinator
}

export function setRestartCoordinator(value) {
  coordinator = value && typeof value === 'object' ? value : null
}

export function subscribeRestartRuntime(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Publish the volatile Host config values to preset tools. Listeners run
 * synchronously after the snapshot changes; a failure in a listener must not
 * break the config update path.
 */
export function applyRestartRuntimeFromConfig(config) {
  const enabled = resolveRestartCoordinatorSetting(config)
  const windowMinutes = resolveRestartWindowMinutes(config)
  const forceAfterIdle = enabled && resolveRestartForceAfterIdleSetting(config, false)
  if (enabled === runtime.enabled && windowMinutes === runtime.windowMinutes && forceAfterIdle === runtime.forceAfterIdle) return runtime
  runtime = Object.freeze({ enabled, windowMinutes, forceAfterIdle })
  for (const listener of [...listeners]) {
    try { listener(runtime) } catch {}
  }
  return runtime
}

/** Test seam: publish a snapshot without a Host config object. */
export function setRestartRuntimeForTests(value = {}) {
  const enabled = value.enabled === true
  const windowMinutes = validWindow(value.windowMinutes) ?? DEFAULT_RESTART_WINDOW_MINUTES
  const forceAfterIdle = enabled && value.forceAfterIdle === true
  runtime = Object.freeze({ enabled, windowMinutes, forceAfterIdle })
  for (const listener of [...listeners]) {
    try { listener(runtime) } catch {}
  }
  return runtime
}

/** Test seam. Never call from the Host. */
export function resetRestartRuntimeForTests() {
  runtime = Object.freeze({
    enabled: DEFAULT_RESTART_COORDINATOR,
    windowMinutes: DEFAULT_RESTART_WINDOW_MINUTES,
    forceAfterIdle: false,
  })
  coordinator = null
  listeners.clear()
}
