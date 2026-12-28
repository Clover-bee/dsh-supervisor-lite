/**
 * Shared tool-schema fragments for per-task session settings. Keep the
 * descriptions short: these fields are present on every model call even when
 * unused, and verbose descriptions would add avoidable prompt tokens.
 */
import { PRESET_ALLOWLIST } from './session-overrides.js'

const text = description => ({ type: 'string', description })

export const PRESET_FIELD = text(`create_session: optional; ${PRESET_ALLOWLIST.join(' | ')}; default standard.`)

export const MODEL_FIELD = {
  type: 'object',
  additionalProperties: false,
  description: 'Optional per-task model.',
  properties: {
    provider: text('Provider id.'),
    model: text('Model id.'),
    reasoningEffort: text('Optional effort id.'),
  },
  required: ['provider', 'model'],
}

export const PERMISSION_FIELD = {
  type: 'string',
  enum: ['read-only', 'workspace-write'],
  description: 'Optional: read-only or workspace-write.',
}
