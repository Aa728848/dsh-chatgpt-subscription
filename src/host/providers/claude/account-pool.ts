
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountAuthStatus, PoolAccountQuotaDto, PoolAccountSummaryDto } from '../../../shared/account-pool-contracts.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import {
  FileCredentialStore,
  SUBSCRIPTION_INFERENCE_SCOPE,
  createInternalId,
  parseClaudeCredentials,
  identityKeysFor,
  isSubscriptionCredential,
  mergeIdentityKeys,
  type ClaudeAccountRecord,
  type ClaudeCredentialDocument,
  type ClaudeCredentials,
} from './token-store.ts'
import {
  ClaudeUnauthorizedError,
  refreshAccessToken,
  type ClaudeTokenStore,
} from './oauth.ts'
import {
  ADOPTED_CREDENTIAL_EXPIRED_HINT,
  CLAUDE_CODE_CREDENTIAL_SOURCE,
  isAdoptedCredentialExpired,
} from './adopt.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import { cachedQuotaForPool, type ClaudeAccountQuota, type ClaudeFailure } from './client.ts'

/** Keychain / Secret Service service name of this line's pool. */
const KEYCHAIN_SERVICE = 'dsh-claude-pool'

/** Prefix of every alias 'token-store.ts' derives from a credential. */
const SEED_ALIAS_PREFIX = 'seed:'

/**
 * Refresh five minutes early, mirroring oauth.ts's private margin. oauth.ts already
 * subtracts it from expiresAt, so this refreshes ~10 minutes early; an early rotation
 * is cheaper than a 401 mid-turn.
 */
export const CLAUDE_REFRESH_MARGIN_MS = 300_000

/** Same wording as oauth.ts so an empty pool and an empty store point to one remedy. */
export const CLAUDE_EMPTY_POOL_MESSAGE = 'Not signed in to Claude. Sign in from Settings > Claude.'

/**
 * `user:inference` is what makes a token a subscription credential. Without it
 * the account still authenticates, but cannot serve this provider's routes.
 */
export function claudeNonSubscriptionReason(): string {
  return 'This Claude credential is not a subscription credential: it does not carry the '
    + SUBSCRIPTION_INFERENCE_SCOPE + ' scope. Sign in again from Settings > Claude.'
}

/**
 * Guard for a refresh of an adopted snapshot. The pool paths cannot reach it;
 * it exists so the guard's "unreachable" claim can be enforced.
 */
export const ADOPTED_NEVER_REFRESHED_MESSAGE =
  'The sign-in imported from Claude Code is never refreshed by this plugin: Claude '
  + 'Code refreshes the same rotating token, and two refreshers would invalidate each '
  + 'other. Sign in again in Claude Code, then import the new sign-in from this settings card.'

/**
 * Adoption markers flattened because hooks receive the credential. adopt.ts's
 * predicate expects a nested credential record and does not match this shape.
 */
export interface ClaudeAdoptedCredentialMarkers {
  adopted?: true
  source?: string
  sourcePath?: string
}

export type ClaudePoolCredentials = ClaudeCredentials & ClaudeAdoptedCredentialMarkers

export type ClaudePoolAccountSource = 'managed' | typeof CLAUDE_CODE_CREDENTIAL_SOURCE

export interface ClaudePoolAccount extends PoolAccountShape<ClaudeCredentials> {
  /**
   * Append-only aliases kept on the row so a merge can carry a seed-only
   * snapshot's only handle across instead of losing it.
   */
  identityKeys: string[]
  /** Which store owns the credential. Only managed rows may be refreshed. */
  source: ClaudePoolAccountSource
  /** Required so every construction site states it and a stale true cannot survive re-authorization. */
  adopted: boolean
  sourcePath?: string
  email?: string
  subscriptionType?: string
  planLabel?: string
}

/** Account row rendered by the settings card. */
export interface ClaudeAccountSummaryDto extends PoolAccountSummaryDto {
  source?: ClaudePoolAccountSource
  adopted?: boolean
  sourcePath?: string
  subscriptionType?: string
}

/** Encrypted pool file this line owns; the credential document stays the mirror. */
export function claudePoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'claude-pool.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** The address a credential states, in either spelling the wire uses. */
function claudeEmailFor(credentials: Pick<ClaudeCredentials, 'account'>): string | undefined {
  const account = credentials.account
  // '??' alone would swallow an empty email_address instead of falling through,
  // which is the same trap 'token-store.ts' documents for its own derivation.
  return nonEmptyString(account?.email_address) ?? nonEmptyString(account?.emailAddress)
}

function claudeAliasFor(credentials: ClaudeCredentials, position: number): string {
  return claudeEmailFor(credentials) ?? '账号 ' + position
}

/**
 * Parse a stored credential tolerantly; null when it cannot serve. Unlike the
 * strict document parser, an unentitled credential is LISTED so the card can
 * report why. Adopted snapshots may carry no scopes at all.
 */
