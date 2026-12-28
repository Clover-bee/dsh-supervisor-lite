/**
 * Structured long-term memory fields on top of the existing notes ledger.
 *
 * Pure schema helpers shared by store normalization, core validation and
 * catalog rendering. No I/O and no dependency on the Host/Context.
 */
import { FieldValidationError } from './validation-errors.js'

export const NOTE_KINDS = ['preference', 'decision', 'fact', 'incident', 'procedure', 'risk', 'other']
export const NOTE_SCOPES = ['global', 'workspace', 'session']
export const NOTE_STATUSES = ['active', 'superseded', 'archived']
export const NOTE_SORT_MODES = ['newest', 'relevance']

export const NOTE_KIND_LABELS = Object.freeze({
  preference: 'preference',
  decision: 'decision',
  fact: 'fact',
  incident: 'incident',
  procedure: 'procedure',
  risk: 'risk',
  other: 'other',
})
export const NOTE_SCOPE_LABELS = Object.freeze({ global: 'global', workspace: 'workspace', session: 'session' })
export const NOTE_STATUS_LABELS = Object.freeze({ active: 'active', superseded: 'superseded', archived: 'archived' })

// Kept for notesQuery compatibility only; never rendered in tool output.
const NOTE_KIND_SEARCH_ALIASES = Object.freeze({
  preference: '偏好', decision: '决策', fact: '事实', incident: '故障 事件',
  procedure: '流程', risk: '风险', other: '其他',
})
const NOTE_SCOPE_SEARCH_ALIASES = Object.freeze({ global: '全局', workspace: '工作区', session: '会话' })
const NOTE_STATUS_SEARCH_ALIASES = Object.freeze({ active: '生效 活跃', superseded: '已替代 替代', archived: '已归档 归档' })

export const MAX_NOTE_WORKSPACE_ID = 120
export const MAX_NOTE_REFS = 8
export const MAX_NOTE_REF_LENGTH = 300
export const MAX_NOTE_SUPERSEDES = 20

const KIND_ALIASES = Object.freeze({
  preference: 'preference', 偏好: 'preference',
  decision: 'decision', 决策: 'decision',
  fact: 'fact', 事实: 'fact',
  incident: 'incident', 故障: 'incident', 事件: 'incident',
  procedure: 'procedure', 流程: 'procedure',
  risk: 'risk', 风险: 'risk',
  other: 'other', 其他: 'other',
})
const SCOPE_ALIASES = Object.freeze({
  global: 'global', 全局: 'global',
  workspace: 'workspace', 工作区: 'workspace',
  session: 'session', 会话: 'session',
})
const STATUS_ALIASES = Object.freeze({
  active: 'active', 生效: 'active', 活跃: 'active',
  superseded: 'superseded', 已替代: 'superseded', 替代: 'superseded',
  archived: 'archived', 已归档: 'archived', 归档: 'archived',
})

export function canonicalNoteKind(value) {
  if (typeof value !== 'string') return null
  return KIND_ALIASES[value.trim().toLowerCase()] ?? null
}

export function canonicalNoteScope(value) {
  if (typeof value !== 'string') return null
  return SCOPE_ALIASES[value.trim().toLowerCase()] ?? null
}

export function canonicalNoteStatus(value) {
  if (typeof value !== 'string') return null
  return STATUS_ALIASES[value.trim().toLowerCase()] ?? null
}

function isClearValue(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
}

export function parseNoteKind(value, label) {
  if (isClearValue(value)) return 'other'
  const kind = canonicalNoteKind(value)
  if (kind === null) {
    throw new FieldValidationError(`${label} kind must be one of: ${NOTE_KINDS.join(' / ')} (Chinese input aliases are also accepted; received: ${JSON.stringify(value)})`)
  }
  return kind
}

export function parseNoteScope(value, label) {
  if (isClearValue(value)) return 'global'
  const scope = canonicalNoteScope(value)
  if (scope === null) {
    throw new FieldValidationError(`${label} scope must be one of: ${NOTE_SCOPES.join(' / ')} (Chinese input aliases are also accepted; received: ${JSON.stringify(value)})`)
  }
  return scope
}

export function parseNoteStatus(value, label) {
  if (isClearValue(value)) return 'active'
  const status = canonicalNoteStatus(value)
  if (status === null) {
    throw new FieldValidationError(`${label} status must be one of: ${NOTE_STATUSES.join(' / ')} (Chinese input aliases are also accepted; received: ${JSON.stringify(value)})`)
  }
  return status
}

function cleanRefPart(value) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeNoteRefs(value, label) {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw new FieldValidationError(`${label} refs must be an array of strings (at most ${MAX_NOTE_REFS} items, each at most ${MAX_NOTE_REF_LENGTH} characters)`)
  const refs = []
  for (const raw of value) {
    if (typeof raw !== 'string') throw new FieldValidationError(`${label} every item in refs must be a string`)
    const ref = cleanRefPart(raw)
    if (ref === '') throw new FieldValidationError(`${label} refs[] must not be empty`)
    if (ref.length > MAX_NOTE_REF_LENGTH) {
      throw new FieldValidationError(`${label} refs[] is too long (each at most ${MAX_NOTE_REF_LENGTH} characters; received ${ref.length})`)
    }
    if (!refs.includes(ref)) refs.push(ref)
  }
  if (refs.length > MAX_NOTE_REFS) throw new FieldValidationError(`${label} refs allows at most ${MAX_NOTE_REFS} items (received ${refs.length})`)
  return refs
}

