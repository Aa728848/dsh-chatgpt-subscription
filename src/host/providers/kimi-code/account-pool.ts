import { createHash } from 'node:crypto'
import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import type {
  KimiCodeAccount,
  KimiCodeAccountQuota,
  KimiCodeAccountSummaryDto,
  KimiCodeRegion,
} from '../../../shared/kimi-code-contracts.ts'
import type {
  AccountPoolRefreshOptions,
  AccountSelectionHint,
  PoolAccountShape,
  PoolData,
} from '../../common/account-pool.ts'
import {
  CliMirroredAccountPool,
  labeledPoolQuota,
  parseStrictPoolData,
  pickDefinedFields,
  type CliAccountPoolOptions,
} from '../_shared/cli-account-pool.ts'
import { poolStoragePath, withOptionalQuota } from '../_shared/regional-account-pool.ts'
import { cachedQuotaFor } from './client.ts'
import { KimiCodeUnauthorizedError, isRefreshTokenRejected, refreshAccessToken, refreshThresholdMs } from './oauth.ts'
import {
  FileCredentialStore,
  isKimiCodeApiKey,
  parseKimiCodeCredentials,
  type KimiCodeCredentials,
} from './token-store.ts'
import { PROVIDER_ID } from './types.ts'

const STRING_FIELDS = ['email', 'nickname', 'userId', 'planName'] as const
const PROJECTED_FIELDS = [...STRING_FIELDS, 'region'] as const

/** One pooled Kimi Code account: the token pair plus the facts the card renders. */
export interface KimiCodePoolAccount extends PoolAccountShape<KimiCodeCredentials> {
  email?: string
  nickname?: string
  userId?: string
  planName?: string
  region?: KimiCodeRegion
}

/** Encrypted pool file this line owns; the pre-pool credential file stays the mirror. */
export function kimiCodePoolPath(): string {
  return poolStoragePath('kimi-code-pool.json')
}

const PLACEHOLDER_ALIAS = /^(?:账号|帐号|account)\s*\d*$|^主账号$|^primary$/i

/** Whether an alias is still a minted sign-in placeholder rather than a learned or user-chosen name. */
export function isPlaceholderAlias(alias: string): boolean {
  return PLACEHOLDER_ALIAS.test(alias.trim())
}

/** Distinct pool identity for a pasted API key so it never overwrites the same member's OAuth row. */
export function kimiCodeApiKeyIdentity(apiKey: string): string {
  return `api-key:${createHash('sha256').update(apiKey).digest('hex').slice(0, 24)}`
}

function learnedField(value: string | null | undefined): string | undefined {
  const text = (value ?? '').trim()
  return text === '' ? undefined : text
}

/** Preserve an existing non-placeholder row title when a re-sign-in mints only a placeholder alias. */
function aliasForSignIn(minted: string, previous: string | undefined): string {
  if (!isPlaceholderAlias(minted)) return minted
  if (previous !== undefined && !isPlaceholderAlias(previous)) return previous
  return minted
}

/** Validate and normalize one whole pool document. */
export function parseKimiCodePoolData(value: unknown): PoolData<KimiCodePoolAccount> {
  return parseStrictPoolData(value, {
    label: 'Kimi Code',
    parseCredentials: parseKimiCodeCredentials,
    fallbackAlias: (credentials) => credentials.email || credentials.nickname || '账号',
    stringFields: STRING_FIELDS,
    hydrate: (account, raw, credentials) => {
      if (raw.region === 'mainland-cn' || raw.region === 'global') account.region = raw.region
      if (account.email === undefined && credentials.email !== undefined) account.email = credentials.email
      if (account.userId === undefined && credentials.userId !== undefined) account.userId = credentials.userId
      if (account.region === undefined) account.region = credentials.region
    },
  })
}

export interface KimiCodeAccountPoolOptions extends CliAccountPoolOptions<FileCredentialStore, KimiCodePoolAccount> {}

/** Map one per-account cached quota snapshot (`resetsAt` already in Unix ms) to the shared card shape. */
export function kimiCodePoolQuota(snapshot: KimiCodeAccountQuota | null): PoolAccountQuotaDto | undefined {
  return labeledPoolQuota(snapshot)
}

/** Pool of rotating Kimi Code OAuth pairs and static membership API keys with primary-file mirroring. */
export class KimiCodeAccountPool extends CliMirroredAccountPool<
  KimiCodeCredentials,
  KimiCodePoolAccount,
  KimiCodeAccountSummaryDto,
  FileCredentialStore