export function parseClaudePoolCredentials(value: unknown): ClaudePoolCredentials | null {
  if (!isRecord(value)) return null
  const accessToken = nonEmptyString(value.accessToken)
  const refreshToken = nonEmptyString(value.refreshToken)
  if (accessToken === undefined || refreshToken === undefined) return null
  const expiresAt = value.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null

  const credentials: ClaudePoolCredentials = { accessToken, refreshToken, expiresAt }

  if (value.scopes !== undefined && value.scopes !== null) {
    // A scope set is a space-delimited list (RFC 6749) or an array; both are
    // accepted so the subscription test below cannot be defeated by encoding.
    const entries = typeof value.scopes === 'string' ? value.scopes.split(' ') : value.scopes
    if (Array.isArray(entries)) {
      const scopes: string[] = []
      for (const entry of entries) {
        const scope = nonEmptyString(entry)
        if (scope !== undefined) scopes.push(scope)
      }
      credentials.scopes = scopes
    }
  }

  const subscriptionType = nonEmptyString(value.subscriptionType)
  if (subscriptionType !== undefined) credentials.subscriptionType = subscriptionType

  if (isRecord(value.account)) {
    const uuid = nonEmptyString(value.account.uuid)
    const emailAddress = nonEmptyString(value.account.email_address)
    const emailCamel = nonEmptyString(value.account.emailAddress)
    if (uuid !== undefined || emailAddress !== undefined || emailCamel !== undefined) {
      credentials.account = {
        ...(uuid === undefined ? {} : { uuid }),
        ...(emailAddress === undefined ? {} : { email_address: emailAddress }),
        ...(emailCamel === undefined ? {} : { emailAddress: emailCamel }),
      }
    }
  }

  if (value.adopted === true && value.source === CLAUDE_CODE_CREDENTIAL_SOURCE) {
    credentials.adopted = true
    credentials.source = CLAUDE_CODE_CREDENTIAL_SOURCE
    const sourcePath = nonEmptyString(value.sourcePath)
    if (sourcePath !== undefined) credentials.sourcePath = sourcePath
  }

  return credentials
}

/** Prefix for a borrowed snapshot, which has no credential-document record to name it. */
export const ADOPTED_ACCOUNT_KEY_PREFIX = 'adopted:'

/** The pool's own name for a borrowed snapshot. Never a token digest. */
export function adoptedPoolAccountKey(credentials: ClaudeCredentials): string {
  const marker = credentials as ClaudePoolCredentials
  return ADOPTED_ACCOUNT_KEY_PREFIX + (nonEmptyString(marker.sourcePath) ?? 'unstated')
}

/** Adopted only when both fields say so; a plain credential must never be mistaken for one. */
export function isAdoptedPoolCredential(credentials: ClaudeCredentials): boolean {
  const marker = credentials as ClaudePoolCredentials
  return marker.adopted === true && marker.source === CLAUDE_CODE_CREDENTIAL_SOURCE
}

/** Adopted snapshot expiry test, handed adopt.ts's nested credential shape. */
function adoptedCredentialExpired(credentials: ClaudeCredentials): boolean {
  return isAdoptedCredentialExpired({ credentials })
}

/**
 * False for every adopted snapshot, valid or expired: this plugin must never
 * rotate a token Claude Code also refreshes.
 */
export function claudeNeedsRefresh(credentials: ClaudeCredentials, now: number): boolean {
  if (isAdoptedPoolCredential(credentials)) return false
  return credentials.expiresAt - now <= CLAUDE_REFRESH_MARGIN_MS
}

/** Why a stored credential cannot serve, or nothing. Read-only. */
export function claudeAuthRejectedReason(credentials: ClaudeCredentials): string | undefined {
  if (isAdoptedPoolCredential(credentials)) {
    // Do not apply the scope gate to adopted snapshots: adoption cannot know whether
    // scopes were absent or unentitled. An unentitled token gets a 403 and follows the
    // ordinary credential-failure path.
    return adoptedCredentialExpired(credentials) ? ADOPTED_CREDENTIAL_EXPIRED_HINT : undefined
  }
  if (!isSubscriptionCredential(credentials)) return claudeNonSubscriptionReason()
  return undefined
}