/** Supersedes accepts a single note id or an array (for consolidated notes). */
export function normalizeSupersedesValue(value) {
  if (typeof value === 'string') {
    const id = value.trim()
    return id === '' ? null : id
  }
  if (!Array.isArray(value)) return null
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id !== '' && !ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) return null
  return ids.length === 1 ? ids[0] : ids
}

export function noteSupersedesList(note) {
  const value = normalizeSupersedesValue(note?.supersedes)
  if (value === null) return []
  return Array.isArray(value) ? value : [value]
}

/**
 * Normalize a stored note in place. Adds defaults without dropping any old
 * fields (text/source/tags/session_id/archived/createdAt/updatedAt or unknown
 * fields), so old notes remain readable and lossless.
 */
export function normalizeStoredNote(note) {
  if (!note || typeof note !== 'object' || Array.isArray(note)) return note
  const kind = canonicalNoteKind(note.kind) ?? 'other'
  const workspaceId = typeof note.workspaceId === 'string'
    ? note.workspaceId
    : (typeof note.workspace_id === 'string' ? note.workspace_id : null)
  const scope = canonicalNoteScope(note.scope) ?? (workspaceId ? 'workspace' : 'global')
  const rawStatus = canonicalNoteStatus(note.status)
  const archived = note.archived === true || rawStatus === 'archived'
  const preArchiveStatus = canonicalNoteStatus(note.preArchiveStatus)
  let status
  if (archived) {
    const previous = preArchiveStatus === 'superseded' || preArchiveStatus === 'active'
      ? preArchiveStatus
      : (rawStatus === 'superseded' ? 'superseded' : (note.supersededBy ? 'superseded' : 'active'))
    status = 'archived'
    note.archived = true
    note.preArchiveStatus = previous
  } else {
    status = rawStatus === 'superseded' || (!rawStatus && note.supersededBy) ? 'superseded' : 'active'
    if (note.archived === false || note.preArchiveStatus !== undefined) delete note.preArchiveStatus
    delete note.archived
  }
  note.kind = kind
  note.scope = scope
  note.status = status
  if (workspaceId !== null && workspaceId.trim() !== '') note.workspaceId = workspaceId
  else delete note.workspaceId
  delete note.workspace_id
  if (Object.prototype.hasOwnProperty.call(note, 'supersedes')) {
    const supersedes = normalizeSupersedesValue(note.supersedes)
    if (supersedes === null) delete note.supersedes
    else note.supersedes = supersedes
  }
  if (note.supersededBy === undefined && typeof note.superseded_by === 'string') note.supersededBy = note.superseded_by
  delete note.superseded_by
  if (Object.prototype.hasOwnProperty.call(note, 'refs')) {
    if (!Array.isArray(note.refs)) delete note.refs
    else {
      const refs = note.refs.filter(item => typeof item === 'string' && item.trim() !== '')
      if (refs.length === 0) delete note.refs
      else note.refs = refs
    }
  }
  return note
}

function noteSearchHaystack(note) {
  return [
    note.text,
    note.source,
    note.session_id,
    note.workspaceId,
    note.kind,
    NOTE_KIND_LABELS[note.kind],
    NOTE_KIND_SEARCH_ALIASES[note.kind],
    note.scope,
    NOTE_SCOPE_LABELS[note.scope],
    NOTE_SCOPE_SEARCH_ALIASES[note.scope],
    note.status,
    NOTE_STATUS_LABELS[note.status],
    NOTE_STATUS_SEARCH_ALIASES[note.status],
    ...(Array.isArray(note.supersedes) ? note.supersedes : [note.supersedes]),
    note.supersededBy,
    ...(Array.isArray(note.tags) ? note.tags : []),
    ...(Array.isArray(note.refs) ? note.refs : []),
  ].filter(value => value !== undefined && value !== null && value !== '').join(' ').toLowerCase()
}

export function noteMatchesTerms(note, terms) {
  if (!Array.isArray(terms) || terms.length === 0) return true
  const haystack = noteSearchHaystack(note)
  return terms.every(term => haystack.includes(term))
}

function countOccurrences(text, needle) {
  if (needle === '') return 0
  return text.split(needle).length - 1
}

export function noteRelevance(note, terms) {
  if (!Array.isArray(terms) || terms.length === 0) return 0
  const primary = String(note.text ?? '').toLowerCase()
  const secondary = noteSearchHaystack(note)
  let score = 0
  for (const term of terms) {
    score += countOccurrences(primary, term) * 4 + countOccurrences(secondary, term)
  }
  return score
}
