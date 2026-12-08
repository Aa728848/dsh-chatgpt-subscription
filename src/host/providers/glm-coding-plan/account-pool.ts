import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import type {
  GlmAccountSummaryDto,
  GlmQuotaSnapshotDto,
  GlmRegion,
} from '../../../shared/glm-coding-plan-contracts.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import {
  RegionalAccountPool,
  optionalPoolString,
  parseRegionalPoolData,
  poolStoragePath,
  readRegionalPoolStatus,
  windowedPoolQuota,
  withOptionalQuota,
  type RegionalAccountPoolOptions,
  type RegionalPoolStatus,
} from '../_shared/regional-account-pool.ts'
import type { GlmAdoptedCredential } from './adopt.ts'
import { getCachedQuotaFor } from './client.ts'
import { exchangeForCodingPlanKey } from './exchange.ts'
import {
  GlmCodingPlanCredentialStore,
  credentialsFromAdopt,
  isAdoptedCredential,
  parseGlmCodingPlanCredentials as parseStoredCredentials,
  type GlmCodingPlanCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, QUOTA_WINDOW_MINUTES } from './types.ts'

/** One pooled GLM account row with its full credential and non-secret display index. */
export interface GlmCodingPlanPoolAccount extends PoolAccountShape<GlmCodingPlanCredentials> {
  region: GlmRegion
  origin: GlmCodingPlanCredentials['origin']
  organizationId?: string
  accountName?: string
  email?: string
}

export interface GlmCodingPlanAccountSummary extends GlmAccountSummaryDto {
  /** True when read from the local ZCode client (never refreshable or removable). */
  adopted?: boolean
}

export function glmCodingPlanPoolPath(): string {
  return poolStoragePath('glm-coding-plan-pool.json')
}

/** Deduplicate by non-secret `region:organizationId:who` so rotated Coding Plan keys update the same row. */
export function glmCodingPlanPoolIdentity(credentials: GlmCodingPlanCredentials): string | undefined {
  const plan = credentials.codingPlan
  const who = credentials.userId?.trim()
    ?? credentials.email?.trim()
    ?? (plan.apiKeyId === '' ? '' : plan.apiKeyId)
  if (plan.organizationId === '' && who === '') return undefined
  return `${plan.region}:${plan.organizationId}:${who}`
}

function defaultAliasFor(credentials: GlmCodingPlanCredentials, position: number): string {
  const email = credentials.email?.trim()
  if (email !== undefined && email !== '') return email
  const label = credentials.codingPlan.accountName?.trim()
  const suffix = credentials.origin === 'adopt' ? '（来自 ZCode 客户端）' : '账号 ' + position
  return (label === undefined || label === '' ? PROVIDER_NAME + ' · ' + credentials.codingPlan.region : label) + ' · ' + suffix
}

function projectAccount(input: {
  id: string
  alias: string
  credentials: GlmCodingPlanCredentials
  addedAt: number
  isPrimary: boolean
}): GlmCodingPlanPoolAccount {
  const { credentials } = input
  const account: GlmCodingPlanPoolAccount = {
    id: input.id,
    alias: input.alias,
    credentials,
    addedAt: input.addedAt,
    isPrimary: input.isPrimary,
    region: credentials.codingPlan.region,
    origin: credentials.origin,
  }
  if (credentials.codingPlan.organizationId !== '') {
    account.organizationId = credentials.codingPlan.organizationId
  }
  const accountName = credentials.codingPlan.accountName?.trim()
  if (accountName !== undefined && accountName !== '') account.accountName = accountName
  const email = credentials.email?.trim()
  if (email !== undefined && email !== '') account.email = email
  return account
}

export function parseGlmCodingPlanPoolData(value: unknown): PoolData<GlmCodingPlanPoolAccount> {
  const fieldError = (key: string) => 'GLM 号池账号字段无效：' + key
  return parseRegionalPoolData(value, {
    invalidPayloadError: () => 'GLM 号池载荷无效',
    parseCredentials: parseStoredCredentials,
    defaultAlias: defaultAliasFor,
    projectAccount,
    allowEmptyAlias: true,
    hydrateAccount: (account, item) => {
      // Stored display facts win over re-derived values from credentials.
      const organizationId = optionalPoolString(item, 'organizationId', fieldError)
      if (organizationId !== undefined) account.organizationId = organizationId
      const accountName = optionalPoolString(item, 'accountName', fieldError)
      if (accountName !== undefined) account.accountName = accountName
      const email = optionalPoolString(item, 'email', fieldError)
      if (email !== undefined) account.email = email
    },
  })
}

export function glmCodingPlanPoolQuota(
  snapshot: GlmQuotaSnapshotDto | null | undefined,
): PoolAccountQuotaDto | undefined {
  return windowedPoolQuota(snapshot, QUOTA_WINDOW_MINUTES)
}

/** Strip adopt discriminator fields when merging managed credentials onto an existing row. */
function preferManagedCredentials(
  _existing: GlmCodingPlanCredentials,
  incoming: GlmCodingPlanCredentials,
): GlmCodingPlanCredentials {
  const { adopted, source, sourcePath, ...rest } = incoming
  void adopted
  void source
  void sourcePath
  return rest
}

