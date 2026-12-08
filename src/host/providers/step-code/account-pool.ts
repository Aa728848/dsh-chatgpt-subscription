import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import {
  stepCodeRegionOf as regionOf,
  type StepCodeAccountSummaryDto,
  type StepCodeProfile,
  type StepCodeQuotaSnapshotDto,
  type StepCodeRegion,
  type StepCodeStatusDto,
} from '../../../shared/step-code-contracts.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import { t } from '../../common/i18n/index.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  RegionalAccountPool,
  hashFallbackIdentity,
  optionalPoolString,
  parseRegionalPoolData,
  poolStoragePath,
  readRegionalPoolStatus,
  readRegionalPoolStatusSlice,
  windowedPoolQuota,
  withOptionalQuota,
  type RegionalAccountPoolOptions,
  type RegionalPoolStatus,
} from '../_shared/regional-account-pool.ts'
import { getCachedStepQuotaFor } from './client.ts'
import {
  STEP_CODE_CREDENTIAL_NOT_REFRESHABLE,
  type StepCodeStoredCredential,
} from './oauth.ts'
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_WINDOW_MINUTES,
  STATIC_EXPIRES_AT,
  STATIC_REFRESH_TOKEN,
  UID_MAX_LENGTH,
  UID_PATTERN,
  normalizeProfile,
} from './types.ts'

/** Pooled Step Code credential with optional adopt provenance markers. */
export interface StepCodeCredentials extends StepCodeStoredCredential {
  adopted?: true
  sourcePath?: string
}

/** One pooled Step Code account row with its full credential and non-secret display index. */
export interface StepCodePoolAccount extends PoolAccountShape<StepCodeCredentials> {
  region: StepCodeRegion
  source: StepCodeCredentialSource
  accountName?: string
}

export type StepCodeCredentialSource = 'browser' | 'apiKey' | 'adopt'

export type StepCodeAccountSummary = StepCodeAccountSummaryDto

export function stepCodePoolPath(): string {
  return poolStoragePath('step-code-pool.json')
}

export const STEP_CODE_POOL_KEYCHAIN_SERVICE = 'dsh-step-code-pool'

/** Deduplicate by non-secret `profile:uid` so re-issued API keys update the same row. */
export function stepCodePoolIdentity(credentials: StepCodeCredentials): string | undefined {
  const uid = (credentials.uid ?? '').trim()
  if (uid !== '') return `${credentials.profile}:${uid}`
  return hashFallbackIdentity(credentials.profile, 'key', credentials.access)
}

function defaultAliasFor(credentials: StepCodeCredentials, position: number): string {
  const uid = (credentials.uid ?? '').trim()
  const suffix = credentials.adopted === true ? '（来自 stepcode 客户端）' : '账号 ' + position
  return (uid === '' ? PROVIDER_NAME + ' · ' + regionOf(credentials.profile) : uid) + ' · ' + suffix
}

function projectAccount(input: {
  id: string
  alias: string
  credentials: StepCodeCredentials
  addedAt: number
  isPrimary: boolean
}): StepCodePoolAccount {
  return {
    id: input.id,
    alias: input.alias,
    credentials: input.credentials,
    addedAt: input.addedAt,
    isPrimary: input.isPrimary,
    region: regionOf(input.credentials.profile),
    source: input.credentials.adopted === true ? 'adopt' : 'browser',
  }
}

/** Validate and normalize one static Step Code credential before pooling or routing. */
export function parseStepCodeCredentials(value: unknown): StepCodeCredentials {
  if (!isRecord(value)) throw new Error(t('sc.poolCredentialInvalid', { provider: PROVIDER_NAME }))
  const access = typeof value.access === 'string' ? value.access.trim() : ''
  if (access === '') throw new Error(t('sc.poolCredentialNoAccess', { provider: PROVIDER_NAME }))
  const profile = normalizeProfile(value.profile)
  if (profile === undefined) throw new Error(t('sc.poolCredentialProfileInvalid', { provider: PROVIDER_NAME }))
  const uidRaw = typeof value.uid === 'string' ? value.uid.trim() : ''
  const uid = uidRaw.length > UID_MAX_LENGTH || !UID_PATTERN.test(uidRaw) ? '' : uidRaw
  return {
    type: 'oauth',
    access,
    refresh: STATIC_REFRESH_TOKEN,
    expires: STATIC_EXPIRES_AT,
    profile,
    ...(uid === '' ? {} : { uid }),
    ...(value.adopted === true ? { adopted: true as const } : {}),
    ...(typeof value.sourcePath === 'string' && value.sourcePath !== '' ? { sourcePath: value.sourcePath } : {}),
  }
}

