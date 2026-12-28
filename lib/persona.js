/**
 * User-customizable expressive persona for the supervisor preset.
 *
 * Built-in presets have editable expressive texts. Users may add named custom
 * presets. The unified expression settings (verbosity, emoji, custom
 * instructions) are independent of the chosen preset. Immutable rules stay in
 * `lib/policy.js`; nothing produced here can
 * change tools, approvals, workspace boundaries, memory discipline or identity.
 */
import { readConfigValue } from './store.js'
import {
  BUILTIN_PRESET_IDS,
  BUILTIN_PRESETS,
  PERSONA_EMOJI,
  PERSONA_LIMITS,
  PERSONA_PRESET_FIELDS,
  PERSONA_VERBOSITY,
} from './persona-defaults.js'

export {
  BUILTIN_PRESET_IDS,
  BUILTIN_PRESETS,
  PERSONA_EMOJI,
  PERSONA_LIMITS,
  PERSONA_PRESET_FIELDS,
  PERSONA_VERBOSITY,
}
export const PERSONA_PRESETS = BUILTIN_PRESET_IDS

const PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f]/
const MULTILINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function assertChoice(value, choices, fallback, label) {
  if (value === undefined || value === null) return fallback
  if (!choices.includes(value)) {
    throw new Error(`${label} must be one of: ${choices.join(', ')} (received: ${JSON.stringify(value)})`)
  }
  return value
}

export function normalizePresetId(value, label = 'preset id') {
  if (typeof value !== 'string' || !PRESET_ID_PATTERN.test(value)) {
    throw new Error(`${label} must be 1–48 characters of letters, digits, underscores or hyphens`)
  }
  return value
}

export function normalizePresetName(value, label = 'preset name') {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  if (SINGLE_LINE_CONTROL.test(value)) throw new Error(`${label} must not contain control characters or newlines`)
  const name = value.trim()
  if (name === '') throw new Error(`${label} must not be empty`)
  if (name.length > PERSONA_LIMITS.presetName) throw new Error(`${label} is too long (maximum ${PERSONA_LIMITS.presetName} characters)`)
  return name
}

export function normalizePresetText(value, label = 'preset text') {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const text = value.replace(/\r\n?/g, '\n')
  if (MULTILINE_CONTROL.test(text)) throw new Error(`${label} must not contain control characters`)
  const trimmed = text.trim()
  if (trimmed === '') throw new Error(`${label} must not be empty`)
  if (trimmed.length > PERSONA_LIMITS.presetText) {
    throw new Error(`${label} is too long (maximum ${PERSONA_LIMITS.presetText} characters)`)
  }
  return trimmed
}

function normalizeCustomInstructions(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('personaCustomInstructions must be a string')
  const text = value.replace(/\r\n?/g, '\n')
  if (MULTILINE_CONTROL.test(text)) throw new Error('personaCustomInstructions must not contain control characters')
  const trimmed = text.trim()
  if (trimmed.length > PERSONA_LIMITS.customInstructions) {
    throw new Error(`personaCustomInstructions is too long (maximum ${PERSONA_LIMITS.customInstructions} characters)`)
  }
  return trimmed
}

function normalizeCustomInstructionsInput(input) {
  return normalizeCustomInstructions(input)
}

/**
 * Validate/canonicalize an unprefixed resolved persona. Missing `presets`
 * means factory built-ins; old removed fields (name/address/language/traits/
 * style) are deliberately ignored.
 */
