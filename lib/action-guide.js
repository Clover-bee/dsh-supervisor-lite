/**
 * Per-action field guide used when a supervisor_act batch or a split
 * single-action call fails validation. This is not part of the model-facing
 * schema or prompt: it adds zero tokens on successful calls and gives the model
 * a precise, actionable receipt when a call is rejected.
 *
 * `allowed` mirrors the canonical action fields exposed by preset.js.
 * `aliases` keeps legacy note-input aliases accepted without advertising them
 * in the tool schema. Keep every action's field list in sync with the schema
 * and with its runtime validator; tests check the union against the schema.
 */
export const ACTION_GUIDES = Object.freeze({
  create_workspace: {
    required: ['name'],
    allowed: ['type', 'name'],
    example: '{"type":"create_workspace","name":"<new workspace>"}',
  },
  create_session: {
    required: ['title', 'message', 'tag'],
    either: [{ label: 'workspace or newWorkspace (exactly one)', any: [{ field: 'workspace' }, { field: 'newWorkspace' }] }],
    allowed: ['type', 'title', 'workspace', 'newWorkspace', 'message', 'tag', 'preset', 'model', 'permission'],
    example: '{"type":"create_session","title":"<title>","workspace":"<workspace>","message":"<task brief>","tag":{"primary":"实现","purpose":"<purpose>"}}',
  },
  send_message: {
    required: ['session', 'message'],
    allowed: ['type', 'session', 'message', 'mode', 'tag', 'model', 'permission'],
    example: '{"type":"send_message","session":"<session>","message":"<message>"}',
  },
  update_tag: {
    required: ['session', 'tag'],
    allowed: ['type', 'session', 'tag'],
    example: '{"type":"update_tag","session":"<session>","tag":{"primary":"实现","purpose":"<purpose>"}}',
  },
  cancel_session: {
    required: ['session'],
    allowed: ['type', 'session'],
    example: '{"type":"cancel_session","session":"<session>"}',
  },
  rename_session: {
    required: ['session', 'title'],
    allowed: ['type', 'session', 'title'],
    example: '{"type":"rename_session","session":"<session>","title":"<new title>"}',
  },
  archive_blank_session: {
    required: ['session'],
    allowed: ['type', 'session'],
    example: '{"type":"archive_blank_session","session":"<blank session>"}',
  },
  purge_missing_session: {
    required: ['session'],
    allowed: ['type', 'session'],
    example: '{"type":"purge_missing_session","session":"<missing managed session>"}',
  },
  update_handoff: {
    required: ['session'],
    either: [{
      label: 'handoff or clear:true',
      any: [{ field: 'handoff' }, { field: 'clear', equals: true }],
    }],
    allowed: ['type', 'session', 'handoff', 'clear'],
    example: '{"type":"update_handoff","session":"<managed session>","handoff":{"pending":"<next step>"}}',
  },
  add_note: {
    required: ['text'],
    allowed: ['type', 'text', 'source', 'tags', 'session_id', 'kind', 'scope', 'status', 'workspaceId', 'refs', 'supersedes', 'supersededBy'],
    aliases: ['evidence', 'workspace_id', 'superseded_by', 'lifecycle'],
    example: '{"type":"add_note","text":"<note text>"}',
  },
  update_note: {
    required: ['id'],
    either: [{
      label: 'at least one mutable field',
      present: true,
      any: [
        { field: 'text' }, { field: 'source' }, { field: 'tags' }, { field: 'session_id' },
        { field: 'kind' }, { field: 'scope' }, { field: 'status' }, { field: 'workspaceId' },
        { field: 'refs' }, { field: 'supersedes' }, { field: 'supersededBy' },
        { field: 'evidence' }, { field: 'workspace_id' }, { field: 'superseded_by' }, { field: 'lifecycle' },
      ],
    }],
    allowed: ['type', 'id', 'text', 'source', 'tags', 'session_id', 'kind', 'scope', 'status', 'workspaceId', 'refs', 'supersedes', 'supersededBy'],
    aliases: ['evidence', 'workspace_id', 'superseded_by', 'lifecycle'],
    example: '{"type":"update_note","id":"note-1","text":"<new text>"}',
  },
  consolidate_notes: {
    required: ['ids', 'text'],
    allowed: ['type', 'ids', 'text', 'source', 'tags', 'session_id', 'kind', 'scope', 'status', 'workspaceId', 'refs'],
    aliases: ['evidence', 'workspace_id', 'superseded_by', 'lifecycle'],
    example: '{"type":"consolidate_notes","ids":["note-1","note-2"],"text":"<consolidated note text>"}',
  },
  archive_note: {
    required: ['id'],
    allowed: ['type', 'id', 'archived'],
    example: '{"type":"archive_note","id":"note-1"}',
  },
  delete_note: {
    required: ['id'],
    allowed: ['type', 'id'],
    example: '{"type":"delete_note","id":"note-1"}',
  },
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasValue(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

/** @returns the guide for one known action type, or null. */
export function guideForAction(type) {
  return Object.prototype.hasOwnProperty.call(ACTION_GUIDES, type) ? ACTION_GUIDES[type] : null
}

/** Required fields/groups the raw action is still missing. */
export function missingActionFields(type, raw) {
  const guide = guideForAction(type)
  if (!guide || !isRecord(raw)) return []
  const missing = []
  for (const field of guide.required ?? []) {
    if (!hasValue(raw[field])) missing.push(field)
  }
  for (const group of guide.either ?? []) {
    const satisfied = group.present === true
      ? group.any.some(entry => Object.prototype.hasOwnProperty.call(raw, entry.field))
      : group.any.some(entry => (
        Object.prototype.hasOwnProperty.call(entry, 'equals')
          ? raw[entry.field] === entry.equals
          : hasValue(raw[entry.field])
      ))
    if (!satisfied) missing.push(group.label)
  }
  return missing
}

/** Top-level fields this action does not accept (canonical fields + aliases). */
export function unexpectedActionFields(type, raw) {
  const guide = guideForAction(type)
  if (!guide || !isRecord(raw)) return []
  const accepted = new Set([...(guide.allowed ?? []), ...(guide.aliases ?? [])])
  return Object.keys(raw).filter(field => !accepted.has(field))
}

/** Human-readable required list, including the implicit type discriminator. */
export function requiredActionFieldsText(guide) {
  return ['type', ...(guide.required ?? []), ...(guide.either ?? []).map(group => group.label)].join(', ')
}

/**
 * Extra error lines appended to a rejected action. Successful calls never
 * build this text. An unknown/missing action type gets no guide: its original
 * error already lists the supported action names.
 */
export function actionValidationGuidance(type, raw) {
  const guide = guideForAction(type)
  if (!guide || !isRecord(raw)) return ''
  const missing = missingActionFields(type, raw)
  const unexpected = unexpectedActionFields(type, raw)
  return [
    `  Missing required fields: ${missing.length ? missing.join(', ') : 'none'}; unexpected fields: ${unexpected.length ? unexpected.join(', ') : 'none'}`,
    `  Required fields: ${requiredActionFieldsText(guide)}; allowed fields: ${guide.allowed.join(', ')}`,
    `  Minimal example (as one item in the actions array): ${guide.example}`,
  ].join('\n')
}

/**
 * Split-tool helpers. A split tool's arguments are the action's
 * own fields plus optional `confirm`; the internal `type` discriminator is
 * injected by the tool adapter and must never be accepted from the model.
 * These helpers are shared by preset.js (schema construction), core.js (error
 * receipts) and the split-tool tests so the three cannot drift apart.
 */
export function splitActionFields(type) {
  const guide = guideForAction(type)
  return guide ? guide.allowed.filter(field => field !== 'type') : []
}

export function splitActionRequiredFields(type) {
  const guide = guideForAction(type)
  return guide ? [...(guide.required ?? [])] : []
}

export function splitActionExample(type) {
  const guide = guideForAction(type)
  if (!guide) return ''
  try {
    const example = JSON.parse(guide.example)
    delete example.type
    return JSON.stringify(example)
  } catch {
    return guide.example
  }
}

/** Top-level tool-arg fields not accepted for a split action (type is rejected). */
export function splitUnexpectedActionFields(type, raw) {
  const guide = guideForAction(type)
  if (!guide || !isRecord(raw)) return []
  const accepted = new Set([
    ...guide.allowed.filter(field => field !== 'type'),
    ...(guide.aliases ?? []),
    'confirm',
  ])
  return Object.keys(raw).filter(field => !accepted.has(field))
}

/** Error receipt for a single split-tool call. `raw` is the model's args. */
export function splitActionValidationGuidance(type, raw) {
  const guide = guideForAction(type)
  if (!guide || !isRecord(raw)) return ''
  const unexpected = splitUnexpectedActionFields(type, raw)
  const missing = missingActionFields(type, raw)
  const requiredText = [...(guide.required ?? []), ...(guide.either ?? []).map(group => group.label)].join(', ') || 'none'
  const allowedText = [...guide.allowed.filter(field => field !== 'type'), 'confirm'].join(', ')
  return [
    `  Missing required fields: ${missing.length ? missing.join(', ') : 'none'}; unexpected fields: ${unexpected.length ? unexpected.join(', ') : 'none'}`,
    `  Required fields: ${requiredText}; allowed fields: ${allowedText}`,
    `  Minimal example (pass as this tool's arguments): ${splitActionExample(type)}`,
  ].join('\n')
}

/** Recovery instruction for field/structure failures only (never semantic). */
export const FIELD_RECOVERY_TEXT = 'Fix the fields and retry this call; do not retry unchanged.'

/**
 * Suppress the full field guide only when the error is genuinely self-contained:
 * it must state a consistent maximum, received length, overflow and minimum
 * removal count. Incomplete or arithmetic-inconsistent length messages keep
 * the full guide, just like empty-value and structural errors.
 */
export function isSelfContainedFieldError(message) {
  const text = String(message ?? '')
  const match = /is too long \(maximum (\d+) (?:characters|UTF-8 bytes); received (\d+), over by (\d+); remove at least (\d+)/.exec(text)
  if (!match) return false
  const maximum = Number(match[1])
  const received = Number(match[2])
  const over = Number(match[3])
  const remove = Number(match[4])
  return maximum > 0 && received > maximum && over === received - maximum && remove >= over
}

/**
 * Complete tool-local receipt for field/structure errors raised before core
 * validation (non-object args, wrong confirm type, rejected type injection).
 */
export function splitFieldErrorReceipt(toolName, type, raw, detail) {
  const guide = splitActionValidationGuidance(type, isRecord(raw) ? raw : {})
  const lines = [`${toolName} field/structure error: ${detail}`]
  if (guide) lines.push(guide)
  lines.push(FIELD_RECOVERY_TEXT)
  return lines.join('\n')
}