export interface GlmCodingPlanAccountPoolOptions extends RegionalAccountPoolOptions<GlmCodingPlanPoolAccount> {
  store?: GlmCodingPlanCredentialStore
}

/** Explicit rejection when asked to refresh a read-only ZCode adopt snapshot. */
export class GlmAdoptedCredentialRefreshError extends Error {
  constructor() {
    super(
      '这个 GLM 账号是从本机 ZCode 客户端捡回来的登录态拷贝，不能刷新。'
      + '请在 ZCode 客户端重新登录后重试 adopt，或改用浏览器登录本线路。',
    )
    this.name = 'GlmAdoptedCredentialRefreshError'
  }
}

export class GlmCodingPlanAccountPool extends RegionalAccountPool<
  GlmCodingPlanCredentials,
  GlmRegion,
  GlmCodingPlanPoolAccount,
  GlmCodingPlanAccountSummary
> {
  // Explicit field instead of parameter property for Node type-stripping compatibility.
  private readonly store: GlmCodingPlanCredentialStore

  constructor(options: GlmCodingPlanAccountPoolOptions = {}) {
    const store = options.store ?? new GlmCodingPlanCredentialStore()
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: glmCodingPlanPoolPath(),
      keychainService: 'dsh-glm-coding-plan-pool',
      parsePoolData: parseGlmCodingPlanPoolData,
      dedupeKey: glmCodingPlanPoolIdentity,
      defaultAlias: defaultAliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary, existing }) => projectAccount({
        id,
        alias,
        credentials: existing === undefined || !isAdoptedCredential(existing.credentials)
          ? credentials
          : preferManagedCredentials(existing.credentials, credentials),
        addedAt,
        isPrimary,
      }),
      // Diagnostic only (null in CN); upstream rejection decides when to re-exchange.
      expiresAt: (credentials) => credentials.codingPlan.bizTokenExpiresAt ?? undefined,
      needsRefresh: () => false,
      refresh: async (credentials, fetchFn) => {
        if (isAdoptedCredential(credentials)) throw new GlmAdoptedCredentialRefreshError()
        const plan = await exchangeForCodingPlanKey(credentials.accessToken, credentials.codingPlan.region, { fetchFn })
        return { ...credentials, codingPlan: plan }
      },
      refreshFailureStatus: () => undefined,
      legacyAccount: async () => {
        const stored = await store.read()
        if (stored === null) return null
        return projectAccount({
          id: 'acc_primary',
          alias: defaultAliasFor(stored, 1),
          credentials: stored,
          addedAt: Date.now(),
          isPrimary: true,
        })
      },
      mirrorPrimary: async (credentials) => {
        if (credentials === null) {
          await store.delete()
          return
        }
        await store.write(credentials)
      },
      extendSummary: (account, base) => {
        const adopted = isAdoptedCredential(account.credentials)
        const email = account.email ?? account.credentials.email ?? undefined
        return {
          ...base,
          region: account.region,
          organizationId: account.organizationId ?? account.credentials.codingPlan.organizationId,
          ...(account.accountName === undefined ? {} : { accountName: account.accountName }),
          ...(email === undefined ? {} : { email }),
          ...(adopted ? { adopted: true } : {}),
          // Read-only ZCode snapshots cannot be deleted from inside this plugin.
          removable: !adopted,
          ...withOptionalQuota(glmCodingPlanPoolQuota(getCachedQuotaFor(account.id))),
        }
      },
      emptyMessage: '还没有登录 ' + PROVIDER_NAME + ' 账号。请在设置页点击登录，或先在 ZCode 客户端登录后使用 adopt。',
    }, options)
    this.store = store
  }

  async addAdoptedCredential(adopted: GlmAdoptedCredential, alias?: string): Promise<GlmCodingPlanPoolAccount> {
    return this.addAccount(credentialsFromAdopt(adopted), alias)
  }

  /** Reject deleting ZCode adopt rows because they mirror an external client's session file. */
  protected override deleteAccountFromPool(data: PoolData<GlmCodingPlanPoolAccount>, accountId: string): void {
    const target = data.accounts.find((account) => account.id === accountId)
    if (target !== undefined && isAdoptedCredential(target.credentials)) {
      throw new Error(
        '该账号来自本机 ZCode 客户端（~/.zcode 的登录态），本插件只能读取，不能删除。'
        + '请在 ZCode 客户端退出登录，或改用浏览器登录本线路。',
      )
    }
    super.deleteAccountFromPool(data, accountId)
  }

  async getQuotaReadTarget(fetchFn: typeof fetch = fetch): Promise<{
    accountId: string
    credentials: GlmCodingPlanCredentials
  }> {
    const { target, credentials } = await this.resolveQuotaReadTarget(
      fetchFn,
      () => PROVIDER_NAME + ' 号池中没有账号。',
    )
    return { accountId: target.id, credentials }
  }

  mirrorStore(): GlmCodingPlanCredentialStore {
    return this.store
  }
}

export interface GlmCodingPlanPoolStatus extends RegionalPoolStatus<GlmCodingPlanAccountSummary> {}

export function glmCodingPlanPoolStatus(
  pool: GlmCodingPlanAccountPool | undefined,
): Promise<GlmCodingPlanPoolStatus> {
  return readRegionalPoolStatus(pool)
}
