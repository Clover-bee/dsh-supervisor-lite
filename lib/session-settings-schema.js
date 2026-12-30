/**
 * Shared tool-schema fragments for per-task session settings. Keep the
 * descriptions short: these fields are present on every model call even when
 * unused, and verbose descriptions would add avoidable prompt tokens.
 */
import { PRESET_ALLOWLIST } from './session-overrides.js'

const text = description => ({ type: 'string', description })

export const PRESET_FIELD = text(`create_session: optional; ${PRESET_ALLOWLIST.join(' | ')}; <=48; default workerPreset (package ptc).`)

export const MODEL_FIELD = {
  type: 'object',
  additionalProperties: false,
  description: 'Optional per-task model.',
  properties: {
    provider: text('Provider id, <=128.'),
    model: text('Model id, <=128.'),
    reasoningEffort: text('Optional effort id; <=64.'),
  },
  required: ['provider', 'model'],
}

export const PERMISSION_FIELD = {
  type: 'string',
  enum: ['read-only', 'workspace-write'],
  description: 'Optional: read-only or workspace-write.',
}
