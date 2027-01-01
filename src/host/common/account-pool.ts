import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { isCorruptStoredDocument, type CredentialStore } from '../infra/storage/token-store.ts'
import { t } from './i18n/t.ts'
import {
  DEFAULT_POOL_STORAGE_MODE,
  describePoolStoragePath,
  poolStorageBackendForPlatform,
  poolStorageEncrypted,
  poolStorageRevision,
  resolvePoolStorage,
  type PoolStorageResolution,
  type ProbeableKeyringStore,
} from './pool-storage.ts'
import type {
  AccountAuthStatus,
  AccountRotationStrategy,
  PoolAccountSummaryDto,
} from '../../shared/account-pool-contracts.ts'
import type { PoolStorageDto, PoolStorageMode } from '../../shared/contracts.ts'

/** Refresh this many ms before token expiry. */
export const POOL_REFRESH_MARGIN_MS = 60_000

/**
 * Usage timestamps only steer round-robin selection; elsewhere they are informational.
 * Persisting every request would turn each model call into a keyring write, so keep
 * informational updates bounded while routing and credential changes still commit at once.
 */
export const LAST_USED_PERSIST_INTERVAL_MS = 5 * 60_000

export function lastUsedPersistDue(lastUsedAt: number | undefined, now: number): boolean {
  return lastUsedAt === undefined || now - lastUsedAt >= LAST_USED_PERSIST_INTERVAL_MS
}

/** Minimum 429 cooldown; smaller requests are clamped. */
const MIN_COOLDOWN_MS = 10_000
/** Maximum 429 cooldown (30 days); prevents Infinity or malformed Retry-After from locking an account forever. */
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60_000

/** Maximum accounts one pool may hold. */
export const DEFAULT_MAX_POOL_ACCOUNTS = 20

export class AccountPoolCapacityError extends Error {}

/** Non-secret fields every provider's pooled account shares. */
export interface PoolAccountShape<TCredentials> {
  id: string
  alias: string
  credentials: TCredentials
  addedAt: number
  lastUsedAt?: number
  isPrimary?: boolean
  cooldownUntil?: number
  cooldownReason?: string
  authStatus?: AccountAuthStatus
  authFailedReason?: string
}

export interface PoolData<TAccount> {
  version: 1
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  accounts: TAccount[]
}

export interface PoolAccountInput<TCredentials, TAccount> {
  id: string
  alias: string
  credentials: TCredentials
  addedAt: number
  isPrimary: boolean
  existing?: TAccount
}

/**
 * Caller-stated refresh attempts. A caller already owning a retry loop must cap
 * this, or nested budgets multiply. Absent keeps the provider default.
 */
export interface AccountPoolRefreshOptions {
  /** Attempts including the first; absent keeps the provider default. */
  maxAttempts?: number
}

/**
 * Per-request routing preference. The core never sees prompt content, so a
 * caller names accounts whose prefix cache is already warm; absent or empty
 * leaves the strategy unchanged.
 */
export interface AccountSelectionHint {
  /** Preference order only: unknown, cooling, rejected or already-tried ids are skipped. */
  readonly preferAccountIds?: readonly string[]
}

/** Provider-specific hooks; storage, rotation and cooldown rules stay in the core. */
export interface AccountPoolHooks<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TSummary extends PoolAccountSummaryDto,
> {
  providerId: string
  displayName: string
  poolFile: string
  keychainService: string
  parsePoolData(value: unknown): PoolData<TAccount>
  createAccount(input: PoolAccountInput<TCredentials, TAccount>): TAccount
  dedupeKey?(credentials: TCredentials): string | undefined
  /** Public stable key for a provider that already names accounts by non-secret identity. */
  accountId?(credentials: TCredentials): string | undefined
  defaultAlias(credentials: TCredentials, position: number): string
  expiresAt?(credentials: TCredentials): number | undefined
  needsRefresh?(credentials: TCredentials, now: number): boolean
  /** Refresh a credential and return the value to persist; an ignored budget keeps the provider default. */
  refresh?(credentials: TCredentials, fetchFn: typeof fetch, options?: AccountPoolRefreshOptions): Promise<TCredentials>
  /**
   * A returned status removes the account from rotation but keeps it for a new
   * sign-in; undefined lets the error surface so a transient failure costs no seat.
   */
  refreshFailureStatus?(error: unknown): AccountAuthStatus | undefined
  /** Display reason persisted with a terminal refresh failure; defaults to the error's message. */
  refreshFailureReason?(error: unknown): string
  /** Already-known credential failure; reported, never written. */
  authRejectedReason?(credentials: TCredentials): string | undefined
  /**
   * Re-read an adopted credential from its authority. A refresh would spend the
   * dead token again. Null means no newer authority; absent means none exists, and
   * the provider decides whether the authority still describes the same account.
   */
  liveCredentialsFor?(account: TAccount): Promise<{ credentials: TCredentials; advanced: boolean } | null>
  /** Runs under the pool lock after a verified write; must not re-enter, and failures are swallowed. */
  credentialsCommitted?(account: TAccount): Promise<void>
  legacyAccount?(): Promise<TAccount | null>
  mirrorPrimary?(credentials: TCredentials | null): Promise<void>
  extendSummary?(account: TAccount, base: PoolAccountSummaryDto, now: number): TSummary
  emptyMessage?: string
  /** `waitMinutes` is null when nothing is cooling down, so the caller must not name a reset. */
  allUnavailableMessage?(count: number, waitMinutes: number | null): string
  /**
   * Separate from rate-limit wording because the actions are opposite: wait versus
   * sign in again. Calling a rejected pool rate-limited sends users to a cooldown
   * that never started.
   */
  allAuthFailedMessage?(count: number): string
  maxAccounts?: number
  /**
   * Pinned account wins while eligible; an ineligible pin falls back to rotation
   * rather than taking the line offline.
   */
  preferAccountId?(): string | null
  backend?: CredentialStore<PoolData<TAccount>>
  storage?: PoolStorageDto
  poolStorage?: PoolStorageMode
  platform?: NodeJS.Platform
  keyring?: ProbeableKeyringStore<PoolData<TAccount>>
}

