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

export function isFieldValidationError(error) {
  return error?.code === FIELD_VALIDATION_CODE || error?.name === 'FieldValidationError'
}

export function asFieldValidationError(error) {
  if (isFieldValidationError(error)) return error
  return new FieldValidationError(error instanceof Error ? error.message : String(error))
}
