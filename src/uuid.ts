/** ADR Uuid: RFC-4122/9562 with version/variant bits. Nil UUID is rejected. Length-only checks are not enough. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/

export function isStrictUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value) && value.toLowerCase() !== NIL_UUID
}

/** Canonical lowercase strict UUID, or null. Uppercase forms are rejected for approval paths. */
export function canonicalUuid(value: unknown): string | null {
  if (!isStrictUuid(value)) return null
  const lower = value.toLowerCase()
  return value === lower ? value : null
}

export function assertStrictUuid(value: unknown, label = 'id'): string {
  if (!isStrictUuid(value)) {
    throw Object.assign(new Error(`${label} is not a UUID`), { code: 'invalid_params' })
  }
  return value
}

export function assertCanonicalUuid(value: unknown, label = 'id'): string {
  const id = canonicalUuid(value)
  if (!id) {
    throw Object.assign(new Error(`${label} is not a canonical UUID`), { code: 'invalid_params' })
  }
  return id
}
