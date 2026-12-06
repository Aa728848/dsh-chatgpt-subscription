/**
 * Local shape of DSH's credential record seam, avoiding a type import that would
 * depend on a package older supported hosts may not ship. Records suit the pool:
 * payload is owner-defined JSON, unlike the env-var string slot reserved for keys.
 */

export interface CredentialGrantRecord {
  readonly kind: 'grant'
  readonly payload: unknown
}

/**
 * Copied from the seam's own key-segment rule: a key it rejects on the next start
 * would stop the whole credential document from parsing.
 */
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

export function isCredentialKeySegment(value: string): boolean {
  return KEY_SEGMENT_PATTERN.test(value)
}

/**
 * The seam calls this plugin makes with a `<scope>/<id>` key; brands are erased at
 * runtime, so segment validity is checked here.
 */
export interface CredentialsRecordSeam {
  readRecord(key: string): Promise<CredentialGrantRecord | undefined>
  modifyRecord(
    key: string,
    mutate: (current: CredentialGrantRecord | undefined) => Promise<CredentialGrantRecord | undefined>,
  ): Promise<CredentialGrantRecord | undefined>
  deleteRecord(key: string): Promise<void>
}

/**
 * Verified by shape, not `!== undefined`: a host may expose a same-named service,
 * and half the calls would fail after a token exchange.
 */
export function asCredentialsSeam(service: unknown): CredentialsRecordSeam | undefined {
  if (typeof service !== 'object' || service === null) return undefined
  const candidate = service as Partial<CredentialsRecordSeam>
  if (typeof candidate.readRecord !== 'function'
    || typeof candidate.modifyRecord !== 'function'
    || typeof candidate.deleteRecord !== 'function') {
    return undefined
  }
  return candidate as CredentialsRecordSeam
}

/**
 * Scope by plugin, not provider line; payloads stay apart by id. Both segments
 * are validated before writing, because the seam does not validate on write and
 * a bad key would break activation on the next start.
 */
export function credentialsRecordKey(scope: string, id: string): string {
  for (const segment of [scope, id]) {
    if (!isCredentialKeySegment(segment)) {
      throw new TypeError(`credential key segment "${segment}" must match ${String(KEY_SEGMENT_PATTERN)}`)
    }
  }
  return `${scope}/${id}`
}
