import type { CredentialStorageDto } from '../../../shared/contracts.ts'

/**
 * Markers are flattened because pool hooks receive the credential, not the account.
 * Borrowed snapshots never refresh; every created account writes the marker, including
 * false, so re-authorization cannot leave adopted:true.
 */
export interface AdoptedCredentialMarkers {
  adopted?: true
  source?: string
  sourcePath?: string
}

export interface StoredOAuthCredentials extends AdoptedCredentialMarkers {
  accessToken: string
  refreshToken: string
  idToken?: string
  expiresAt: number
  accountId?: string
  /**
   * Stable signer id persisted so a rotation returning an opaque token cannot make
   * one account look like two.
   */
  userId?: string
  email?: string
  planType?: string
}

export interface CredentialStore<T> {
  load(): Promise<T | null>
  save(value: T): Promise<void>
  clear(): Promise<void>
  /**
   * Optional cheap commit for caller-verified bookkeeping-only changes. The store
   * must check that storage still equals `previous` and return false without
   * writing when it cannot apply the change safely; the caller then uses save().
   */
  saveBookkeeping?(value: T, previous: T): Promise<boolean>
}

/**
 * Distinct from an unreachable store: the next write repairs corruption, while
 * treating an unreadable store as empty would erase every account.
 */
export class CorruptStoredDocumentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CorruptStoredDocumentError'
  }
}

export function isCorruptStoredDocument(error: unknown): error is CorruptStoredDocumentError {
  return error instanceof CorruptStoredDocumentError
}

export interface TokenStore extends CredentialStore<StoredOAuthCredentials> {
  readonly storage: Omit<CredentialStorageDto, 'available'>
}

export class MemoryTokenStore implements TokenStore {
  readonly storage = { kind: 'memory', encrypted: false } as const
  private value: StoredOAuthCredentials | null = null

  async load(): Promise<StoredOAuthCredentials | null> {
    return this.value === null ? null : structuredClone(this.value)
  }

  async save(value: StoredOAuthCredentials): Promise<void> {
    this.value = structuredClone(value)
  }

  async clear(): Promise<void> {
    this.value = null
  }
}

export function parseStoredCredentials(value: unknown): StoredOAuthCredentials {
  if (typeof value !== 'object' || value === null) throw new Error('credential bundle is not an object')
  const record = value as Record<string, unknown>
  if (typeof record.accessToken !== 'string' || record.accessToken === '') throw new Error('access token is missing')
  if (typeof record.refreshToken !== 'string' || record.refreshToken === '') throw new Error('refresh token is missing')
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) throw new Error('expiry is invalid')
  const optional = (key: string): string | undefined => {
    const candidate = record[key]
    if (candidate === undefined) return undefined
    if (typeof candidate !== 'string') throw new Error(`${key} is invalid`)
    return candidate
  }
  const credentials: StoredOAuthCredentials = {
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresAt: record.expiresAt,
    idToken: optional('idToken'),
    accountId: optional('accountId'),
    userId: optional('userId'),
    email: optional('email'),
    planType: optional('planType'),
  }
  // Restore the marker with the record, or the first pool write would make a
  // never-refreshed borrowed row look plugin-owned and rotate a grant we do not
  // own. `adopted` is the discriminant, so a partial marker keeps the row managed.
  if (record.adopted === true) {
    const source = optional('source')
    if (source !== undefined) {
      credentials.adopted = true
      credentials.source = source
      const sourcePath = optional('sourcePath')
      if (sourcePath !== undefined) credentials.sourcePath = sourcePath
    }
  }
  return credentials
}
