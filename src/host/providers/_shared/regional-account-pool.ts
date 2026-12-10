/**
 * Shared parser, base pool class, windowed quota mapper, and status-slice readers
 * for region-scoped multi-account pools (`qoder`, `step-code`, `glm-coding-plan`).
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import type {
  AccountRotationStrategy,
  PoolAccountQuotaDto,
  PoolAccountSummaryDto,
} from '../../../shared/account-pool-contracts.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type AccountSelectionHint,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'

export function poolStoragePath(fileName: string): string {
  return path.join(dshHomeDir(), 'storages', fileName)
}

/** Deterministic non-secret fallback identity when an upstream uid is unavailable. */
export function hashFallbackIdentity(scope: string, kind: string, secret: string): string | undefined {
  const trimmed = secret.trim()
  if (trimmed === '') return undefined
  return `${scope}:${kind}:${createHash('sha256').update(trimmed).digest('hex').slice(0, 16)}`
}

export function optionalPoolString(
  record: Record<string, unknown>,
  key: string,
  invalidError: (key: string) => string,
): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(invalidError(key))
  return value
}

export function withOptionalQuota(
  quota: PoolAccountQuotaDto | undefined,
): { quota?: PoolAccountQuotaDto } {
  return quota === undefined ? {} : { quota }
}

/** Map duration-keyed quota snapshots to card windows without shipping display labels from host. */
export function windowedPoolQuota<TKey extends string>(
  snapshot: {
    fetchedAt: number
    windows: readonly { key: TKey; usedPercent: number | null; resetsAt: number | null }[]
  } | null | undefined,
  windowMinutes: Readonly<Record<TKey, number>>,
): PoolAccountQuotaDto | undefined {
  if (snapshot === null || snapshot === undefined) return undefined
  const windows = snapshot.windows.map((window) => quotaWindow(
    '',
    window.usedPercent,
    { windowDurationMins: windowMinutes[window.key], resetsAt: window.resetsAt },
  ))
  return poolQuota(snapshot.fetchedAt, windows)
}

/**
 * Validate and normalize a persisted pool document.
 *
 * Rows with unparseable credentials are dropped individually so one corrupted
 * row never wipes the rest of the pool; `hydrateAccount` still runs outside the
 * credential catch so malformed non-credential fields surface identically.
 */
