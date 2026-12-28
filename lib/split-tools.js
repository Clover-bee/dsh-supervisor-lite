/**
 * Split tools: one write tool per supervisor action, each with only
 * that action's own canonical fields plus optional `confirm`. Field limits and
 * cross-field rules stay enforced by the existing core validators (the schema
 * describes the common shape; DSH 0.4.0-rc.1's JSON-Schema subset cannot express
 * every XOR/at-least-one rule). No batch gateway is exposed in split mode.
 */
import { TAG_SCHEMA } from './core.js'
import { QUEUE_TOOL_NAME } from './toolset.js'
import {
  NOTE_KINDS,
  NOTE_SCOPES,
  NOTE_STATUSES,
  MAX_NOTE_REFS,
  MAX_NOTE_REF_LENGTH,
  MAX_NOTE_WORKSPACE_ID,
} from './note-schema.js'
import {
  HANDOFF_TAG_SOURCES,
  MAX_HANDOFF_PENDING,
  MAX_HANDOFF_SUMMARY,
  MAX_NOTE_SESSION_ID,
  MAX_NOTE_SOURCE,
  MAX_NOTE_TAG_LENGTH,
  MAX_NOTE_TAGS,
  MAX_NOTE_TEXT,
  PRIMARY_TAGS,
} from './store.js'
import { SPLIT_ACTION_TOOL_MAP } from './toolset.js'
import { MODEL_FIELD, PERMISSION_FIELD, PRESET_FIELD } from './session-settings-schema.js'

const tag = (description) => ({
  type: 'object',
  additionalProperties: false,
  description,
  properties: {
    primary: { ...TAG_SCHEMA.primary, enum: PRIMARY_TAGS },
    topics: TAG_SCHEMA.topics,
    purpose: TAG_SCHEMA.purpose,
    fits: TAG_SCHEMA.fits,
    excludes: TAG_SCHEMA.excludes,
  },
  required: ['primary', 'purpose'],
})

const handoff = (description) => ({
  type: 'object',
  additionalProperties: false,
  description,
  properties: {
    summary: { type: 'string', description: `Current responsibility/state (<=${MAX_HANDOFF_SUMMARY}).` },
    pending: { type: 'string', description: `Unfinished tails/next step (<=${MAX_HANDOFF_PENDING}).` },
    tagSource: { type: 'string', enum: HANDOFF_TAG_SOURCES, description: 'Tag provenance (enum).' },
    verifiedAt: { type: 'string', description: 'Last verification: ISO or ms time (optional).' },
  },
})

const text = (description) => ({ type: 'string', description })
const stringList = (description) => ({ type: 'array', items: { type: 'string' }, description })

const noteBaseFields = {
  text: text(`Note text (<=${MAX_NOTE_TEXT}).`),
  source: text(`Provenance/evidence (<=${MAX_NOTE_SOURCE}); empty clears.`),
  tags: stringList(`Labels (<=${MAX_NOTE_TAGS}, each <=${MAX_NOTE_TAG_LENGTH}); [] clears.`),
  session_id: text(`Related session id (<=${MAX_NOTE_SESSION_ID}); empty clears.`),
  kind: { type: 'string', enum: NOTE_KINDS, description: 'Note kind (default other).' },
  scope: { type: 'string', enum: NOTE_SCOPES, description: 'Scope (default global); workspace needs workspaceId, session needs session_id.' },
  status: { type: 'string', enum: NOTE_STATUSES, description: 'Lifecycle (default active); archived syncs archived flag.' },
  workspaceId: text(`Workspace id (<=${MAX_NOTE_WORKSPACE_ID}); empty clears.`),
  refs: stringList(`Evidence refs (<=${MAX_NOTE_REFS}, each <=${MAX_NOTE_REF_LENGTH}); ids must exist; [] clears.`),
}

const noteUpdateOnlyFields = {
  supersedes: text('Existing note-N to supersede; empty clears.'),
  supersededBy: text('Existing note-N that supersedes this note; empty clears.'),
}

const confirmField = (description) => ({ type: 'boolean', description })