export function normalizeRotationStrategy(value: unknown): AccountRotationStrategy {
  return value === 'round-robin' || value === 'sticky' ? value : 'sequential'
}

/** Selection bookkeeping can move without changing any credential or pool membership. */
function isBookkeepingOnlyChange<TAccount extends PoolAccountShape<unknown>>(
  before: PoolData<TAccount>, after: PoolData<TAccount>,
): boolean {
  const withoutSelection = (data: PoolData<TAccount>) => {
    const { activeAccountId: _activeAccountId, ...pool } = data
    return {
      ...pool,
      accounts: data.accounts.map((account) => {
        const { lastUsedAt: _lastUsedAt, ...rest } = account
        return rest
      }),
    }
  }
  return isDeepStrictEqual(withoutSelection(before), withoutSelection(after))
}

/**
 * Bare sha256 digest used by Secret Service, DPAPI suffix and Keychain. Not a
 * legal credential-record id; `poolRecordKey` adds the required prefix.
 */
export function poolCredentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

// Locks and refresh flights are shared per pool file; only storage transactions
// take the file lock, never network refreshes. This is process-local.
const poolOperations = new Map<string, Promise<void>>()
const poolIdentityRevisions = new Map<string, number>()
const poolRefreshes = new Map<string, { credentials: unknown; result: Promise<unknown> }>()

/**
 * A selected row was deleted or became unusable after selection. Model requests
 * route to another account; a caller that named this account gets the refusal.
 */
class PoolAccountUnavailableError extends LlmError {}

/** Unusable backends are re-probed after this delay: picks up an unlocked keyring without one spawn per request. */
export const UNUSABLE_BACKEND_RETRY_MS = 5_000

