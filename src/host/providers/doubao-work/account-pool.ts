/**
 * Doubao Work account pool. Cookie credentials remain in the encrypted
 * DoubaoWorkCredentialStore; this pool mirrors that store by immutable account
 * id and adds shared routing, cooldowns, auth disablement and request leases.
 */
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type {
  AccountAuthStatus,
  AccountRotationStrategy,
} from '../../../shared/account-pool-contracts.ts'
import type { DoubaoWorkAccountSummaryDto, DoubaoWorkQuotaDto } from '../../../shared/doubao-work-contracts.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DOUBAO_WORK_MAX_ACCOUNTS,
  DoubaoWorkCredentialStore,
  normalizeDoubaoWorkCookie,
  type DoubaoWorkCredentials,
} from './token-store.ts'
import { clearDoubaoWorkQuotaCache, getCachedDoubaoWorkQuota } from './quota.ts'
import { doubaoWorkText } from './messages.ts'

export const DOUBAO_WORK_POOL_KEYCHAIN_SERVICE = 'dsh-doubao-work-pool'

export interface DoubaoWorkPoolAccount extends PoolAccountShape<DoubaoWorkCredentials> {
  createdAt: number
  updatedAt: number
  uid?: string
  nickname?: string
}

export function doubaoWorkPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'doubao-work-pool.json')
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(doubaoWorkText('pool.fieldInvalid'))
  return value.slice(0, max)
}

function parsePoolCredentials(value: unknown): DoubaoWorkCredentials {
  if (!isRecord(value)) throw new Error(doubaoWorkText('pool.credentialsInvalid'))
  if (typeof value.id !== 'string' || value.id.trim() === '') throw new Error(doubaoWorkText('pool.idInvalid'))
  const cookie = normalizeDoubaoWorkCookie(value.cookie as string)
  const deviceId = typeof value.deviceId === 'string' && value.deviceId !== '' ? value.deviceId : undefined
  const webId = typeof value.webId === 'string' && value.webId !== '' ? value.webId : deviceId
  if (deviceId === undefined || webId === undefined) throw new Error(doubaoWorkText('pool.deviceInvalid'))
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : Date.now()
  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : createdAt
  return {
    id: value.id,
    alias: typeof value.alias === 'string' && value.alias.trim() !== '' ? value.alias : doubaoWorkText('pool.defaultAlias'),
    cookie,
    deviceId,
    webId,
    uid: typeof value.uid === 'string' ? value.uid : null,
    nickname: typeof value.nickname === 'string' ? value.nickname : null,
    createdAt,
    updatedAt,
  }
}

export function parseDoubaoWorkPoolData(value: unknown): PoolData<DoubaoWorkPoolAccount> {
  if (!isRecord(value)) throw new Error(doubaoWorkText('pool.payloadInvalid'))
  const accounts: DoubaoWorkPoolAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const credentials = parsePoolCredentials(item.credentials)
    const account: DoubaoWorkPoolAccount = {
      id: item.id,
      alias: typeof item.alias === 'string' && item.alias.trim() !== '' ? item.alias.trim() : credentials.alias,
      credentials,
      addedAt: typeof item.addedAt === 'number' ? item.addedAt : credentials.createdAt,
      isPrimary: item.isPrimary === true,
      createdAt: credentials.createdAt,
      updatedAt: credentials.updatedAt,
    }
    const uid = optionalText(item.uid, 128)
    if (uid !== undefined) account.uid = uid
    const nickname = optionalText(item.nickname, 128)
    if (nickname !== undefined) account.nickname = nickname
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') account.authStatus = item.authStatus
    if (typeof item.authFailedReason === 'string') account.authFailedReason = item.authFailedReason
    accounts.push(account)
  }
  return {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
    ...(typeof value.activeAccountId === 'string' ? { activeAccountId: value.activeAccountId } : {}),
  }
}