export function parseRegionalPoolData<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
>(
  value: unknown,
  config: {
    invalidPayloadError: () => string
    parseCredentials: (raw: unknown) => TCredentials
    defaultAlias: (credentials: TCredentials, position: number) => string
    projectAccount: (input: {
      id: string
      alias: string
      credentials: TCredentials
      addedAt: number
      isPrimary: boolean
    }) => TAccount
    allowEmptyAlias?: boolean
    hydrateAccount?: (account: TAccount, item: Record<string, unknown>) => void
  },
): PoolData<TAccount> {
  if (!isRecord(value)) throw new Error(config.invalidPayloadError())
  const accounts: TAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    let credentials: TCredentials
    try {
      credentials = config.parseCredentials(item.credentials)
    } catch {
      continue
    }
    const hasAlias = typeof item.alias === 'string' && (config.allowEmptyAlias === true || item.alias !== '')
    const account = config.projectAccount({
      id: item.id,
      alias: hasAlias ? (item.alias as string) : config.defaultAlias(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now(),
      isPrimary: item.isPrimary === true,
    })
    config.hydrateAccount?.(account, item)
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') {
      account.authStatus = item.authStatus
    }
    if (typeof item.authFailedReason === 'string') account.authFailedReason = item.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<TAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

export interface RegionalAccountPoolOptions<TAccount> {
  backend?: CredentialStore<PoolData<TAccount>>
  maxAccounts?: number
  /** Pinned account id from settings; core yields to rotation when it is cooling down. */
  preferAccountId?: () => string | null
}

export type RegionalPoolHooks<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TSummary extends PoolAccountSummaryDto,
> = Omit<
  AccountPoolHooks<TCredentials, TAccount, TSummary>,
  'allUnavailableMessage' | 'allAuthFailedMessage' | 'backend' | 'maxAccounts' | 'preferAccountId'
> & Partial<Pick<AccountPoolHooks<TCredentials, TAccount, TSummary>, 'allUnavailableMessage' | 'allAuthFailedMessage'>>

export class RegionalAccountPool<
  TCredentials,
  TRegion extends string,
  TAccount extends PoolAccountShape<TCredentials> & { region: TRegion },
  TSummary extends PoolAccountSummaryDto,
> extends AccountPoolCore<TCredentials, TAccount, TSummary> {
  constructor(
    hooks: RegionalPoolHooks<TCredentials, TAccount, TSummary>,
    options: RegionalAccountPoolOptions<TAccount> = {},
  ) {
    const { displayName } = hooks
    super({
      ...hooks,
      allUnavailableMessage: hooks.allUnavailableMessage ?? ((count, waitMinutes) =>
        '全部 ' + count + ' 个 ' + displayName
        + ' 账号都处于配额限制或冷却中（429）。'
        + (waitMinutes === null ? '目前没有处于冷却中的账号。' : '最短预计在 ' + waitMinutes + ' 分钟后解除。')),
      allAuthFailedMessage: hooks.allAuthFailedMessage ?? ((count) =>
        '全部 ' + count + ' 个 ' + displayName + ' 账号都需要重新登录。'),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
      ...(options.preferAccountId === undefined ? {} : { preferAccountId: options.preferAccountId }),
    })
  }

  /** Adapter entry point for obtaining the next available account while skipping already-tried ids. */
  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    selection?: AccountSelectionHint,
  ): Promise<{ account: TAccount; credentials: TCredentials }> {
    return this.getEffectiveAccount(excludeIds, fetchFn, false, undefined, selection)
  }

  /** Account ids belonging to `regions` (used as soft affinity by the caller; core still skips cooling rows). */
  async accountIdsInRegions(regions: readonly TRegion[]): Promise<string[]> {
    if (regions.length === 0) return []
    const wanted = new Set(regions)
    const data = await this.read()
    return data.accounts.filter((account) => wanted.has(account.region)).map((account) => account.id)
  }

  /**
   * Prefer accounts of `regions` while selecting, using the same pool snapshot for the preference
   * and the selection. A caller that already knows the model is region-scoped should use this
   * instead of `accountIdsInRegions` followed by `getEffectiveCredential`, which reads the store
   * twice for one request.
   */
  async getEffectiveCredentialForRegions(
    regions: readonly TRegion[],
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    selection?: AccountSelectionHint,
  ): Promise<{ account: TAccount; credentials: TCredentials }> {
    if (regions.length === 0) return this.getEffectiveCredential(excludeIds, fetchFn, selection)
    const data = await this.read()
    const wanted = new Set(regions)
    const regionIds = data.accounts.filter((account) => wanted.has(account.region)).map((account) => account.id)
    const preferred = [...new Set([...regionIds, ...(selection?.preferAccountIds ?? [])])]
    return this.getEffectiveAccount(
      excludeIds,
      fetchFn,
      false,
      undefined,
      preferred.length === 0 ? selection : { preferAccountIds: preferred },
      data,
    )
  }

  /** Pick active -> primary -> first account and load a fresh credential for quota attribution. */
  protected async resolveQuotaReadTarget(
    fetchFn: typeof fetch,
    emptyError: () => string,
  ): Promise<{ target: TAccount; credentials: TCredentials }> {
    const data = await this.read()
    const target = data.accounts.find((account) => account.id === data.activeAccountId)
      ?? data.accounts.find((account) => account.isPrimary)
      ?? data.accounts[0]
    if (target === undefined) {
      // Trigger the core empty-pool error first so callers see the same message as other entry points.
      await this.getFreshCredential(undefined, fetchFn)
      throw new Error(emptyError())
    }
    return {
      target,
      credentials: await this.getFreshCredential(target.id, fetchFn),
    }
  }
}

export interface RegionalPoolStatus<TSummary> {
  accounts: TSummary[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolInstalled: boolean
}

/** Read pool state defensively so an unreadable pool never prevents rendering the settings card. */
export async function readRegionalPoolStatus<TSummary>(
  pool: {
    read(): Promise<{ activeAccountId?: string; rotationStrategy: AccountRotationStrategy }>
    listAccounts(): Promise<TSummary[]>
  } | undefined,
): Promise<RegionalPoolStatus<TSummary>> {
  if (pool === undefined) {
    return { accounts: [], rotationStrategy: 'sequential', poolInstalled: false }
  }
  const data = await pool.read().catch(() => null)
  const accounts = await pool.listAccounts().catch(() => [])
  return {
    accounts,
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    poolInstalled: true,
  }
}

export async function readRegionalPoolStatusSlice<TSummary>(
  pool: {
    read(): Promise<{ activeAccountId?: string; rotationStrategy: AccountRotationStrategy }>
    listAccounts(): Promise<TSummary[]>
  } | undefined,
): Promise<{
  accounts: TSummary[]
  rotationStrategy: AccountRotationStrategy
  activeAccountId?: string
}> {
  const status = await readRegionalPoolStatus(pool)
  return {
    accounts: status.accounts,
    rotationStrategy: status.rotationStrategy,
    ...(status.activeAccountId === undefined ? {} : { activeAccountId: status.activeAccountId }),
  }
}
