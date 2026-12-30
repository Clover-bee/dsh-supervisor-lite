/**
 * Typed validation errors for supervisor actions. Only field/structure errors
 * get the field-list guide and retry instruction; semantic/state errors keep
 * their actionable original message.
 */
export const FIELD_VALIDATION_CODE = 'FIELD_VALIDATION'

export class FieldValidationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FieldValidationError'
    this.code = FIELD_VALIDATION_CODE
  }
}

/**
 * Consistent actionable text for a length-limit failure. Every caller passes
 * the measured length and the same limit enforced by the validator.
 */
export function tooLongMessage(field, maximum, received, unit = 'characters') {
  const over = received - maximum
  const removeUnit = unit === 'characters' ? '' : ` ${unit}`
  return `${field} is too long (maximum ${maximum} ${unit}; received ${received}, over by ${over}; remove at least ${over}${removeUnit})`
}

export function isFieldValidationError(error) {
  return error?.code === FIELD_VALIDATION_CODE || error?.name === 'FieldValidationError'
}

export function asFieldValidationError(error) {
  if (isFieldValidationError(error)) return error
  return new FieldValidationError(error instanceof Error ? error.message : String(error))
}