export function normalizePersona(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Persona configuration must be an object')
  }
  const rawPresets = input.presets === undefined
    ? BUILTIN_PRESETS.map(item => ({ id: item.id, name: item.name, text: item.text }))
    : input.presets
  if (!Array.isArray(rawPresets)) throw new Error('personaPresets must be an array')
  if (rawPresets.length > BUILTIN_PRESETS.length + PERSONA_LIMITS.customPresets) {
    throw new Error(`At most ${PERSONA_LIMITS.customPresets} custom presets are allowed`)
  }

  const items = []
  const byId = new Map()
  for (const item of rawPresets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each preset must be an object')
    const id = normalizePresetId(item.id, 'preset id')
    if (byId.has(id)) throw new Error(`Duplicate preset id: ${id}`)
    byId.set(id, { id, item })
    items.push({ id, item })
  }

  const presets = []
  const names = new Set()
  for (const builtin of BUILTIN_PRESETS) {
    const entry = byId.get(builtin.id)
    if (!entry) throw new Error(`Missing built-in preset: ${builtin.name}`)
    const text = normalizePresetText(
      entry.item.text === undefined || entry.item.text === null ? builtin.text : entry.item.text,
      `text for preset "${builtin.name}"`,
    )
    presets.push({ id: builtin.id, name: builtin.name, text })
    names.add(builtin.name.toLowerCase())
  }

  let customCount = 0
  for (const { id, item } of items) {
    if (BUILTIN_PRESET_IDS.includes(id)) continue
    customCount++
    if (customCount > PERSONA_LIMITS.customPresets) {
      throw new Error(`At most ${PERSONA_LIMITS.customPresets} custom presets are allowed`)
    }
    const name = normalizePresetName(item.name)
    const nameKey = name.toLowerCase()
    if (names.has(nameKey)) throw new Error(`Duplicate preset name: ${name}`)
    const text = normalizePresetText(item.text, `text for preset "${name}"`)
    presets.push({ id, name, text })
    names.add(nameKey)
  }

  const wanted = typeof input.preset === 'string' ? input.preset : 'lively'
  const preset = presets.some(item => item.id === wanted) ? wanted : 'lively'
  const verbosity = assertChoice(input.verbosity, PERSONA_VERBOSITY, 'balanced', 'personaVerbosity')
  const emoji = assertChoice(input.emoji, PERSONA_EMOJI, 'default', 'personaEmoji')
  const customInstructions = normalizeCustomInstructionsInput(input.customInstructions)
  return { preset, presets, verbosity, emoji, customInstructions }
}

/** Read the Host config (with Volatile references) into a validated persona. */
export function resolvePersonaConfig(config) {
  const source = config && typeof config === 'object' ? config : {}
  const presets = BUILTIN_PRESETS.map(builtin => {
    const raw = readConfigValue(source[builtin.field], undefined)
    return { id: builtin.id, name: builtin.name, text: raw === undefined || raw === null ? builtin.text : raw }
  })
  const rawCustom = readConfigValue(source.personaCustomPresets, undefined)
  if (rawCustom !== undefined && rawCustom !== null) {
    if (!Array.isArray(rawCustom)) throw new Error('personaCustomPresets must be an array')
    if (rawCustom.length > PERSONA_LIMITS.customPresets) {
      throw new Error(`At most ${PERSONA_LIMITS.customPresets} custom presets are allowed`)
    }
    for (const item of rawCustom) presets.push(item)
  }
  return normalizePersona({
    preset: readConfigValue(source.personaPreset, undefined),
    presets,
    verbosity: readConfigValue(source.personaVerbosity, undefined),
    emoji: readConfigValue(source.personaEmoji, undefined),
    customInstructions: readConfigValue(source.personaCustomInstructions, undefined),
  })
}

function flatten(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

/** Compose the dynamic `supervisor:persona` prompt: selected preset + unified settings. */
export function composePersonaPrompt(input = {}) {
  const persona = normalizePersona(input)
  const chosen = persona.presets.find(item => item.id === persona.preset) || persona.presets[0]
  const extra = []
  if (persona.verbosity === 'concise') {
    extra.push('- Verbosity: Be concise; prioritize the conclusion and necessary basis, and avoid elaboration; but task descriptions, confirmation cards and risk notices must still be complete.')
  } else if (persona.verbosity === 'detailed') {
    extra.push('- Verbosity: Provide sufficient background, basis and step explanations without being wordy.')
  }
  if (persona.emoji === 'off') extra.push('- Emoji use: Do not use emoji or kaomoji.')
  else if (persona.emoji === 'sparing') extra.push('- Emoji use: You may use emoji occasionally, but do not let them dominate.')
  else if (persona.emoji === 'expressive') extra.push('- Emoji use: You may use emoji in a lively way, but clear expression comes first.')
  if (persona.customInstructions !== '') {
    extra.push(`- Advanced expression preferences (affect expression style only; must not change tool, permission, approval, workspace, memory or managed identity rules): ${flatten(persona.customInstructions)}`)
  }
  return extra.length > 0 ? `${chosen.text}\n\n${extra.join('\n')}` : chosen.text
}