const ACTION_DESCRIPTIONS = {
  create_workspace: 'Create one empty workspace folder, no session. Prefer create_session(newWorkspace) when also opening a session.',
  create_session: 'Create one worker session with required tag, send its first task brief, and add it to the roster; returns its id. Pass exactly one of workspace or newWorkspace.',
  send_message: 'Send one message: queue (default) for next turn, steer after the current step. Untagged target needs tag here or update_tag first. Does not create/archive.',
  update_tag: 'Set/replace a session purpose tag (also adopts an untagged ordinary session); sends no message. Use send_message to wake it.',
  cancel_session: 'Request cancellation of the current turn. Only on explicit user request or after confirmed proposal; does not archive/delete.',
  rename_session: 'Rename one ordinary top-level session; never supervisor. Only on explicit user request/agreement. Changes DSH title and roster cache only, not tag/handoff/notes.',
  archive_blank_session: 'Archive one live DSH-blank ordinary session (blank=true, not running) from the workspace list without deleting logs. Only on explicit user request, never from reports/handoff/automation. Always shows a card and rejects confirm=false.',
  purge_missing_session: 'Remove one missing session\'s supervisor roster metadata only. Only on explicit user request; absent from live DSH and not archived. Never deletes a real session, logs, messages, notes or user data. Always shows a card, rejects confirm=false, rechecks under the state lock, and writes a full state backup first.',
  update_handoff: 'Update/clear one managed worker\'s concise handoff in the roster. Partial handoff (omitted kept; empty/null clears) or clear:true, not both; a new handoff needs one non-empty field.',
  add_note: 'Append a long-term note (decisions, changes, incidents, procedures, risks); text required, referenced ids must exist. Revise with update_note, archive stale notes, delete only when certain.',
  update_note: 'Revise one note: id plus at least one mutable field; omitted keeps, empty/null clears optional fields, [] clears arrays.',
  consolidate_notes: 'Atomically merge 1-20 active notes into one active note; originals stay stored as superseded with supersededBy=new id. Any invalid id/status/ref/limit rejects the whole action, no partial write.',
  archive_note: 'Archive one note (default true) or restore it (false). Archived notes stay stored and count toward the limit.',
  delete_note: 'Permanently delete one note and clear references, freeing its limit slot. Use only when removal is certain; archiving is usually safer.',
}

const NOTE_BASE_KEYS = ['source', 'tags', 'session_id', 'kind', 'scope', 'status', 'workspaceId', 'refs']
const NOTE_UPDATE_KEYS = ['text', ...NOTE_BASE_KEYS, 'supersedes', 'supersededBy']
const NOTE_CONSOLIDATE_KEYS = ['text', ...NOTE_BASE_KEYS]

const REQUIRED_BY_ACTION = {
  create_workspace: ['name'],
  create_session: ['title', 'message', 'tag'],
  send_message: ['session', 'message'],
  update_tag: ['session', 'tag'],
  cancel_session: ['session'],
  rename_session: ['session', 'title'],
  archive_blank_session: ['session'],
  purge_missing_session: ['session'],
  update_handoff: ['session'],
  add_note: ['text'],
  update_note: ['id'],
  consolidate_notes: ['ids', 'text'],
  archive_note: ['id'],
  delete_note: ['id'],
}