> {
  constructor(options: KimiCodeAccountPoolOptions = {}) {
    const store = options.store ?? new FileCredentialStore()
    super(store, {
      providerId: PROVIDER_ID,
      displayName: 'Kimi Code',
      poolFile: kimiCodePoolPath(),
      keychainService: 'dsh-kimi-code-pool',
      parsePoolData: parseKimiCodePoolData,
      dedupeKey: (credentials) => (isKimiCodeApiKey(credentials)
        ? kimiCodeApiKeyIdentity(credentials.accessToken)
        : credentials.userId ?? credentials.email),
      defaultAlias: (credentials, position) => credentials.email
        ?? credentials.nickname
        ?? `账号 ${position}`,
      legacyAlias: (stored) => stored.email || stored.nickname || '主账号',
      projectFields: (credentials) => pickDefinedFields(credentials, PROJECTED_FIELDS),
      createAccount: ({ id, alias, credentials, addedAt, isPrimary, existing }) => ({
        id,
        alias: aliasForSignIn(alias, existing?.alias),
        credentials,
        addedAt,
        isPrimary,
        ...pickDefinedFields(credentials, PROJECTED_FIELDS),
      }),
      expiresAt: (credentials) => (isKimiCodeApiKey(credentials) ? undefined : credentials.expiresAt),
      needsRefresh: (credentials, now) => !isKimiCodeApiKey(credentials)
        && credentials.expiresAt - now <= refreshThresholdMs(credentials.expiresIn),
      refresh: async (credentials, fetchFn, refreshOptions) => {
        if (isKimiCodeApiKey(credentials)) {
          // Plain Error (not KimiCodeUnauthorizedError) so an auxiliary endpoint refusal does not evict a chat key.
          throw new Error('A Kimi Code API key cannot be renewed. Paste a new key from Settings > Kimi Code if it was revoked.')
        }
        const token = await refreshAccessToken(credentials.refreshToken, {
          fetchFn,
          host: credentials.oauthHost,
          region: credentials.region,
          ...(refreshOptions?.maxAttempts === undefined ? {} : { maxAttempts: refreshOptions.maxAttempts }),
        })
        return {
          ...credentials,
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          expiresAt: token.expiresAt,
          expiresIn: token.expiresIn,
          scope: token.scope,
          tokenType: token.tokenType,
        }
      },
      refreshFailureStatus: (error) => (error instanceof KimiCodeUnauthorizedError ? 'expired' : undefined),
      authRejectedReason: (credentials) => (isRefreshTokenRejected(credentials.refreshToken)
        ? 'Kimi Code 已拒绝该账号的刷新令牌，需要重新登录。'
        : undefined),
      extendSummary: (account, base) => {
        const email = account.email ?? account.credentials.email
        const nickname = account.nickname ?? account.credentials.nickname
        const planName = account.planName ?? account.credentials.planName
        const region = account.region ?? account.credentials.region
        const authKind = isKimiCodeApiKey(account.credentials) ? 'api-key' as const : 'oauth' as const
        return {
          ...base,
          ...(email === undefined ? {} : { email }),
          ...(nickname === undefined ? {} : { nickname }),
          ...(planName === undefined ? {} : { planName, planLabel: planName }),
          ...(region === undefined ? {} : { region }),
          authKind,
          ...(account.userId === undefined ? {} : { userId: account.userId }),
          ...withOptionalQuota(kimiCodePoolQuota(cachedQuotaFor(account.id))),
        }
      },
      emptyMessage: 'Not signed in to Kimi Code. Sign in from Settings > Kimi Code.',
    }, options)
  }

  /** No rotation, refresh, or fallback is safe for a background replay. */
  async idleCredential(id: string): Promise<KimiCodeCredentials | undefined> {
    const data = await this.read()
    if (data.activeAccountId !== id) return undefined
    const account = data.accounts.find(entry => entry.id === id)
    return account && this.isEligible(account, Date.now()) ? account.credentials : undefined
  }

  /** Pick the account for the next request, keeping per-account region/OAuth host/baseUrl intact. */
  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    options?: AccountPoolRefreshOptions,
    selection?: AccountSelectionHint,
  ): Promise<{ account: KimiCodePoolAccount; credentials: KimiCodeCredentials }> {
    return this.getEffectiveAccount(excludeIds, fetchFn, false, options, selection)
  }

  /**
   * Pick an account while letting the caller derive its affinity hint from the SAME pool snapshot.
   * The cache-affinity path used to read the pool once for scopes and again for selection; this
   * keeps one read per attempt and still gives every retry a fresh snapshot.
   */
  async getEffectiveCredentialWithHint(
    excludeIds: ReadonlySet<string> | undefined,
    fetchFn: typeof fetch,
    options: AccountPoolRefreshOptions | undefined,
    deriveHint: (data: PoolData<KimiCodePoolAccount>) => AccountSelectionHint | undefined | Promise<AccountSelectionHint | undefined>,
  ): Promise<{ account: KimiCodePoolAccount; credentials: KimiCodeCredentials }> {
    let data: PoolData<KimiCodePoolAccount>
    try {
      data = await this.read()
    } catch {
      // The hint is optional; a failed snapshot must not be the reason this request has no
      // account. Let the plain path read again and report the pool problem itself.
      return this.getEffectiveCredential(excludeIds, fetchFn, options)
    }
    const selection = await deriveHint(data)
    return this.getEffectiveAccount(excludeIds, fetchFn, false, options, selection, data)
  }

  /** Account id + region scope list used for prefix-cache affinity routing. */
  async accountScopes(): Promise<Array<{ id: string; region: KimiCodeRegion | null }>> {
    const data = await this.read()
    return data.accounts.map((account) => ({
      id: account.id,
      region: account.region ?? account.credentials.region ?? null,
    }))
  }

  /** Persist profile identity learned from `/me` onto both row and credential; never overwrite user-chosen aliases. */
  async learnAccount(accountId: string, account: KimiCodeAccount): Promise<void> {
    const nickname = learnedField(account.nickname)
    const email = learnedField(account.email)?.toLowerCase()
    const userId = learnedField(account.userId)
    const planName = learnedField(account.planName)
    if (nickname === undefined && email === undefined && userId === undefined && planName === undefined) {
      return
    }
    await this.updatePool((data) => {
      const target = data.accounts.find((entry) => entry.id === accountId)
      if (target === undefined) return
      const learned = {
        ...(nickname === undefined ? {} : { nickname }),
        ...(email === undefined ? {} : { email }),
        ...(userId === undefined ? {} : { userId }),
        ...(planName === undefined ? {} : { planName }),
      }
      Object.assign(target, learned)
      target.credentials = { ...target.credentials, ...learned }
      if (isPlaceholderAlias(target.alias)) {
        const name = nickname ?? email
        if (name !== undefined) target.alias = name
      }
    })
  }
}