function projectAccount(input: {
  id: string
  alias: string
  credentials: DoubaoWorkCredentials
  addedAt: number
  isPrimary: boolean
}): DoubaoWorkPoolAccount {
  return {
    id: input.id,
    alias: input.alias,
    credentials: input.credentials,
    addedAt: input.addedAt,
    isPrimary: input.isPrimary,
    createdAt: input.credentials.createdAt,
    updatedAt: input.credentials.updatedAt,
    ...(input.credentials.uid === null ? {} : { uid: input.credentials.uid }),
    ...(input.credentials.nickname === null ? {} : { nickname: input.credentials.nickname }),
  }
}

function abortError(): LlmError {
  return new LlmError(doubaoWorkText('pool.acquireAborted'), 'ABORTED')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError()
}

export interface DoubaoWorkAccountLease {
  readonly accountId: string
  readonly alias: string
  readonly credentials: DoubaoWorkCredentials
  readonly active: boolean
  release(): void
  markCooldown(durationMs: number, reason?: string): Promise<void>
  markAuthFailed(reason?: string, status?: AccountAuthStatus): Promise<void>
}

export interface DoubaoWorkAcquireLeaseOptions {
  readonly excludeIds?: ReadonlySet<string>
  readonly signal?: AbortSignal
  readonly selection?: { readonly preferAccountIds?: readonly string[] }
}

export interface DoubaoWorkAccountPoolOptions {
  readonly store?: DoubaoWorkCredentialStore
  readonly filePath?: string
  readonly backend?: CredentialStore<PoolData<DoubaoWorkPoolAccount>>
  readonly maxAccounts?: number
  readonly fetchFn?: typeof fetch
  readonly now?: () => number
}

export class DoubaoWorkAccountPool extends AccountPoolCore<
  DoubaoWorkCredentials, DoubaoWorkPoolAccount, DoubaoWorkAccountSummaryDto
