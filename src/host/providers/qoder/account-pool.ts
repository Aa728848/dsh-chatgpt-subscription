import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import type {
  QoderAccountSummaryDto,
  QoderQuotaSnapshotDto,
  QoderRegion,
  QoderStatusDto,
} from '../../../shared/qoder-contracts.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import { t } from '../../common/i18n/index.ts'
import {
  RegionalAccountPool,
  hashFallbackIdentity,
  parseRegionalPoolData,
  poolStoragePath,
  readRegionalPoolStatus,
  readRegionalPoolStatusSlice,
  withOptionalQuota,
  type RegionalAccountPoolOptions,
  type RegionalPoolStatus,
} from '../_shared/regional-account-pool.ts'
import {
  QoderPatExchangeError,
  getCachedQoderQuotaFor,
  loadQoderQuota,
  qoderPatRejectionStatus,
} from './client.ts'
import { refreshQoderCredential } from './oauth.ts'
import { qoderSotaRemaining } from './sota.ts'
import {
  QODER_CLI_CREDENTIAL_SOURCE,
  parseQoderCredentials,
  qoderCredentialsExpireAt,
  qoderCredentialsNeedRefresh,
  type QoderCredentialOrigin,
  type QoderCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

/** One pooled Qoder account row with its full credential and non-secret display index. */
export interface QoderPoolAccount extends PoolAccountShape<QoderCredentials> {
  region: QoderRegion
  source: QoderCredentialOrigin
}

export type QoderAccountSummary = QoderAccountSummaryDto

export function qoderPoolPath(): string {
  return poolStoragePath('qoder-pool.json')
}

export const QODER_POOL_KEYCHAIN_SERVICE = 'dsh-qoder-pool'

/** Deduplicate by non-secret `region:uid` so rotated tokens update the same row. */
export function qoderPoolIdentity(credentials: QoderCredentials): string | undefined {
  const uid = (credentials.uid ?? '').trim()
  if (uid !== '') return `${credentials.region}:${uid}`
  return hashFallbackIdentity(credentials.region, 'token', credentials.accessToken)
}

function defaultAliasFor(credentials: QoderCredentials, position: number): string {
  const name = (credentials.accountName ?? '').trim() || (credentials.email ?? '').trim() || (credentials.uid ?? '').trim()
  const suffix = credentials.adopted === true ? '（来自 qodercli 客户端）' : '账号 ' + position
  return (name === '' ? PROVIDER_NAME + ' · ' + credentials.region : name) + ' · ' + suffix
}

function projectAccount(input: {
  id: string
  alias: string
  credentials: QoderCredentials
  addedAt: number
  isPrimary: boolean
}): QoderPoolAccount {
  return {
    id: input.id,
    alias: input.alias,
    credentials: input.credentials,
    addedAt: input.addedAt,
    isPrimary: input.isPrimary,
    region: input.credentials.region,
    source: input.credentials.origin,
  }
}

export function parseQoderPoolData(value: unknown): PoolData<QoderPoolAccount> {
  return parseRegionalPoolData(value, {
    invalidPayloadError: () => t('qo.poolPayloadInvalid', { provider: PROVIDER_NAME }),
    parseCredentials: parseQoderCredentials,
    defaultAlias: defaultAliasFor,
    projectAccount,
  })
}

/** Only the `personal` bucket with `total > 0` renders on the account row; add-on/org buckets stay on the line card. */
export function qoderPoolQuota(
  snapshot: QoderQuotaSnapshotDto | null | undefined,
): PoolAccountQuotaDto | undefined {
  if (snapshot === null || snapshot === undefined) return undefined
  const personal = snapshot.buckets.find((bucket) => bucket.kind === 'personal')
  if (personal === undefined || personal.total === null || personal.total <= 0 || personal.used === null) {
    return undefined
  }
  const window = quotaWindow('', (personal.used / personal.total) * 100, {
    windowDurationMins: null,
    resetsAt: snapshot.expiresAt,
  })
  return poolQuota(snapshot.fetchedAt, [window])
}

export interface QoderAccountPoolOptions extends RegionalAccountPoolOptions<QoderPoolAccount> {}

/** Classify refresh failures: 401/403, rejected PAT exchange, or missing refresh token => `expired`; transient errors stay unset. */
export function qoderRefreshFailureStatus(error: unknown): 'expired' | 'invalid' | undefined {
  if (error instanceof QoderPatExchangeError && qoderPatRejectionStatus(error.status)) return 'expired'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return 'expired'
  const message = error instanceof Error ? error.message : ''
  if (/HTTP (401|403)/.test(message) || /没有刷新令牌/.test(message)) return 'expired'
  return undefined
}

/** Qoder account pool with live token expiration, refresh, PAT rejection classification, SOTA scanning, and check-in traversal. */
export class QoderAccountPool extends RegionalAccountPool<
  QoderCredentials,
  QoderRegion,
  QoderPoolAccount,
  QoderAccountSummary
> {
  constructor(options: QoderAccountPoolOptions = {}) {
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: qoderPoolPath(),
      keychainService: QODER_POOL_KEYCHAIN_SERVICE,
      parsePoolData: parseQoderPoolData,
      dedupeKey: qoderPoolIdentity,
      defaultAlias: defaultAliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => projectAccount({
        id,
        alias,
        credentials,
        addedAt,
        isPrimary,
      }),
      expiresAt: (credentials) => qoderCredentialsExpireAt(credentials),
      needsRefresh: (credentials, now) => qoderCredentialsNeedRefresh(credentials, now),
      refresh: (credentials, fetchFn) => refreshQoderCredential(credentials, fetchFn),
      refreshFailureStatus: qoderRefreshFailureStatus,
      extendSummary: (account, base) => {
        const { email, accountName } = account.credentials
        return {
          ...base,
          region: account.region,
          origin: account.source,
          ...(email === null || email === '' ? {} : { email }),
          ...(accountName === null || accountName === '' ? {} : { accountName }),
          ...withOptionalQuota(qoderPoolQuota(getCachedQoderQuotaFor(account.id))),
        }
      },
      emptyMessage: '还没有登录 ' + PROVIDER_NAME
        + ' 账号。请在设置页点击登录（全球区）、粘贴 PAT，或在本机 qodercli 登录后使用导入。',
    }, options)
  }

  async addAdoptedCredential(
    adopted: { readonly credentials: QoderCredentials; readonly sourcePath?: string },
    alias?: string,
  ): Promise<QoderPoolAccount> {
    return this.addAccount(adopted.credentials, alias)
  }

  /**
   * Hard-filter the pool for accounts with provably positive SOTA-only credits.
   * Ordinary credits or failed reads never qualify.
   */
  async sotaAccountIds(options: {
    fetchFn?: typeof fetch
    env?: NodeJS.ProcessEnv
    force?: boolean
    now?: number
    regions?: readonly QoderRegion[]
    timeoutMs?: number
  } = {}): Promise<string[]> {
    const fetchFn = options.fetchFn ?? fetch
    const now = options.now ?? Date.now()
    const data = await this.read()
    const wanted = options.regions === undefined ? null : new Set(options.regions)
    const accounts = data.accounts.filter((account) => wanted === null || wanted.has(account.region))
    const signal = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? AbortSignal.timeout(options.timeoutMs)
      : undefined
    const eligible: string[] = []
    // Bounded concurrency avoids multi-minute stalls when several accounts fail upstream.
    for (let start = 0; start < accounts.length; start += 4) {
      const batch = await Promise.all(accounts.slice(start, start + 4).map(async (account) => {
        try {
          const credentials = await this.getFreshCredential(account.id, fetchFn)
          const read = await loadQoderQuota(credentials, {
            fetchFn,
            cacheKey: account.id,
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.force === true ? { force: true } : {}),
            ...(signal === undefined ? {} : { signal }),
          })
          return read.ok && qoderSotaRemaining(read.snapshot, now) > 0 ? account.id : null
        } catch {
          return null
        }
      }))
      for (const id of batch) {
        if (id !== null) eligible.push(id)
      }
    }
    return eligible
  }

  async getQuotaReadTarget(fetchFn: typeof fetch = fetch): Promise<{
    accountId: string
    region: QoderRegion
    credentials: QoderCredentials
  }> {
    const { target, credentials } = await this.resolveQuotaReadTarget(
      fetchFn,
      () => t('qo.poolEmpty', { provider: PROVIDER_NAME }),
    )
    return { accountId: target.id, region: target.region, credentials }
  }

  /** Serially collect refreshed accounts for auto check-in, skipping individually invalid rows. */
  async getCheckinTargets(fetchFn: typeof fetch = fetch): Promise<Array<{
    accountId: string
    credentials: QoderCredentials
  }>> {
    const data = await this.read()
    const targets: Array<{ accountId: string; credentials: QoderCredentials }> = []
    for (const account of data.accounts) {
      try {
        targets.push({
          accountId: account.id,
          credentials: await this.getFreshCredential(account.id, fetchFn),
        })
      } catch {
      }
    }
    return targets
  }
}

export interface QoderPoolStatus extends RegionalPoolStatus<QoderAccountSummary> {}

export function qoderPoolStatus(pool: QoderAccountPool | undefined): Promise<QoderPoolStatus> {
  return readRegionalPoolStatus(pool)
}

export function qoderPoolStatusSlice(
  pool: QoderAccountPool | undefined,
): Promise<Pick<QoderStatusDto, 'accounts' | 'rotationStrategy' | 'activeAccountId'>> {
  return readRegionalPoolStatusSlice(pool)
}

export { QODER_CLI_CREDENTIAL_SOURCE }