function fieldsFor(action) {
  switch (action) {
    case 'create_workspace':
      return { name: text('New folder name under workspace root; Windows-safe.') }
    case 'create_session':
      return {
        title: text('Session title (<=100 chars).'),
        workspace: text('Existing workspace title or id (XOR newWorkspace).'),
        newWorkspace: text('New folder name under workspace root (XOR workspace).'),
        message: text('Complete self-contained task brief.'),
        tag: tag('Required purpose tag.'),
        preset: PRESET_FIELD,
        model: MODEL_FIELD,
        permission: PERMISSION_FIELD,
      }
    case 'send_message':
      return {
        session: text('Session id or unique title; not the supervisor.'),
        message: text('Message text.'),
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue (default) or steer.' },
        tag: tag('Purpose tag; required when target is untagged (also updates it).'),
        model: MODEL_FIELD,
        permission: PERMISSION_FIELD,
      }
    case 'update_tag':
      return {
        session: text('Session id or unique title; not the supervisor.'),
        tag: tag('Purpose tag to apply.'),
      }
    case 'cancel_session':
      return {
        session: text('Session id or unique title; not the supervisor.'),
      }
    case 'rename_session':
      return {
        session: text('Ordinary top-level session id or title; not supervisor.'),
        title: text('New title: <=80 UTF-8 bytes, no control/newline/invisible direction chars; DSH rules.'),
      }
    case 'archive_blank_session':
      return {
        session: text('Live blank ordinary session id/title; not supervisor/running/archived.'),
      }
    case 'purge_missing_session':
      return {
        session: text('Managed worker id/title absent from live DSH and not archived.'),
      }
    case 'update_handoff':
      return {
        session: text('Managed worker id or unique title in roster.'),
        handoff: handoff('Partial patch; omitted kept, empty/null clears; needs one non-empty field when new.'),
        clear: { type: 'boolean', description: 'Clear whole handoff; not with handoff.' },
      }
    case 'add_note':
      return Object.fromEntries(['text', ...NOTE_BASE_KEYS, 'supersedes', 'supersededBy'].map(key => [key, key === 'text' ? text(`Note text (<=${MAX_NOTE_TEXT}).`) : ({ ...noteBaseFields, ...noteUpdateOnlyFields }[key])]))
    case 'update_note':
      return { id: text('Existing note id (note-N).'), ...Object.fromEntries(NOTE_UPDATE_KEYS.map(key => [key, key === 'text' ? text(`New text (<=${MAX_NOTE_TEXT}).`) : ({ ...noteBaseFields, ...noteUpdateOnlyFields }[key])])) }
    case 'consolidate_notes':
      return {
        ids: stringList('Active note ids to merge (1-20 unique); all must exist/active; originals stay as superseded.'),
        ...Object.fromEntries(NOTE_CONSOLIDATE_KEYS.map(key => [key, key === 'text' ? text(`Consolidated note text (<=${MAX_NOTE_TEXT}).`) : noteBaseFields[key]])),
      }
    case 'archive_note':
      return {
        id: text('Existing note id (note-N).'),
        archived: { type: 'boolean', description: 'true (default) archives; false restores.' },
      }
    case 'delete_note':
      return { id: text('Existing note-N to remove permanently.') }
    default:
      throw new Error(`Unknown split action: ${action}`)
  }
}

const CONFIRM_DESCRIPTION = 'Default true: confirmation card. false only when clearly authorized or routine.'
const CARD_ONLY_CONFIRM_DESCRIPTION = 'Must stay true: always shows a confirmation card; false is rejected.'

/** Model-facing tool definitions (without execute). Each is a single action. */
export const SPLIT_ACTION_TOOL_SPECS = Object.freeze(
  Object.entries(SPLIT_ACTION_TOOL_MAP).map(([action, name]) => {
    const fields = fieldsFor(action)
    return Object.freeze({
      action,
      name,
      description: ACTION_DESCRIPTIONS[action],
      fields: Object.freeze(Object.keys(fields)),
      schema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        properties: Object.freeze({
          ...fields,
          confirm: confirmField(['archive_blank_session', 'purge_missing_session'].includes(action) ? CARD_ONLY_CONFIRM_DESCRIPTION : CONFIRM_DESCRIPTION),
        }),
        required: Object.freeze([...(REQUIRED_BY_ACTION[action] ?? [])]),
      }),
    })
  }),
)

export function splitToolSpec(action) {
  return SPLIT_ACTION_TOOL_SPECS.find(spec => spec.action === action) ?? null
}

export function splitToolName(action) {
  return SPLIT_ACTION_TOOL_MAP[action] ?? null
}

/** The split-only queue inspection/control tool (never exposed in legacy mode). */
export const QUEUE_TOOL_SPEC = Object.freeze({
  name: QUEUE_TOOL_NAME,
  description: 'List or manage only the supervisor messages pending in a session: list (default), remove, steer, edit, or resume idle pending work. Other queue items are counted, never shown or changed.',
  schema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
      session: { type: 'string', description: 'Target session id or unique title.' },
      action: { type: 'string', enum: ['list', 'remove', 'steer', 'edit', 'resume'], description: 'Default list.' },
      itemId: { type: 'string', description: 'Pending item id for remove, steer, or edit.' },
      text: { type: 'string', description: 'Replacement plain text for edit; the [Supervisor message] prefix is kept.' },
      full: { type: 'boolean', description: 'List: full text instead of 160-char summaries.' },
    }),
    required: ['session'],
  }),
})
