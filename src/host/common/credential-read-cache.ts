import { stat } from 'node:fs/promises'

/**
 * An absent file is a known answer, not a cache miss: the store returns null
 * without decrypting, keeping the signed-out settings card cheap.
 */
export const ABSENT_CREDENTIAL = 'absent'

/**
 * File write time plus size. `null` (stat failed other than ENOENT) disables
 * caching for that read instead of risking a stale answer.
 */
export async function fileCredentialIdentity(path: string): Promise<string | null> {
  try {
    const stats = await stat(path)
    return `${stats.mtimeMs}:${stats.size}`
  } catch (error) {
    return isMissing(error) ? ABSENT_CREDENTIAL : null
  }
}

/**
 * Keyring has no file to compare, so a 15 s bucket shares bursts of lookups while
 * bounding how long another process's write can go unnoticed.
 */
export async function keyringCredentialIdentity(ttlMs: number): Promise<string> {
  return `bucket:${Math.floor(Date.now() / ttlMs)}`
}

/**
 * Reads spawn a process (~200 ms Windows), and one settings request reads several.
 * Reuse only while identity proves unchanged; read identity BEFORE value or a
 * concurrent write hides under the newer one.
 */
export class CredentialReadCache<T> {
  private entry: { identity: string; value: T | null } | null = null
  private pending: { identity: string; promise: Promise<T | null> } | null = null
  /**
   * Bumped on invalidation. An in-flight read from before the change must not fill
   * the snapshot: under a 15 s keyring bucket its bytes may be an already-spent
   * token, producing the double spend `freshAccount` prevents.
   */
  private generation = 0

  constructor(private readonly identity: () => Promise<string | null>) {}

  async load(read: () => Promise<T | null>): Promise<T | null> {
    const identity = await this.identity().catch(() => null)
    if (identity === null) return read()

    if (this.entry !== null && this.entry.identity === identity) return this.entry.value
    if (identity === ABSENT_CREDENTIAL) {
      this.entry = { identity, value: null }
      return null
    }
    if (this.pending !== null && this.pending.identity === identity) return this.pending.promise

    const generation = this.generation
    const promise = read()
    this.pending = { identity, promise }
    const settle = (value: T | null): void => {
      if (this.pending !== null && this.pending.promise === promise) this.pending = null
      // Started before invalidation: what it read is no longer stored.
      if (generation === this.generation) this.entry = { identity, value }
    }
    promise.then(settle, () => {
      if (this.pending !== null && this.pending.promise === promise) this.pending = null
    })
    return promise
  }

  /** Drop the snapshot; the next read consults storage and in-flight reads stop filling it. */
  invalidate(): void {
    this.generation += 1
    this.entry = null
    this.pending = null
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}