/** Shared pool: storage, eligibility, rotation, cooldowns and auth failures. */
export class AccountPoolCore<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TSummary extends PoolAccountSummaryDto,
> {
  protected readonly hooks: AccountPoolHooks<TCredentials, TAccount, TSummary>
  private readonly filePath: string
  private readonly backendRef: { current?: PoolStorageResolution<PoolData<TAccount>> } = {}
  private backendPromise?: Promise<PoolStorageResolution<PoolData<TAccount>>>
  private backendRevision = -1
  /** Unusable backends may be probed again at this time. */
  private backendRetryAt = Number.POSITIVE_INFINITY
  /** Pool-file identity: locks, revisions and flights key on it. */
  private readonly operationKey: string

  constructor(hooks: AccountPoolHooks<TCredentials, TAccount, TSummary>) {
    this.hooks = hooks
    this.filePath = hooks.poolFile
    const resolved = path.resolve(this.filePath)
    // Windows paths are case-insensitive: two spellings are one pool file.
    this.operationKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }

  /**
   * Bumped by every write that can change routing. Bumping in `write` covers
   * eligibility, cooldowns, primary and last-used state without enumerating mutators.
   */
  currentIdentityRevision(): number {
    return poolIdentityRevisions.get(this.operationKey) ?? 0
  }

  /** Derived from the resolved backend, not the platform, so a server names a store that exists. */
  path(): string {
    const selected = this.backendRef.current
    return selected === undefined
      ? defaultPoolStoragePath(process.platform, this.filePath, this.hooks.keychainService)
      : describePoolStoragePath(
        process.platform,
        this.filePath,
        selected.storage,
        this.hooks.keychainService,
        poolCredentialAccount(this.filePath),
      )
  }

  /** Resolves on first call because a card can open before any request. */
  async poolStorage(): Promise<PoolStorageDto | undefined> {
    return (await this.backendStore()).storage
  }

  /**
   * Usable stores are cached for the process (re-probing costs a `secret-tool` launch
   * and could split one turn across stores). Unusable ones are re-probed after the
   * retry delay so a late keyring does not hide accounts until settings change.
   */
  private backendStore(): Promise<PoolStorageResolution<PoolData<TAccount>>> {
    const revision = poolStorageRevision()
    if (
      this.backendPromise === undefined
      || this.backendRevision !== revision
      || Date.now() >= this.backendRetryAt
    ) {
      this.backendRevision = revision
      this.backendRetryAt = Number.POSITIVE_INFINITY
      const promise = this.resolveBackend()
      this.backendPromise = promise
      const retryLater = (): void => {
        if (this.backendPromise === promise) this.backendRetryAt = Date.now() + UNUSABLE_BACKEND_RETRY_MS
      }
      promise.then((resolution) => {
        if (resolution.storage.unavailable !== undefined) retryLater()
      }, retryLater)
    }
    return this.backendPromise
  }

  private async resolveBackend(): Promise<PoolStorageResolution<PoolData<TAccount>>> {
    if (this.hooks.backend !== undefined) {
      // A caller store is the choice the card is told. Otherwise derive from the
      // platform; a hardcoded `{keyring, encrypted:false}` names a store that never exists.
      const backend = poolStorageBackendForPlatform(this.hooks.platform ?? process.platform)
      const resolution: PoolStorageResolution<PoolData<TAccount>> = {
        store: this.hooks.backend,
        storage: this.hooks.storage ?? {
          mode: this.hooks.poolStorage ?? DEFAULT_POOL_STORAGE_MODE,
          backend,
          encrypted: poolStorageEncrypted(backend),
        },
      }
      this.backendRef.current = resolution
      return resolution
    }
    const resolution = await resolvePoolStorage<PoolData<TAccount>>({
      displayName: this.hooks.displayName,
      ...(this.hooks.poolStorage === undefined ? {} : { mode: this.hooks.poolStorage }),
      poolFile: this.filePath,
      keychainService: this.hooks.keychainService,
      account: poolCredentialAccount(this.filePath),
      parsePoolData: this.hooks.parsePoolData,
      ...(this.hooks.platform === undefined ? {} : { platform: this.hooks.platform }),
      ...(this.hooks.keyring === undefined ? {} : { keyring: this.hooks.keyring }),
    })
    this.backendRef.current = resolution
    return resolution
  }

  /** Not reentrant: transactions must use `loadPoolData`/`updatePool`, not public read/write. */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.operationKey
    const result = (poolOperations.get(key) || Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    poolOperations.set(key, settled)
    void settled.then(() => {
      if (poolOperations.get(key) === settled) poolOperations.delete(key)
    })
    return result
  }

  private async saveVerified(data: PoolData<TAccount>, previous?: PoolData<TAccount>): Promise<void> {
    const normalized = this.hooks.parsePoolData(data)
    const { store } = await this.backendStore()
    let cheap = false
    if (previous !== undefined && store.saveBookkeeping !== undefined && isBookkeepingOnlyChange(previous, normalized)) {
      cheap = await store.saveBookkeeping(normalized, previous)
    }
    if (!cheap) {
      // Read before write: a failed read must not be saved back, which would replace a
      // live pool with the failure. A corrupt document is the one writable case: that
      // write is the repair.
      await store.load().catch((error: unknown) => {
        if (!isCorruptStoredDocument(error)) throw error
      })
      await store.save(normalized)
    }
    const restored = await store.load()
    if (!isDeepStrictEqual(restored, normalized)) {
      throw new Error(`${this.hooks.displayName} pool storage verification failed`)
    }
  }

  /**
   * The pre-pool single credential is projected as primary without persisting:
   * every mutator writes immediately, so persisting here only added a round trip.
   */
  read(): Promise<PoolData<TAccount>> {
    return this.serialize(() => this.loadPoolData())
  }

  /** Providers override this to refresh indexes on every load, including inside `updatePool`. */
  protected async loadPoolData(): Promise<PoolData<TAccount>> {
    let current: PoolData<TAccount> | null = null
    let resolution: PoolStorageResolution<PoolData<TAccount>> | undefined
    try {
      resolution = await this.backendStore()
      current = await resolution.store.load()
    } catch (error) {
      if (isCorruptStoredDocument(error)) {
        // The document does not parse: recover below and let the next write repair it.
      } else if (resolution?.storage.unavailable === undefined) {
        // An unreadable store is NOT empty: `updatePool` writes back what it read, so
        // treating a transient failure as no accounts would persist an empty pool over a
        // live one. The reason reaches the caller as `store-unreadable`.
        throw error
      }
      // An unusable store still shows ambient/pre-pool credentials, which keeps a server
      // line usable. No write may be built from this read.
    }

    if (current !== null && Array.isArray(current.accounts) && current.accounts.length > 0) {
      return current
    }

    try {
      const legacy = await this.hooks.legacyAccount?.()
      if (legacy) {
        return {
          version: 1,
          activeAccountId: legacy.id,
          rotationStrategy: current?.rotationStrategy || 'sequential',
          accounts: [legacy],
        }
      }
    } catch {
    }

    // An explicitly empty pool stays authoritative: a failed legacy clear must not
    // resurrect a just-deleted account.
    return current || {
      version: 1,
      rotationStrategy: 'sequential',
      accounts: [],
    }
  }

  private async persistPoolData(data: PoolData<TAccount>, previous?: PoolData<TAccount>): Promise<void> {
    // Advance identity here, before the await, so a failed write still invalidates:
    // a spurious read is cheap, a stale account card is not.
    poolIdentityRevisions.set(this.operationKey, this.currentIdentityRevision() + 1)
    await this.saveVerified(data, previous)
  }

  /** Replace the whole document (init/import); mutations should use `updatePool`. */
  write(data: PoolData<TAccount>): Promise<void> {
    return this.serialize(() => this.persistPoolData(data))
  }

  /**
   * Read the latest document, mutate and persist under one lock, fixing the stale
   * read-modify-write race. The callback must not re-enter or do network I/O;
   * provider mirrors belong in `afterCommit` after a verified write.
   */
  protected updatePool<T>(
    mutate: (data: PoolData<TAccount>) => T | Promise<T>,
    afterCommit?: (data: PoolData<TAccount>, result: T) => Promise<void>,
  ): Promise<T> {
    return this.serialize(async () => {
      const data = await this.loadPoolData()
      const before = structuredClone(data)
      const result = await mutate(data)
      if (!isDeepStrictEqual(before, data)) {
        await this.persistPoolData(data, before)
        // Ordered and awaited after commit so a slow older mirror cannot overwrite a
        // newer one; mirror failures never undo an on-disk commit.
        await afterCommit?.(data, result).catch(() => undefined)
        for (const account of data.accounts) {
          const previous = before.accounts.find((entry) => entry.id === account.id)
          if (!isDeepStrictEqual(previous?.credentials, account.credentials)) {
            await this.hooks.credentialsCommitted?.(account).catch(() => undefined)
          }
        }
        const previousPrimary = before.accounts.find((account) => account.isPrimary)
        const primary = data.accounts.find((account) => account.isPrimary)
        if (previousPrimary?.id !== primary?.id
          || !isDeepStrictEqual(previousPrimary?.credentials, primary?.credentials)) {
          await this.hooks.mirrorPrimary?.(primary?.credentials ?? null).catch(() => undefined)
        }
      }
      return result
    })
  }

  /**
   * One read feeds both rows and the next account, avoiding two reads that could
   * straddle a write and name one account while listing another generation.
   */
  summariesOf(data: PoolData<TAccount>): TSummary[] {
    const now = Date.now()
    return data.accounts.map((account) => this.summarize(account, now))
  }

  async listAccounts(): Promise<TSummary[]> {
    return this.summariesOf(await this.read())
  }

  protected summarize(account: TAccount, now: number): TSummary {
    const expires = this.hooks.expiresAt?.(account.credentials)
    const cooling = account.cooldownUntil !== undefined && account.cooldownUntil > now
    const summary: PoolAccountSummaryDto = {
      id: account.id,
      alias: account.alias,
      isPrimary: account.isPrimary === true,
      ...(account.authStatus && account.authStatus !== 'ok' ? { authStatus: account.authStatus } : {}),
      ...(account.authFailedReason && account.authStatus && account.authStatus !== 'ok'
        ? { authFailedReason: account.authFailedReason }
        : {}),
      ...(account.lastUsedAt === undefined ? {} : { lastUsedAt: account.lastUsedAt }),
      ...(cooling
        ? { cooldownUntil: account.cooldownUntil, ...(account.cooldownReason === undefined ? {} : { cooldownReason: account.cooldownReason }) }
        : {}),
      ...(expires === undefined ? {} : { expiresAt: expires }),
    }
    return this.hooks.extendSummary ? this.hooks.extendSummary(account, summary, now) : (summary as TSummary)
  }

  addAccount(credentials: TCredentials, alias?: string): Promise<TAccount> {
    return this.updatePool((data) => this.addAccountToPool(data, credentials, alias))
  }

  /** Checks run against the live document so concurrent sign-ins cannot both pass. */
  protected addAccountToPool(data: PoolData<TAccount>, credentials: TCredentials, alias?: string): TAccount {
    const key = this.hooks.dedupeKey?.(credentials)
    const explicitId = this.hooks.accountId?.(credentials)
    let existingIndex = key === undefined
      ? -1
      : data.accounts.findIndex((account) => this.hooks.dedupeKey?.(account.credentials) === key)
    if (existingIndex < 0 && explicitId !== undefined) {
      existingIndex = data.accounts.findIndex((account) => account.id === explicitId)
    }
    const rawMax = this.hooks.maxAccounts
    const maxAccounts = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
      ? Math.floor(rawMax)
      : DEFAULT_MAX_POOL_ACCOUNTS
    if (existingIndex < 0 && data.accounts.length >= maxAccounts) {
      throw new AccountPoolCapacityError(t('pool.maxAccounts', { provider: this.hooks.displayName, max: maxAccounts }))
    }

    const existing = existingIndex >= 0 ? data.accounts[existingIndex] : undefined
    const id = existing === undefined
      ? (this.hooks.accountId?.(credentials) ?? `acc_${randomBytes(6).toString('hex')}`)
      : existing.id
    const isPrimary = data.accounts.length === 0 || existing?.isPrimary === true
    const created = this.hooks.createAccount({
      id,
      alias: alias?.trim() || this.hooks.defaultAlias(credentials, data.accounts.length + 1),
      credentials,
      addedAt: Date.now(),
      isPrimary,
      ...(existing === undefined ? {} : { existing }),
    })
    // Fresh sign-in clears the needs-refresh flag.
    const account: TAccount = existing === undefined
      ? created
      : { ...existing, ...created, id, authStatus: undefined, authFailedReason: undefined }

    if (existingIndex >= 0) data.accounts[existingIndex] = account
    else data.accounts.push(account)

    // Point rotation at this account only if the pool never had a choice: a sign-in
    // proves authentication, not which account the user wants serving.
    if (!data.activeAccountId) data.activeAccountId = account.id
    return account
  }

  setPrimary(accountId: string): Promise<void> {
    return this.updatePool((data) => {
      if (!data.accounts.some((account) => account.id === accountId)) return
      for (const account of data.accounts) {
        account.isPrimary = account.id === accountId
      }
      data.activeAccountId = accountId
    })
  }

  /**
   * Conditional write: if `expected` no longer matches, a re-login or rotation won;
   * return the latest row without overwriting. Deleted accounts stay deleted.
   */
  updateAccountCredentials(
    accountId: string, credentials: TCredentials, expected?: TCredentials,
  ): Promise<TAccount | undefined> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target && (expected === undefined || isDeepStrictEqual(target.credentials, expected))) {
        target.credentials = credentials
      }
      return target
    })
  }

  setAlias(accountId: string, alias: string): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target && alias.trim()) target.alias = alias.trim()
    })
  }

  deleteAccount(accountId: string): Promise<void> {
    return this.updatePool((data) => this.deleteAccountFromPool(data, accountId))
  }

  /** Provider refusal rules belong in an override so check and removal share the lock. */
  protected deleteAccountFromPool(data: PoolData<TAccount>, accountId: string): void {
    const wasPrimary = data.accounts.find((account) => account.id === accountId)?.isPrimary
    data.accounts = data.accounts.filter((account) => account.id !== accountId)
    if (wasPrimary && data.accounts.length > 0) data.accounts[0]!.isPrimary = true
    if (data.activeAccountId === accountId) {
      data.activeAccountId = data.accounts.find((account) => account.isPrimary)?.id ?? data.accounts[0]?.id
    }
  }

  setStrategy(strategy: AccountRotationStrategy): Promise<void> {
    return this.updatePool((data) => { data.rotationStrategy = strategy })
  }

  markCooldown(accountId: string, durationMs: number, reason: string): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target) {
        const clamped = Number.isNaN(durationMs)
          ? MIN_COOLDOWN_MS
          : Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, durationMs))
        target.cooldownUntil = Date.now() + clamped
        target.cooldownReason = reason
      }
    })
  }

  clearCooldown(accountId: string): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target) { target.cooldownUntil = undefined; target.cooldownReason = undefined }
    })
  }

  /** Keep the account: signing in restores it, and deletion would lose alias and order. */
  markAuthFailed(accountId: string, reason: string, status: AccountAuthStatus = 'expired'): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (!target) return
      if (status === 'ok') {
        target.authStatus = undefined
        target.authFailedReason = undefined
      } else {
        target.authStatus = status
        target.authFailedReason = reason
      }
    })
  }

  clearAuthFailed(accountId: string): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target) { target.authStatus = undefined; target.authFailedReason = undefined }
    })
  }

  protected isEligible(account: TAccount, now: number, triedAccountIds?: ReadonlySet<string>): boolean {
    if (triedAccountIds?.has(account.id)) return false
    if (account.authStatus !== undefined && account.authStatus !== 'ok') return false
    if (account.cooldownUntil !== undefined && account.cooldownUntil > now) return false
    if (this.hooks.authRejectedReason?.(account.credentials)) return false
    return true
  }

  /** Candidates for a metered request, never used for a tool or quota-card credential read. */
  protected modelCandidates(accounts: TAccount[], now: number, triedAccountIds?: ReadonlySet<string>): TAccount[] {
    return accounts.filter((account) => this.isEligible(account, now, triedAccountIds))
  }

  async hasAnotherAvailableAccount(triedAccountIds: ReadonlySet<string>): Promise<boolean> {
    const data = await this.read()
    return this.modelCandidates(data.accounts, Date.now(), triedAccountIds).length > 0
  }

  /**
   * Read a credential for non-metered work (search/fetch/image) without rotation
   * bookkeeping. A spent rate-limit window does not affect those endpoints; only a
   * credential known unusable is refused. Cooldowns describe routing, not validity.
   */
  async getCredentialAccount(
    fetchFn: typeof fetch = fetch, forceRefresh = false,
  ): Promise<{ account: TAccount; credentials: TCredentials }> {
    const data = await this.read()
    if (data.accounts.length === 0) {
      throw new Error(this.hooks.emptyMessage ?? t('pool.notSignedIn', { provider: this.hooks.displayName }))
    }

    const usable = data.accounts.filter((account) => this.isCredentialUsable(account))
    if (usable.length === 0) {
      throw new LlmError(
        t('pool.allNeedSignIn', { count: data.accounts.length, provider: this.hooks.displayName }),
        'AUTH',
        { status: 401 },
      )
    }

    const selected = this.selectAccount(usable, data)
    // Persist a refreshed rotating pair before use; freshAccount owns that commit.
    const account = await this.freshAccount(selected, fetchFn, forceRefresh)
    // No lastUsedAt/activeAccountId write: auxiliary reads must not move rotation.
    return { account, credentials: account.credentials }
  }

  /**
   * Refresh by account id for a settings card, without taking a rotation slot.
   * A 15-minute token would otherwise reach usage with an expired bearer and report
   * "sign in again"; cooldowns are ignored, but a rejected credential is refused.
   */
  async getFreshCredential(accountId?: string, fetchFn: typeof fetch = fetch): Promise<TCredentials> {
    return this.credentialFor(accountId, fetchFn, false)
  }

  /**
   * Renew unconditionally for a 401 the clock did not predict: the upstream can
   * revoke or another holder can rotate a token that still looks unexpired.
   */
  async renewCredential(
    accountId?: string, fetchFn: typeof fetch = fetch, expected?: TCredentials,
  ): Promise<TCredentials> {
    return this.credentialFor(accountId, fetchFn, true, expected)
  }

  /** Without an id, use the account that would serve the next request, so anonymous callers still present the live credential. */
  private async credentialFor(
    accountId: string | undefined,
    fetchFn: typeof fetch,
    force: boolean,
    expected?: TCredentials,
  ): Promise<TCredentials> {
    const data = await this.read()
    const target = accountId === undefined
      ? (data.accounts.find((account) => account.id === data.activeAccountId)
        ?? data.accounts.find((account) => account.isPrimary)
        ?? data.accounts[0])
      : data.accounts.find((account) => account.id === accountId)
    if (target === undefined) {
      throw new LlmError(this.hooks.emptyMessage ?? t('pool.notSignedIn', { provider: this.hooks.displayName }), 'AUTH')
    }
    if (!this.isCredentialUsable(target)) {
      throw new LlmError(
        t('pool.credentialRejected', { provider: this.hooks.displayName }),
        'AUTH',
        { status: 401 },
      )
    }
    // A caller renewing an older generation must not spend the replacement token.
    if (expected !== undefined && !isDeepStrictEqual(expected, target.credentials)) {
      return target.credentials
    }
    return (await this.freshAccount(target, fetchFn, force)).credentials
  }

  /**
   * Refresh at most once per generation across every instance of this pool file:
   * a rotating token can be spent once. Read and register the flight in one short
   * transaction, then fire the network call after releasing the lock.
   */
  private async freshAccount(
    target: TAccount,
    fetchFn: typeof fetch,
    force = false,
    options?: AccountPoolRefreshOptions,
  ): Promise<TAccount> {
    let launch: (() => void) | undefined
    const plan = await this.serialize(async () => {
      const data = await this.loadPoolData()
      const current = data.accounts.find((account) => account.id === target.id)
      if (current === undefined || !this.isCredentialUsable(current)) {
        throw new PoolAccountUnavailableError(
          this.hooks.emptyMessage ?? t('pool.notSignedIn', { provider: this.hooks.displayName }),
          'AUTH',
        )
      }
      if (!isDeepStrictEqual(current.credentials, target.credentials)) return { account: current }
      if (!this.hooks.refresh || (!force && !this.shouldRefreshCredential(current, Date.now()))) {
        return { account: current }
      }
      const key = JSON.stringify([this.operationKey, current.id])
      const pending = poolRefreshes.get(key)
      if (pending !== undefined && isDeepStrictEqual(pending.credentials, current.credentials)) {
        return { result: pending.result as Promise<TAccount> }
      }
      const result = new Promise<TAccount>((resolve, reject) => {
        launch = () => { void this.refreshAccount(current, fetchFn, options).then(resolve, reject) }
      })
      const flight = { credentials: structuredClone(current.credentials), result }
      poolRefreshes.set(key, flight)
      // Clear on settle, including failure, so a rejected refresh cannot wedge the account.
      const release = () => { if (poolRefreshes.get(key) === flight) poolRefreshes.delete(key) }
      void result.then(release, release)
      return { result }
    })
    launch?.()
    return plan.result ?? plan.account!
  }

  /** Conditional commit against the credential the refresh started from; late responses cannot restore a spent token or a deleted row. */
  private async refreshAccount(
    target: TAccount,
    fetchFn: typeof fetch,
    options?: AccountPoolRefreshOptions,
  ): Promise<TAccount> {
    const expected = structuredClone(target.credentials)
    // A spent token fails anyway and would look like a dead sign-in. If the provider
    // keeps an authoritative copy, a newer one means stale, not dead: adopt it.
    const live = await this.hooks.liveCredentialsFor?.(target).catch(() => null)
    if (live !== null && live !== undefined && live.advanced) {
      // The external store stays authoritative even if remembering it fails.
      const account = await this.updateAccountCredentials(target.id, live.credentials, expected)
        .catch(() => ({ ...target, credentials: live.credentials }))
      this.assertUsableAccount(account)
      return account
    }

    let refreshed: TCredentials
    try {
      refreshed = await this.hooks.refresh!(target.credentials, fetchFn, options)
    } catch (error) {
      // Final refresh failures mark the account only when the row still holds the
      // credential this refresh started from; an old token's failure says nothing about
      // a successful re-login.
      const status = this.hooks.refreshFailureStatus?.(error)
      let superseded: TAccount | undefined
      await this.updatePool((data) => {
        const current = data.accounts.find((account) => account.id === target.id)
        if (current === undefined) return
        if (!isDeepStrictEqual(current.credentials, expected)) {
          superseded = current
          return
        }
        if (status !== undefined) {
          current.authStatus = status
          current.authFailedReason = this.hooks.refreshFailureReason?.(error)
            ?? (error instanceof Error ? error.message : String(error))
        }
      }).catch(() => undefined)
      if (superseded !== undefined) {
        this.assertUsableAccount(superseded)
        return superseded
      }
      throw error
    }
    // Persist the rotated pair before use, or the upstream invalidates it under us.
    const account = await this.updateAccountCredentials(target.id, refreshed, expected)
    this.assertUsableAccount(account)
    return account
  }

  private assertUsableAccount(account: TAccount | undefined): asserts account is TAccount {
    if (account === undefined) {
      throw new PoolAccountUnavailableError(
        this.hooks.emptyMessage ?? t('pool.notSignedIn', { provider: this.hooks.displayName }),
        'AUTH',
      )
    }
    if (!this.isCredentialUsable(account)) {
      throw new PoolAccountUnavailableError(
        t('pool.credentialRejected', { provider: this.hooks.displayName }),
        'AUTH',
        { status: 401 },
      )
    }
  }

  private shouldRefreshCredential(account: TAccount, now: number): boolean {
    if (this.hooks.needsRefresh) return this.hooks.needsRefresh(account.credentials, now)
    const expires = this.hooks.expiresAt?.(account.credentials)
    return expires !== undefined && expires <= now + POOL_REFRESH_MARGIN_MS
  }

  /** Cooldowns and tried sets describe routing, not credential validity. */
  protected isCredentialUsable(account: TAccount): boolean {
    if (account.authStatus !== undefined && account.authStatus !== 'ok') return false
    if (this.hooks.authRejectedReason?.(account.credentials)) return false
    return true
  }

  private selectAccount(
    eligible: TAccount[],
    data: PoolData<TAccount>,
    hint?: AccountSelectionHint,
  ): TAccount {
    // A pinned account wins while eligible; an ineligible pin falls back to rotation
    // rather than failing the turn.
    const pinned = this.hooks.preferAccountId?.() ?? null
    const pinnedAccount = pinned === null ? undefined : eligible.find((account) => account.id === pinned)
    if (pinnedAccount !== undefined) return pinnedAccount
    // A request preference outranks the strategy but never a pin: it says which warm
    // account answers THIS request, not permission to spend another. Missing ids fall
    // through to the strategy.
    const preferred = hint?.preferAccountIds
    if (preferred !== undefined && preferred.length > 0) {
      const eligibleById = new Map(eligible.map((account) => [account.id, account]))
      for (const id of preferred) {
        const account = eligibleById.get(id)
        if (account !== undefined) return account
      }
    }
    if (data.rotationStrategy === 'round-robin') {
      // Least recently used first in a single O(M) pass without sorting copies.
      let best = eligible[0]!
      let bestUsed = best.lastUsedAt || 0
      for (let i = 1; i < eligible.length; i++) {
        const cand = eligible[i]!
        const used = cand.lastUsedAt || 0
        if (used < bestUsed) { best = cand; bestUsed = used }
      }
      return best
    }
    if (data.rotationStrategy === 'sticky') {
      // Keep the previous account while eligible, protecting its upstream prefix cache.
      return eligible.find((account) => account.id === data.activeAccountId)
        || eligible.find((account) => account.isPrimary)
        || eligible[0]!
    }
    // Sequential: primary first, then the first eligible account.
    return eligible.find((account) => account.isPrimary) || eligible[0]!
  }

  /**
   * Every-account-unavailable error. All rejected with nothing cooling down is a
   * sign-in problem (AUTH, sign-in remedy), never a fabricated 15-minute wait.
   * Any cooldown is an honest 429 with the measured instant; mixed reports 429.
   */
  private allUnavailableError(data: PoolData<TAccount>, now: number): LlmError {
    let shortest = Infinity
    let credentialUsable = false
    for (const account of data.accounts) {
      if (!this.isCredentialUsable(account)) continue
      credentialUsable = true
      if (account.cooldownUntil !== undefined && account.cooldownUntil > now) {
        shortest = Math.min(shortest, account.cooldownUntil - now)
      }
    }
    if (!credentialUsable) {
      return new LlmError(
        this.hooks.allAuthFailedMessage?.(data.accounts.length)
          ?? t('pool.allNeedSignIn', { count: data.accounts.length, provider: this.hooks.displayName }),
        'AUTH',
        { status: 401 },
      )
    }

    // Null, never a fabricated number: `shortest` is Infinity when nothing is cooling
    // down. The provider hook gets the truth and words the sentence.
    const waitMinutes = Number.isFinite(shortest) ? Math.ceil(shortest / 60_000) : null
    return new LlmError(
      this.hooks.allUnavailableMessage?.(data.accounts.length, waitMinutes)
        ?? (waitMinutes === null
          ? t('pool.allUnavailable', { count: data.accounts.length, provider: this.hooks.displayName })
          : t('pool.allCoolingDown', { count: data.accounts.length, provider: this.hooks.displayName, minutes: waitMinutes })),
      'RATE_LIMIT',
      { status: 429 },
    )
  }

  /**
   * Pick and refresh the next account. `excludeIds` makes a retry land elsewhere;
   * `selection` supplies this request's warm-cache preference; absent options keep
   * the provider's default refresh budget.
   */
  async getEffectiveAccount(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    forceRefresh = false,
    options?: AccountPoolRefreshOptions,
    selection?: AccountSelectionHint,
    /** A caller that just read the pool may pass it in to avoid a second store round-trip. */
    preloaded?: PoolData<TAccount>,
  ): Promise<{ account: TAccount; credentials: TCredentials }> {
    const data = preloaded ?? await this.read()
    if (data.accounts.length === 0) {
      throw new Error(this.hooks.emptyMessage ?? t('pool.notSignedIn', { provider: this.hooks.displayName }))
    }

    const now = Date.now()
    const eligible = this.modelCandidates(data.accounts, now, excludeIds)
    if (eligible.length === 0) throw this.allUnavailableError(data, now)

    const selected = this.selectAccount(eligible, data, selection)

    const failoverOrThrow = async (error: unknown): Promise<{ account: TAccount; credentials: TCredentials }> => {
      if (this.hooks.refreshFailureStatus?.(error) === undefined
        && !(error instanceof PoolAccountUnavailableError)) {
        throw error
      }
      const nextExclude = new Set(excludeIds ?? [])
      nextExclude.add(selected.id)
      // A final refresh failure or a row deleted/invalidated mid-request still lets another account serve.
      if (await this.hasAnotherAvailableAccount(nextExclude)) {
        return this.getEffectiveAccount(nextExclude, fetchFn, forceRefresh, options, selection)
      }
      throw error
    }

    let refreshed: TAccount
    try {
      refreshed = await this.freshAccount(selected, fetchFn, forceRefresh, options)
    } catch (error) {
      return failoverOrThrow(error)
    }

    // Bookkeeping only, on the LATEST document, and best-effort: writing the earlier
    // snapshot erased concurrent re-login, deletion or settings changes. User-intent
    // writes stay strict.
    const account = await this.updatePool((current) => {
      const latest = current.accounts.find((entry) => entry.id === refreshed.id)
      if (latest === undefined || !isDeepStrictEqual(latest.credentials, refreshed.credentials)) return latest
      // Round-robin reads lastUsedAt for the next pick, so it stays exact; everything
      // else only needs the informational timestamp refreshed at the bounded interval.
      const usageDrivesRotation = current.rotationStrategy === 'round-robin' && current.accounts.length > 1
      const usageDue = lastUsedPersistDue(latest.lastUsedAt, now)
      const activeChanges = current.activeAccountId === data.activeAccountId
        && current.activeAccountId !== latest.id
      if (!usageDrivesRotation && !usageDue && !activeChanges) return latest
      if (usageDrivesRotation || usageDue) latest.lastUsedAt = now
      // Do not undo a deliberate setPrimary while this request was refreshing.
      if (activeChanges) current.activeAccountId = latest.id
      return latest
    }).catch(() => refreshed)
    try {
      this.assertUsableAccount(account)
    } catch (error) {
      return failoverOrThrow(error)
    }
    return { account, credentials: account.credentials }
  }
}

/** Pre-resolution diagnostic path only; `path` switches after the backend resolves. */
function defaultPoolStoragePath(platform: NodeJS.Platform, filePath: string, keychainService: string): string {
  if (platform === 'win32') return `${filePath}.dpapi`
  if (platform === 'darwin') return `Keychain: ${keychainService}/${poolCredentialAccount(filePath)}`
  return `Secret Service: ${keychainService}/${poolCredentialAccount(filePath)}`
}