> {
  private readonly credentialStore: DoubaoWorkCredentialStore
  private readonly activeLeases = new Map<string, symbol>()
  private readonly leaseWaiters = new Set<() => void>()
  private readonly credentialRevisions = new Map<string, number>()
  private acquireTail: Promise<void> = Promise.resolve()
  private mutationTail: Promise<void> = Promise.resolve()
  private syncFlight: Promise<void> | undefined
  private readonly fetchFn: typeof fetch

  constructor(options: DoubaoWorkAccountPoolOptions = {}) {
    const store = options.store ?? new DoubaoWorkCredentialStore()
    const hooks: AccountPoolHooks<DoubaoWorkCredentials, DoubaoWorkPoolAccount, DoubaoWorkAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: options.filePath ?? doubaoWorkPoolPath(),
      keychainService: DOUBAO_WORK_POOL_KEYCHAIN_SERVICE,
      parsePoolData: parseDoubaoWorkPoolData,
      createAccount: input => projectAccount(input),
      accountId: credentials => credentials.id,
      dedupeKey: credentials => credentials.id,
      defaultAlias: (credentials, position) => credentials.alias.trim()
        || doubaoWorkText('pool.positionedAlias', { position }),
      maxAccounts: options.maxAccounts ?? DOUBAO_WORK_MAX_ACCOUNTS,
      extendSummary: (account, base) => {
        const quota: DoubaoWorkQuotaDto | undefined = getCachedDoubaoWorkQuota(account.id)
        return {
          ...base,
          source: 'cookie',
          createdAt: account.credentials.createdAt,
          updatedAt: account.credentials.updatedAt,
          ...(account.credentials.uid === null ? {} : { uid: account.credentials.uid }),
          ...(account.credentials.nickname === null ? {} : { nickname: account.credentials.nickname }),
          ...(quota === undefined ? {} : { quota }),
        }
      },
      get emptyMessage() { return doubaoWorkText('pool.empty') },
      allUnavailableMessage: (count, waitMinutes) => waitMinutes === null
        ? doubaoWorkText('pool.allUnavailableNoEta', { count })
        : doubaoWorkText('pool.allUnavailableEta', { count, minutes: waitMinutes }),
      allAuthFailedMessage: count => doubaoWorkText('pool.allAuthFailed', { count }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
    }
    super(hooks)
    this.credentialStore = store
    this.fetchFn = options.fetchFn ?? fetch
  }

  /** The encrypted Cookie store that owns account membership and credential material. */
  credentialSource(): DoubaoWorkCredentialStore { return this.credentialStore }

  private withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail
    let release!: () => void
    this.mutationTail = new Promise<void>(resolve => { release = resolve })
    return previous.then(async () => {
      try { return await operation() } finally { release() }
    })
  }

  private async performSync(): Promise<void> {
    const stored = await this.credentialStore.list()
    const current = await super.read()
    const byId = new Map(current.accounts.map(account => [account.id, account]))
    const storedIds = new Set(stored.map(account => account.id))
    for (const credentials of stored) {
      const existing = byId.get(credentials.id)
      if (existing === undefined) {
        this.credentialRevisions.set(credentials.id, 0)
        await super.addAccount(credentials, credentials.alias)
        continue
      }
      if (!this.credentialRevisions.has(credentials.id)) this.credentialRevisions.set(credentials.id, 0)
      if (!isDeepStrictEqual(existing.credentials, credentials)) {
        // Metadata and alias edits preserve routing health. Only an explicit Cookie
        // replacement (a changed cookie value) starts a fresh account session.
        const cookieChanged = existing.credentials.cookie !== credentials.cookie
        await super.updateAccountCredentials(credentials.id, credentials)
        if (cookieChanged) {
          this.credentialRevisions.set(credentials.id, (this.credentialRevisions.get(credentials.id) ?? 0) + 1)
          clearDoubaoWorkQuotaCache(credentials.id)
          if (existing.authStatus !== undefined) await super.clearAuthFailed(credentials.id)
          if (existing.cooldownUntil !== undefined) await super.clearCooldown(credentials.id)
        }
      }
      if (existing.alias !== credentials.alias) await super.setAlias(credentials.id, credentials.alias)
    }
    for (const account of current.accounts) {
      if (!storedIds.has(account.id)) {
        this.credentialRevisions.delete(account.id)
        await super.deleteAccount(account.id)
        clearDoubaoWorkQuotaCache(account.id)
      }
    }
  }

  /** Mirrors membership and Cookie rotations from the encrypted account store. */
  async ensureSynced(): Promise<void> {
    if (this.syncFlight === undefined) {
      const flight = this.withMutationLock(() => this.performSync())
      this.syncFlight = flight
      try { await flight } finally { if (this.syncFlight === flight) this.syncFlight = undefined }
      return
    }
    await this.syncFlight
  }

  /**
   * Apply lease health only while the Cookie used by that lease is still current.
   * A request that was already in flight when the user replaced the Cookie must not
   * poison the replacement account with the old credential's 401/429 result.
   */
  private async applyLeaseState(
    accountId: string,
    revision: number,
    cookie: string,
    apply: () => Promise<void>,
  ): Promise<void> {
    await this.withMutationLock(async () => {
      await this.performSync()
      const current = (await super.read()).accounts.find(account => account.id === accountId)
      if (current === undefined || current.credentials.cookie !== cookie) return
      if (!this.credentialRevisions.has(accountId) || this.credentialRevisions.get(accountId) !== revision) return
      await apply()
    })
  }

  override async read(): Promise<PoolData<DoubaoWorkPoolAccount>> {
    await this.ensureSynced()
    return super.read()
  }

  /** Remove an account through both the owning store and the routing mirror. */
  async removeAccount(accountId: string): Promise<boolean> {
    const removed = await this.credentialStore.remove(accountId)
    if (removed) {
      clearDoubaoWorkQuotaCache(accountId)
      await this.ensureSynced()
    }
    return removed
  }

  private waitForLeaseRelease(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError())
    return new Promise((resolve, reject) => {
      const wake = (): void => { cleanup(); resolve() }
      const onAbort = (): void => { cleanup(); reject(abortError()) }
      const cleanup = (): void => {
        this.leaseWaiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
      }
      this.leaseWaiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private notifyLeaseReleased(): void {
    const waiters = [...this.leaseWaiters]
    for (const wake of waiters) wake()
  }

  private withAcquireLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.acquireTail
    let release!: () => void
    this.acquireTail = new Promise<void>(resolve => { release = resolve })
    return previous.then(async () => {
      try { return await operation() } finally { release() }
    })
  }

  /**
   * Acquire an account and hold it until release. An eligible account already
   * leased by another request is skipped; if every alternative is leased, wait
   * for a release or caller cancellation instead of reporting a false cooldown.
   */
  async acquireLease(options: DoubaoWorkAcquireLeaseOptions = {}): Promise<DoubaoWorkAccountLease> {
    const exclude = new Set(options.excludeIds ?? [])
    for (;;) {
      throwIfAborted(options.signal)
      const attempt = await this.withAcquireLock(async (): Promise<
        | { picked: { account: DoubaoWorkPoolAccount; credentials: DoubaoWorkCredentials; token: symbol } }
        | { failure: unknown }
      > => {
        const blocked = new Set([...exclude, ...this.activeLeases.keys()])
        try {
          const picked = await super.getEffectiveAccount(
            blocked, this.fetchFn, false, undefined,
            options.selection === undefined ? undefined : options.selection,
          )
          const token = Symbol(picked.account.id)
          this.activeLeases.set(picked.account.id, token)
          return { picked: { account: picked.account, credentials: picked.credentials, token } }
        } catch (failure) {
          return { failure }
        }
      })
      if ('picked' in attempt) {
        const picked = attempt.picked
        const pool = this
        const revision = this.credentialRevisions.get(picked.account.id) ?? 0
        this.credentialRevisions.set(picked.account.id, revision)
        let active = true
        const release = (): void => {
          if (!active) return
          active = false
          options.signal?.removeEventListener('abort', onAbort)
          if (pool.activeLeases.get(picked.account.id) === picked.token) {
            pool.activeLeases.delete(picked.account.id)
            pool.notifyLeaseReleased()
          }
        }
        const onAbort = (): void => { release() }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (options.signal?.aborted) {
          release()
          throw abortError()
        }
        return {
          accountId: picked.account.id,
          alias: picked.account.alias,
          credentials: picked.credentials,
          get active() { return active },
          release,
          markCooldown: async (durationMs, reason = doubaoWorkText('adapter.rateLimitReason')) => {
            await this.applyLeaseState(picked.account.id, revision, picked.credentials.cookie, () =>
              this.markCooldown(picked.account.id, durationMs, reason))
          },
          markAuthFailed: async (reason = doubaoWorkText('adapter.authFailedReason'), status: AccountAuthStatus = 'expired') => {
            await this.applyLeaseState(picked.account.id, revision, picked.credentials.cookie, () =>
              this.markAuthFailed(picked.account.id, reason, status))
          },
        }
      }
      const failure = attempt.failure
      const alternativeMayBeLeased = this.activeLeases.size > 0
        && await super.hasAnotherAvailableAccount(exclude).catch(() => false)
      if (!alternativeMayBeLeased) throw failure
      await this.waitForLeaseRelease(options.signal)
    }
  }

  /** Snapshot used by status routes; never returns Cookie material. */
  async poolStatus(): Promise<{
    accounts: DoubaoWorkAccountSummaryDto[]
    activeAccountId?: string
    rotationStrategy: AccountRotationStrategy
    poolInstalled: true
  }> {
    const data = await this.read()
    return {
      accounts: this.summariesOf(data),
      ...(data.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
      rotationStrategy: data.rotationStrategy,
      poolInstalled: true,
    }
  }
}