export function parseClaudePoolData(value: unknown): PoolData<ClaudePoolAccount> {
  if (!isRecord(value)) throw new Error('Claude pool payload is invalid')
  const accounts: ClaudePoolAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'string') continue
    // One unreadable row is dropped rather than failing the whole document: a
    // pool whose parse throws reports 'not signed in' for every account in it,
    // so a single damaged row would take the entire line offline.
    const credentials = parseClaudePoolCredentials(item.credentials)
    if (credentials === null) continue
    const adopted = isAdoptedPoolCredential(credentials)
    const account: ClaudePoolAccount = {
      id: item.id,
      alias: nonEmptyString(item.alias) ?? claudeAliasFor(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
      isPrimary: item.isPrimary === true,
      // Derived from the credential, never from the row: the credential is what
      // every refresh-related hook reads, so the two spellings of the marker
      // cannot disagree about one row.
      adopted,
      source: adopted ? CLAUDE_CODE_CREDENTIAL_SOURCE : 'managed',
      identityKeys: [],
    }
    const storedKeys = Array.isArray(item.identityKeys)
      ? item.identityKeys.filter((key): key is string => typeof key === 'string' && key !== '')
      : []
    account.identityKeys = mergeIdentityKeys(storedKeys, identityKeysFor(credentials))
    const email = nonEmptyString(item.email) ?? claudeEmailFor(credentials)
    if (email !== undefined) account.email = email
    const subscriptionType = nonEmptyString(item.subscriptionType) ?? credentials.subscriptionType
    if (subscriptionType !== undefined) {
      account.subscriptionType = subscriptionType
      account.planLabel = nonEmptyString(item.planLabel) ?? subscriptionType
    }
    const sourcePath = nonEmptyString(item.sourcePath)
    if (adopted && sourcePath !== undefined) account.sourcePath = sourcePath
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') account.authStatus = item.authStatus
    if (typeof item.authFailedReason === 'string') account.authFailedReason = item.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<ClaudePoolAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

function poolAccountForRecord(record: ClaudeAccountRecord, isPrimary: boolean): ClaudePoolAccount {
  const credentials = record.credentials
  const account: ClaudePoolAccount = {
    id: record.internalId,
    alias: claudeAliasFor(credentials, 1),
    credentials,
    addedAt: Date.now(),
    isPrimary,
    // A document record is never an adopted snapshot: 'adopt.ts' snapshots are
    // borrowed, and this plugin's own document only ever holds its own sign-ins
    // (see the mirrorPrimary hook).
    adopted: false,
    source: 'managed',
    identityKeys: [...record.identityKeys],
  }
  const email = claudeEmailFor(credentials)
  if (email !== undefined) account.email = email
  if (credentials.subscriptionType !== undefined) {
    account.subscriptionType = credentials.subscriptionType
    account.planLabel = credentials.subscriptionType
  }
  return account
}

/**
 * oauth.ts's two-method store, addressed at one account. The id is the document's
 * immutable internalId, so the pool and document agree on the key.
 */
export class ClaudeCredentialStoreAdapter implements ClaudeTokenStore {
  constructor(
    private readonly store: FileCredentialStore,
    private readonly internalId: string,
  ) {}

  async read(): Promise<ClaudeCredentials | null> {
    const document = await this.store.read()
    if (document === null) return null
    const record = document.accounts.find((account) => account.internalId === this.internalId)
    return record === undefined ? null : record.credentials
  }

  async write(credentials: ClaudeCredentials): Promise<void> {
    await this.store.saveAccount(credentials, { internalId: this.internalId })
  }
}

/**
 * Account-failure contract: switch accounts or cool one down only for endpoint
 * or credential failures; request-content failures stay on the current account.
 */
export type ClaudeAccountRotationAction =
  | { action: 'mark-auth-failed'; status: AccountAuthStatus }
  | { action: 'cool-down'; durationMs: number }
  | { action: 'none' }

/** Cooldown for an account 429 with no retry-after; 15 minutes matches the core's own fallback. */
export const CLAUDE_DEFAULT_COOLDOWN_MS = 900_000

/**
 * The rotation decision for one classified failure.
 *
 * @param failure - a 'client.ts' ClaudeFailure, or the three fields of one.
 */
export function claudeAccountRotationAction(
  failure: Pick<ClaudeFailure, 'kind' | 'accountScoped' | 'retryAfterMs'>,
  options: { fallbackCooldownMs?: number } = {},
): ClaudeAccountRotationAction {
  // A rejected credential is that account's problem alone: mark it — the row is
  // kept, since signing in again is what restores it — and let the next account
  // serve the request.
  if (failure.kind === 'credential') return { action: 'mark-auth-failed', status: 'expired' }
  if (failure.accountScoped) {
    return {
      action: 'cool-down',
      durationMs: failure.retryAfterMs ?? options.fallbackCooldownMs ?? CLAUDE_DEFAULT_COOLDOWN_MS,
    }
  }
  // Global rate limit, overload, server, network, request: nothing here is
  // attributable to an account, so the pool keeps the account it has.
  return { action: 'none' }
}

/** Raised when a refresh of an adopted snapshot is attempted. Never a 401. */
export class ClaudeAdoptedCredentialError extends ClaudeUnauthorizedError {
  constructor(message: string) {
    super(message)
    this.name = 'ClaudeAdoptedCredentialError'
  }
}

export interface ClaudeAccountPoolOptions {
  /** Pre-pool credential document the pool mirrors its accounts into. */
  store?: FileCredentialStore
  /** Test seam; production builds the platform backend from the pool path. */
  backend?: CredentialStore<PoolData<ClaudePoolAccount>>
  /** Accounts this pool accepts; defaults to the core's limit. */
  maxAccounts?: number
  /** The account the card pinned, or null for automatic selection. */
  preferAccountId?: () => string | null
  /**
   * Test seam for the exchange only. Adopted guards and per-account single-flight
   * still apply, and the document write-back still happens.
   */
  refreshCredentials?: (credentials: ClaudeCredentials, fetchFn: typeof fetch) => Promise<ClaudeCredentials>
}

/**
 * Refresh one managed credential through oauth.ts's refresh path. The merge
 * mirrors ensureAccessToken's private update; the shared core provides the
 * single-flight and disk write-back.
 */
async function refreshClaudeCredential(
  credentials: ClaudeCredentials,
  fetchFn: typeof fetch,
): Promise<ClaudeCredentials> {
  // The grant's own scopes, never the full authorize set: see refreshScopeFor.
  const token = await refreshAccessToken(credentials.refreshToken, {
    fetchFn,
    ...(credentials.scopes === undefined ? {} : { grantedScopes: credentials.scopes }),
  })
  const next = token.account
  const current = credentials.account
  const uuid = next.uuid ?? current?.uuid
  const emailAddress = next.email_address ?? current?.email_address
  const emailCamel = next.emailAddress ?? current?.emailAddress
  const account = {
    ...(uuid === undefined ? {} : { uuid }),
    ...(emailAddress === undefined ? {} : { email_address: emailAddress }),
    ...(emailCamel === undefined ? {} : { emailAddress: emailCamel }),
  }
  return {
    accessToken: token.accessToken,
    refreshToken: token.refreshToken === '' ? credentials.refreshToken : token.refreshToken,
    expiresAt: token.expiresAt,
    scopes: token.scopes.length > 0 ? token.scopes : (credentials.scopes ?? []),
    ...(credentials.subscriptionType === undefined ? {} : { subscriptionType: credentials.subscriptionType }),
    ...(Object.keys(account).length === 0 ? {} : { account }),
  }
}

/** One account's newest quota snapshot, translated from client.ts's per-account cache. */
export function claudePoolQuota(snapshot: ClaudeAccountQuota | null): PoolAccountQuotaDto | undefined {
  if (snapshot === null) return undefined
  return poolQuota(snapshot.fetchedAt ?? snapshot.observedAt, snapshot.windows.map((window) => quotaWindow(
    window.label,
    window.usedPercent ?? (window.remainingPercent === null ? null : 100 - window.remainingPercent),
    {
      windowDurationMins: window.windowMinutes,
      // ISO 8601 on this line. `quotaWindow` normalizes what `Date.parse`
      // produced, so an unparseable string becomes "no stated reset" rather
      // than a NaN the card would have to defend against.
      resetsAt: typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : null,
    },
  )))
}

/**
 * Subscription account pool. Two invariants: an adopted snapshot is never
 * refreshed, and one account has one immutable key.
 */
export class ClaudeAccountPool extends AccountPoolCore<
  ClaudeCredentials,
  ClaudePoolAccount,
  ClaudeAccountSummaryDto
> {
  private readonly store: FileCredentialStore
  private readonly refreshSeam: (credentials: ClaudeCredentials, fetchFn: typeof fetch) => Promise<ClaudeCredentials>
  /**
   * Identity alias -> internalId, rebuilt on every read. addAccount also feeds it
   * from the document, which may know a record before the pool does.
   */
  private readonly recordIds = new Map<string, string>()
  /**
   * One in-flight refresh per account. Refresh tokens rotate, so concurrent
   * refreshes would spend the token twice and invalidate one result.
   */

  constructor(options: ClaudeAccountPoolOptions = {}) {
    const store = options.store ?? new FileCredentialStore()
    const refreshSeam = options.refreshCredentials
      ?? ((credentials: ClaudeCredentials, fetchFn: typeof fetch) => refreshClaudeCredential(credentials, fetchFn))
    const hooks: AccountPoolHooks<ClaudeCredentials, ClaudePoolAccount, ClaudeAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: claudePoolPath(),
      keychainService: KEYCHAIN_SERVICE,
      parsePoolData: parseClaudePoolData,

      // Identity is always the record's immutable internalId; never a token or digest.
      // Seed aliases are lookup-only. Adopted rows are also keyed by source file so a
      // re-import with a rotated token updates the same row.
      dedupeKey: (credentials) => this.poolKeyFor(credentials),
      // Account id must be addressable by settings and credentials, unlike a source-file
      // dedupe key. Every add path seeds this index with the real id first.
      accountId: (credentials) => this.recordIdsFor(credentials),
      defaultAlias: (credentials, position) => claudeAliasFor(credentials, position),
      createAccount: ({ id, alias, credentials, addedAt, isPrimary, existing }) => {
        const adopted = isAdoptedPoolCredential(credentials)
        const account: ClaudePoolAccount = {
          id,
          alias,
          credentials,
          // A re-authorization must not reorder the user's list.
          addedAt: existing === undefined ? addedAt : Math.min(existing.addedAt, addedAt),
          isPrimary,
          // Written on EVERY path, including the false one. The core merges a
          // re-authorization as { ...existing, ...created }, so an omitted key
          // would leave a stored 'adopted: true' — and its never-refresh
          // consequence — on a record that is now plugin-owned.
          adopted,
          source: adopted ? CLAUDE_CODE_CREDENTIAL_SOURCE : 'managed',
          // Append-only, exactly like the document's own set: an alias the row
          // already learned must survive a re-login that no longer states it.
          identityKeys: mergeIdentityKeys(existing?.identityKeys ?? [], identityKeysFor(credentials)),
        }
        if (adopted) {
          const marker = credentials as ClaudePoolCredentials
          if (marker.sourcePath !== undefined) account.sourcePath = marker.sourcePath
        }
        const email = claudeEmailFor(credentials)
        if (email !== undefined) account.email = email
        if (credentials.subscriptionType !== undefined) {
          account.subscriptionType = credentials.subscriptionType
          account.planLabel = credentials.subscriptionType
        }
        return account
      },

      // ---- lifetime -------------------------------------------------------
      expiresAt: (credentials) => credentials.expiresAt,
      needsRefresh: (credentials, now) => claudeNeedsRefresh(credentials, now),
      refresh: (credentials, fetchFn) => this.refreshCredentials(credentials, fetchFn),
      // A refresh the service calls final takes that account out of rotation; a
      // transient refresh failure leaves it in place. The adopted guard's error
      // is a subclass, so it lands in the same bucket.
      refreshFailureStatus: (error) => (error instanceof ClaudeUnauthorizedError ? 'expired' : undefined),
      // Pure check — nothing is written — and the reason a borrowed snapshot
      // that has aged out is refused without a refresh ever being attempted.
      authRejectedReason: (credentials) => claudeAuthRejectedReason(credentials),

      // ---- the pre-pool credential document --------------------------------
      // Projecting it keeps an existing sign-in working with no migration step,
      // and it projects the record's OWN internalId as the account id, so the
      // pool row and the document record are addressable by one value from the
      // very first read.
      legacyAccount: async () => {
        const document = await store.read()
        const record = document?.accounts[0]
        if (record === undefined) return null
        return poolAccountForRecord(record, true)
      },
      // The core runs this once a credential commit is verified on disk, and
      // only for the account whose credential actually changed. It is what
      // keeps a ROTATED token out of reach of the pre-pool projection above:
      // that projection would otherwise hand back a token the rotation spent.
      // A borrowed snapshot is never copied into this plugin's own document.
      credentialsCommitted: async (account) => {
        if (isAdoptedPoolCredential(account.credentials)) return
        await store.saveAccount(account.credentials, { internalId: account.id })
      },
      mirrorPrimary: async (credentials) => {
        if (credentials === null) {
          // The pool is empty, so this plugin is signed out of every account it
          // owns. Clearing the document is required rather than tidy: the
          // projection above would otherwise resurrect a just-deleted account on
          // the very next read.
          await store.delete()
          return
        }
        // A borrowed snapshot is NEVER copied into this plugin's own document. It
        // is not this plugin's sign-in to keep, and writing it here would make
        // the pre-pool projection serve a Claude Code snapshot as if the user had
        // signed in through this line.
        if (isAdoptedPoolCredential(credentials)) return
        const id = await this.recordIdFor(credentials)
        await store.saveAccount(credentials, id === undefined ? {} : { internalId: id })
      },

      // ---- card -----------------------------------------------------------
      extendSummary: (account, base) => {
        const credentials = account.credentials
        const email = account.email ?? claudeEmailFor(credentials)
        const subscriptionType = account.subscriptionType ?? credentials.subscriptionType
        const adopted = account.adopted === true
        // LIVE, not stored: an adopted snapshot becomes unusable at its own
        // expiry instant, and persisting that would mean a write on every read.
        const expired = adopted && adoptedCredentialExpired(credentials)
        // The account's own newest snapshot, taken from the identity THIS row
        // carries. Quota follows the account, so the row draws its own reading;
        // absent means that account was never read, which is not "nothing used".
        // The row id — not the access token — is the key: every refresh rotates
        // the token, and a snapshot filed under a tail would be lost with it.
        const quota = claudePoolQuota(cachedQuotaForPool(account.id, credentials))
        return {
          ...base,
          ...(email === undefined ? {} : { email }),
          ...(subscriptionType === undefined
            ? {}
            : { subscriptionType, planLabel: account.planLabel ?? subscriptionType }),
          adopted,
          source: account.source,
          // Deleting the row is the card's action for an account this plugin
          // owns. A borrowed snapshot is not this plugin's file to delete, so the
          // card offers its own remove-import action instead.
          removable: !adopted,
          ...(account.sourcePath === undefined ? {} : { sourcePath: account.sourcePath }),
          ...(quota === undefined ? {} : { quota }),
          ...(expired
            ? { authStatus: 'expired' as AccountAuthStatus, authFailedReason: ADOPTED_CREDENTIAL_EXPIRED_HINT }
            : {}),
        }
      },
      emptyMessage: CLAUDE_EMPTY_POOL_MESSAGE,
      ...(options.preferAccountId === undefined ? {} : { preferAccountId: options.preferAccountId }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    }
    super(hooks)
    this.store = store
    this.refreshSeam = refreshSeam
  }

  mirrorStore(): FileCredentialStore {
    return this.store
  }

  /** Single-account store for oauth.ts; routes need not know the document layout. */
  credentialStoreFor(accountId: string): ClaudeTokenStore {
    return new ClaudeCredentialStoreAdapter(this.store, accountId)
  }

  /** Read the pool and re-index aliases; every routing decision passes through here. */
  protected override async loadPoolData(): Promise<PoolData<ClaudePoolAccount>> {
    const data = await super.loadPoolData()
    for (const account of data.accounts) this.indexAccount(account)
    return data
  }

  /**
   * Add or re-authorize one account. The id override is required because the
   * account id must be the credential document's internalId, resolved before the
   * core decides on a row.
   */
  override async addAccount(credentials: ClaudeCredentials, alias?: string): Promise<ClaudePoolAccount> {
    // Resolve the managed record before the core decides on the row. Read-only here:
    // writing before the pool commit could orphan a credential; credentialsCommitted
    // writes after the pool write verifies.
    return this.updatePool((data) => this.addManagedAccount(data, credentials, alias))
      .catch((error: unknown) => {
        // Never leave an alias pointing at an id that was never committed.
        this.recordIds.clear()
        throw error
      })
  }

  private async addManagedAccount(
    data: PoolData<ClaudePoolAccount>,
    credentials: ClaudeCredentials,
    alias?: string,
  ): Promise<ClaudePoolAccount> {
    if (isAdoptedPoolCredential(credentials)) {
      return this.addAdoptedAccount(credentials, data, alias)
    }

    // Enforce the document parser's scope guard here: a credential without
    // 'user:inference' cannot serve /v1/messages, and listing it would only fail later
    // with a less useful message.
    parseClaudeCredentials(credentials)

    const knownId = await this.recordIdFor(credentials)

    // A credential the document already holds — an adopted snapshot that was
    // signed in properly — resolves to THAT record's id and re-keys the row, so
    // one Claude account does not end up with two ids and, with them, two rows.
    // Its record (id, aliases, prior fields) is resolved by READING the
    // document; the write itself happens after the pool commit.
    const document = await this.store.read()
    const keys = identityKeysFor(credentials)
    const stored = document?.accounts.find((record) => record.identityKeys.some((key) => keys.includes(key)))
    // A managed sign-in for an account the pool has never seen has no id until
    // one is minted here, or every repeat of that sign-in becomes a second row.
    const record: ClaudeAccountRecord = stored === undefined
      ? {
          internalId: (data.accounts.find((account) => account.id === knownId)?.adopted === false
            ? knownId ?? createInternalId()
            : createInternalId()),
          identityKeys: keys,
          credentials,
        }
      : { ...stored, identityKeys: mergeIdentityKeys(stored.identityKeys, keys), credentials }
    this.indexRecord(record)

    if (knownId !== undefined && knownId !== record.internalId) {
      const row = data.accounts.find((account) => account.id === knownId)
      if (row !== undefined) {
        row.id = record.internalId
        // Managed beats adopted: take managed tokens, drop the borrowed marker and re-key
        // from the source file to the real id, or the row stays frozen and duplicated.
        row.credentials = credentials
        row.adopted = false
        row.source = 'managed'
        delete row.sourcePath
        row.identityKeys = mergeIdentityKeys(row.identityKeys, record.identityKeys)
        if (data.activeAccountId === knownId) data.activeAccountId = record.internalId
      }
    }

    return this.addAccountToPool(data, credentials, alias)
  }

  /**
   * Add or re-import a borrowed Claude Code snapshot. It is never written into this
   * plugin's credential document; the source file names the row so a re-import
   * after token rotation updates the same account.
   */
  private async addAdoptedAccount(
    credentials: ClaudeCredentials,
    data: PoolData<ClaudePoolAccount>,
    alias?: string,
  ): Promise<ClaudePoolAccount> {
    // Two ways this snapshot can already be pooled, and both have to be
    // consulted BEFORE the core decides anything: by identity (its seed, when
    // the file has not been refreshed since) and by SOURCE FILE (always, since
    // Claude Code refreshes its own file in place and a re-import therefore
    // arrives with a different refresh token and a different seed).
    const byIdentity = await this.recordIdFor(credentials)
    const sourceKey = adoptedPoolAccountKey(credentials)
    const candidateId = byIdentity ?? this.recordIds.get(sourceKey)
    const existing = candidateId === undefined
      ? undefined
      : data.accounts.find((account) => account.id === candidateId)

    if (existing !== undefined && existing.adopted !== true) {
      // A row this plugin owns. Overwriting it with a borrowed credential would
      // freeze the account until that snapshot expired, silently; so the
      // snapshot contributes only its aliases and the row stays refreshable.
      existing.identityKeys = mergeIdentityKeys(existing.identityKeys, identityKeysFor(credentials))
      return existing
    }

    if (candidateId === undefined) {
      // Mint a store-shaped `cl_` id through createInternalId. It bypasses the store's
      // protected minting seam, so subclassed deterministic ids do not cover adopted rows;
      // ids stay opaque, so this costs nothing functionally.
      const minted = createInternalId()
      this.indexCredential(credentials, minted)
      this.recordIds.set(sourceKey, minted)
    } else {
      // Registered under the source file (or its seed): the core's dedupe hook
      // will answer with this id, and the core updates that row in place.
      this.recordIds.set(sourceKey, candidateId)
      this.indexCredential(credentials, candidateId)
    }
    // addAccountToPool, NOT super.addAccount: this runs inside the caller's
    // updatePool, and the public method would queue behind the very lock it is
    // already holding — a self-deadlock, not a slow read.
    return this.addAccountToPool(data, credentials, alias)
  }

  /**
   * Merge two rows that are one account, repairing the case where a credential
   * states neither uuid nor address and only a token digest could identify it.
   */
  async mergeAccounts(keepAccountId: string, dropAccountId: string): Promise<ClaudePoolAccount> {
    if (keepAccountId === dropAccountId) throw new Error('A Claude pool merge needs two different accounts.')
    // Folding the two rows and reconciling the credential document are ONE
    // transaction: a merge that wrote the pool first and the document after
    // could interleave with a re-login and leave the two stores disagreeing
    // about which record owns the surviving credential.
    let originals: { keep: ClaudePoolAccount; drop: ClaudePoolAccount } | undefined
    const merged = await this.updatePool(
      async (data) => {
        // Captured from the live document the fold runs against, so the document
        // reconciliation afterwards describes exactly the two rows it merged.
        const keep = data.accounts.find((account) => account.id === keepAccountId)
        const drop = data.accounts.find((account) => account.id === dropAccountId)
        if (keep === undefined || drop === undefined) {
          throw new Error('The Claude pool merge addressed an account the pool does not have.')
        }
        originals = { keep, drop }
        return this.mergeAccountsInPool(data, keepAccountId, dropAccountId)
      },
      async (_data, result) => {
        if (originals !== undefined) await this.reconcileMergedDocument(originals.keep, originals.drop, result)
      },
    )
    return merged
  }

  private async mergeAccountsInPool(
    data: PoolData<ClaudePoolAccount>,
    keepAccountId: string,
    dropAccountId: string,
  ): Promise<ClaudePoolAccount> {
    const keep = data.accounts.find((account) => account.id === keepAccountId)
    const drop = data.accounts.find((account) => account.id === dropAccountId)
    if (keep === undefined || drop === undefined) {
      throw new Error('The Claude pool merge addressed an account the pool does not have.')
    }

    const bothAdopted = keep.adopted === true && drop.adopted === true
    // The managed row, when exactly one of the two is one.
    const winner = keep.adopted === true ? drop : keep
    const credentials = bothAdopted ? keep.credentials : winner.credentials
    const adopted = bothAdopted || isAdoptedPoolCredential(credentials)
    const routing = bothAdopted ? keep : winner

    const merged: ClaudePoolAccount = {
      ...(bothAdopted ? keep : winner),
      id: keep.id,
      alias: keep.alias,
      credentials,
      adopted,
      source: adopted ? CLAUDE_CODE_CREDENTIAL_SOURCE : 'managed',
      identityKeys: mergeIdentityKeys(
        mergeIdentityKeys(keep.identityKeys, drop.identityKeys),
        identityKeysFor(credentials),
      ),
      addedAt: Math.min(keep.addedAt, drop.addedAt),
      isPrimary: keep.isPrimary === true || drop.isPrimary === true,
    }
    const lastUsedAt = Math.max(keep.lastUsedAt ?? 0, drop.lastUsedAt ?? 0)
    if (lastUsedAt > 0) merged.lastUsedAt = lastUsedAt
    if (adopted) {
      const sourcePath = routing.sourcePath ?? keep.sourcePath ?? drop.sourcePath
      if (sourcePath !== undefined) merged.sourcePath = sourcePath
    } else {
      delete merged.sourcePath
    }
    const email = keep.email ?? drop.email ?? claudeEmailFor(credentials)
    if (email !== undefined) merged.email = email
    const subscriptionType = routing.subscriptionType ?? credentials.subscriptionType
    if (subscriptionType !== undefined) {
      merged.subscriptionType = subscriptionType
      merged.planLabel = routing.planLabel ?? subscriptionType
    }

    // Routing state follows the credential that survived: a cooldown or an auth
    // failure recorded against the discarded row describes a credential the
    // merged record no longer holds. This is what makes the merge a real repair
    // rather than a relabelling — an expired snapshot's authStatus must not keep
    // the refreshed managed credential out of rotation.
    delete merged.cooldownUntil
    delete merged.cooldownReason
    delete merged.authStatus
    delete merged.authFailedReason
    if (routing.cooldownUntil !== undefined) {
      merged.cooldownUntil = routing.cooldownUntil
      merged.cooldownReason = routing.cooldownReason
    }
    if (routing.authStatus !== undefined && routing.authStatus !== 'ok') {
      merged.authStatus = routing.authStatus
      merged.authFailedReason = routing.authFailedReason
    }

    // Fold the two rows into one, keeping the merged row where the keeper was.
    const index = data.accounts.findIndex((account) => account.id === keepAccountId)
    data.accounts[index] = merged
    data.accounts = data.accounts.filter((account) => account.id !== dropAccountId)
    if (data.activeAccountId === dropAccountId) data.activeAccountId = merged.id
    // The document and the primary mirror are the core's post-commit business:
    // the pool write and its verification come first, and both mirrors are
    // best-effort, so a document that cannot be written cannot lose a merge.
    return merged
  }

  /**
   * Fold document records into the surviving one, unioning aliases so the discarded
   * record's handles are not lost.
   */
  private async reconcileMergedDocument(
    keep: ClaudePoolAccount,
    drop: ClaudePoolAccount,
    merged: ClaudePoolAccount,
  ): Promise<void> {
    if (keep.id === drop.id) return
    const document = await this.store.read()
    if (document === null) return
    const keepRecord = document.accounts.find((record) => record.internalId === keep.id)
    const dropRecord = document.accounts.find((record) => record.internalId === drop.id)
    const base = keepRecord ?? dropRecord
    // Neither row has a document record — the ordinary case when both were
    // imported snapshots — so there is nothing to reconcile.
    if (base === undefined) return
    const next: ClaudeCredentialDocument = {
      ...document,
      accounts: document.accounts
        .filter((record) => record.internalId !== drop.id)
        .map((record) => (record !== base ? record : {
          ...record,
          internalId: keep.id,
          identityKeys: mergeIdentityKeys(
            record.identityKeys,
            mergeIdentityKeys(keepRecord?.identityKeys ?? [], dropRecord?.identityKeys ?? []),
          ),
          // Never write a borrowed snapshot into this plugin's own document; the
          // managed credential is what the merged record holds when one exists.
          ...(isAdoptedPoolCredential(merged.credentials) ? {} : { credentials: merged.credentials }),
        })),
    }
    await this.store.write(next)
  }

  /** Remove an imported snapshot. Separate from deleteAccount, which refuses borrowed rows. */
  async removeImportedAccount(accountId: string): Promise<void> {
    return this.updatePool((data) => {
      const target = data.accounts.find((account) => account.id === accountId)
      if (target === undefined) return
      if (target.adopted !== true) {
        throw new Error('That account was signed in through this plugin; delete it instead of removing an import.')
      }
      // The core's own deletion, so primary/active/mirror handling stays in one
      // place, and the check above cannot be separated from it by a concurrent
      // change. The credential document is never touched: a snapshot is not
      // this plugin's sign-in to keep.
      super.deleteAccountFromPool(data, accountId)
    })
  }

  /**
   * Delete a plugin-owned account; imported snapshots use removeImportedAccount.
   * The credential document must not keep a deleted account alive.
   */
  override async deleteAccount(accountId: string): Promise<void> {
    return this.updatePool((data) => {
      if (data.accounts.find((account) => account.id === accountId)?.adopted === true) {
        throw new Error('The sign-in imported from Claude Code is not an account this plugin owns; remove the import instead.')
      }
      super.deleteAccountFromPool(data, accountId)
    }, async () => {
      // After the commit, never before: false for a row the document never held
      // is not an error, and a failed pool write must not delete a credential
      // the pool still routes with.
      await this.store.deleteAccount(accountId)
    })
  }

  /** Immutable record id for a credential, or nothing; strong aliases before seed digests. */
  private async recordIdFor(credentials: ClaudeCredentials): Promise<string | undefined> {
    const known = this.recordIdsFor(credentials)
    if (known !== undefined) return known
    // Nothing in this process's memory claims the credential. The credential
    // DOCUMENT is the authority that knows every sign-in this plugin has ever
    // stored, so it is consulted once, and what it knows is remembered — see
    // recordIds for why entries are never pruned.
    const document = await this.store.read()
    if (document === null) return undefined
    for (const record of document.accounts) this.indexRecord(record)
    return this.recordIdsFor(credentials)
  }

  /**
   * Pool key for a credential: a managed row uses the document internalId; an
   * adopted row also needs its source file so re-imports collapse to one row.
   */
  private poolKeyFor(credentials: ClaudeCredentials): string | undefined {
    // Identity first, whichever kind of row it belongs to. A snapshot that DOES
    // state a uuid or an address is recognized as the account it names, which is
    // the only case in which a borrowed row and a plugin-owned one can be told to
    // be the same account without asking the user — see mergeAccounts for the
    // case where nothing states an identity at all.
    const identity = this.recordIdsFor(credentials)
    if (identity !== undefined) return identity
    if (isAdoptedPoolCredential(credentials)) return adoptedPoolAccountKey(credentials)
    return undefined
  }

  /** Record id already known for this credential, or nothing. */
  private recordIdsFor(credentials: ClaudeCredentials): string | undefined {
    const keys = identityKeysFor(credentials)
    for (const key of keys) {
      if (key.startsWith(SEED_ALIAS_PREFIX)) continue
      const id = this.recordIds.get(key)
      if (id !== undefined) return id
    }
    const seed = keys.find((key) => key.startsWith(SEED_ALIAS_PREFIX))
    return seed === undefined ? undefined : this.recordIds.get(seed)
  }

  private indexCredential(credentials: ClaudeCredentials, id: string): void {
    for (const key of identityKeysFor(credentials)) this.recordIds.set(key, id)
  }

  private indexRecord(record: ClaudeAccountRecord): void {
    for (const key of [...record.identityKeys, ...identityKeysFor(record.credentials)]) {
      this.recordIds.set(key, record.internalId)
    }
  }

  private indexAccount(account: ClaudePoolAccount): void {
    for (const key of [...account.identityKeys, ...identityKeysFor(account.credentials)]) {
      this.recordIds.set(key, account.id)
    }
    // The source-file name a borrowed snapshot is filed under. Indexed from the
    // ROW rather than only from a freshly seen credential, so that a snapshot
    // restored from the pool file — after a restart, say — is still recognized by
    // its own path.
    if (isAdoptedPoolCredential(account.credentials)) {
      this.recordIds.set(adoptedPoolAccountKey(account.credentials), account.id)
    }
  }

  /**
   * Refresh one account only. Adopted snapshots are refused; concurrent callers for
   * one account join the same in-flight refresh.
   */
  private refreshCredentials(credentials: ClaudeCredentials, fetchFn: typeof fetch): Promise<ClaudeCredentials> {
    if (isAdoptedPoolCredential(credentials)) {
      return Promise.reject(new ClaudeAdoptedCredentialError(
        adoptedCredentialExpired(credentials) ? ADOPTED_CREDENTIAL_EXPIRED_HINT : ADOPTED_NEVER_REFRESHED_MESSAGE,
      ))
    }
    return this.refreshSeam(credentials, fetchFn)
  }

  /**
   * This hook performs the NETWORK exchange only. Single-flight and write-back
   * belong to the shared core, so a rotating token is spent once.
   */
}
