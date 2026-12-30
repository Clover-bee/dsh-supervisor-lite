/**
 * Supervisor toolset selection. `split` (default) exposes one tool per action;
 * `legacy` keeps the single supervisor_act gateway for compatibility.
 */
export const TOOLSET_SPLIT = 'split'
export const TOOLSET_LEGACY = 'legacy'
export const QUEUE_TOOL_NAME = 'supervisor_queue'
export const SCHEDULE_TOOL_NAME = 'supervisor_schedule'

/** @returns {'split' | 'legacy'} */
export function resolveToolset(env = process.env) {
  const value = String(env?.DSH_SUPERVISOR_TOOLSET ?? '').trim().toLowerCase()
  return value === TOOLSET_LEGACY ? TOOLSET_LEGACY : TOOLSET_SPLIT
}

export const SPLIT_ACTION_TOOLS = Object.freeze([
  ['create_workspace', 'supervisor_create_workspace'],
  ['create_session', 'supervisor_create_session'],
  ['send_message', 'supervisor_send_message'],
  ['update_tag', 'supervisor_update_tag'],
  ['cancel_session', 'supervisor_cancel_session'],
  ['rename_session', 'supervisor_rename_session'],
  ['archive_blank_session', 'supervisor_archive_blank_session'],
  ['purge_missing_session', 'supervisor_purge_missing_session'],
  ['update_handoff', 'supervisor_update_handoff'],
  ['add_note', 'supervisor_add_note'],
  ['update_note', 'supervisor_update_note'],
  ['consolidate_notes', 'supervisor_consolidate_notes'],
  ['archive_note', 'supervisor_archive_note'],
  ['delete_note', 'supervisor_delete_note'],
])

export const SPLIT_ACTION_TOOL_NAMES = Object.freeze(SPLIT_ACTION_TOOLS.map(([, name]) => name))
export const SPLIT_ACTION_TOOL_MAP = Object.freeze(Object.fromEntries(SPLIT_ACTION_TOOLS.map(([action, name]) => [action, name])))

export const LEGACY_TOOL_NAMES = Object.freeze(['supervisor_catalog', 'supervisor_act', 'supervisor_decide_approval', SCHEDULE_TOOL_NAME])

/**
 * Union accepted by the native root whitelist. Only one toolset is actually
 * registered per process, so the model-visible set remains exactly 4 (legacy)
 * or 18 (split) by default. The two restart tools are additionally allowed by
 * the whitelist but are registered only while the opt-in restartCoordinator
 * setting is enabled.
 */
export const NATIVE_ALLOW_NAMES = Object.freeze([
  'supervisor_catalog',
  ...SPLIT_ACTION_TOOL_NAMES,
  QUEUE_TOOL_NAME,
  'supervisor_decide_approval',
  ...LEGACY_TOOL_NAMES.filter(name => name !== 'supervisor_catalog' && name !== 'supervisor_decide_approval'),
  'supervisor_request_restart',
  'supervisor_cancel_restart',
])