export function parseStepCodePoolData(value: unknown): PoolData<StepCodePoolAccount> {
  return parseRegionalPoolData(value, {
    invalidPayloadError: () => t('sc.poolPayloadInvalid', { provider: PROVIDER_NAME }),
    parseCredentials: parseStepCodeCredentials,
    defaultAlias: defaultAliasFor,
    projectAccount,
    hydrateAccount: (account, item) => {
      const accountName = optionalPoolString(
        item,
        'accountName',
        (key) => t('sc.poolAccountFieldInvalid', { provider: PROVIDER_NAME, key }),
      )
      if (accountName !== undefined && accountName !== '') account.accountName = accountName
    },
  })
}

export function stepCodePoolQuota(
  snapshot: StepCodeQuotaSnapshotDto | null | undefined,
): PoolAccountQuotaDto | undefined {
  return windowedPoolQuota(snapshot, QUOTA_WINDOW_MINUTES)
}

export interface StepCodeAccountPoolOptions extends RegionalAccountPoolOptions<StepCodePoolAccount> {}

export class StepCodeCredentialRefreshError extends Error {
  constructor() {
    super(STEP_CODE_CREDENTIAL_NOT_REFRESHABLE)
    this.name = 'StepCodeCredentialRefreshError'
  }
}

/** Step Code pool for static non-expiring credentials; `refresh` always rejects explicitly. */
export class StepCodeAccountPool extends RegionalAccountPool<
  StepCodeCredentials,
  StepCodeRegion,
  StepCodePoolAccount,
  StepCodeAccountSummary
> {
  constructor(options: StepCodeAccountPoolOptions = {}) {
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: stepCodePoolPath(),
      keychainService: STEP_CODE_POOL_KEYCHAIN_SERVICE,
      parsePoolData: parseStepCodePoolData,
      dedupeKey: stepCodePoolIdentity,
      defaultAlias: defaultAliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => projectAccount({
        id,
        alias,
        credentials,
        addedAt,
        isPrimary,
      }),
      // Intentionally omit expiresAt/needsRefresh so MAX_SAFE_INTEGER never surfaces as an expiry;
      // refresh always throws because static keys can only be replaced by re-authorizing.
      refresh: async () => { throw new StepCodeCredentialRefreshError() },
      refreshFailureStatus: () => undefined,
      extendSummary: (account, base) => {
        const { uid } = account.credentials
        return {
          ...base,
          profile: account.credentials.profile,
          region: account.region,
          ...(uid === undefined ? {} : { accountName: uid }),
          ...(account.accountName === undefined ? {} : { accountName: account.accountName }),
          ...withOptionalQuota(stepCodePoolQuota(getCachedStepQuotaFor(account.id))),
        }
      },
      emptyMessage: '还没有登录 ' + PROVIDER_NAME
        + ' 账号。请在设置页点击登录、在 stepcode 客户端登录后使用导入，或粘贴一个 Platform API Key。',
    }, options)
  }

  async addAdoptedCredential(
    adopted: { readonly credentials: StepCodeStoredCredential; readonly sourcePath?: string },
    alias?: string,
  ): Promise<StepCodePoolAccount> {
    const credentials: StepCodeCredentials = {
      ...adopted.credentials,
      adopted: true,
      ...(adopted.sourcePath === undefined ? {} : { sourcePath: adopted.sourcePath }),
    }
    return this.addAccount(credentials, alias)
  }

  async addApiKeyCredential(
    credentials: StepCodeStoredCredential,
    alias?: string,
  ): Promise<StepCodePoolAccount> {
    return this.addAccount(credentials, alias)
  }

  async getQuotaReadTarget(fetchFn: typeof fetch = fetch): Promise<{
    accountId: string
    profile: StepCodeProfile
    region: StepCodeRegion
    credentials: StepCodeCredentials
  }> {
    const { target, credentials } = await this.resolveQuotaReadTarget(
      fetchFn,
      () => t('sc.poolEmpty', { provider: PROVIDER_NAME }),
    )
    return {
      accountId: target.id,
      profile: target.credentials.profile,
      region: target.region,
      credentials,
    }
  }
}

export interface StepCodePoolStatus extends RegionalPoolStatus<StepCodeAccountSummary> {}

export function stepCodePoolStatus(pool: StepCodeAccountPool | undefined): Promise<StepCodePoolStatus> {
  return readRegionalPoolStatus(pool)
}

export function stepCodePoolStatusSlice(
  pool: StepCodeAccountPool | undefined,
): Promise<Pick<StepCodeStatusDto, 'accounts' | 'rotationStrategy' | 'activeAccountId'>> {
  return readRegionalPoolStatusSlice(pool)
}
