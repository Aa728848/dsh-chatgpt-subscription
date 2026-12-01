import path from 'node:path'
import { createHash } from 'node:crypto'
import { dshHomeDir } from '../../common/home.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import { t } from '../../common/i18n/index.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { CopilotAccountSummaryDto } from '../../../shared/copilot-contracts.ts'
import { copilotQuotaUsedPercent } from './session-token.ts'
import { parseCopilotCredentials } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, type CopilotCredentials, type CopilotQuotaSnapshotDto } from './types.ts'

/** One pooled Copilot account: the GitHub credential plus what was read about it. */
export interface CopilotPoolAccount extends PoolAccountShape<CopilotCredentials> {
  planLabel?: string
  /** The newest `quota_snapshots` read for THIS account, as the wire stated them. */
  quota?: CopilotQuotaSnapshotDto[]
  quotaFetchedAt?: number
}

export function copilotPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'copilot-pool.json')
}

/**
 * Identity two credentials share when they are the same GitHub account.
 *
 * Not the token: a second device-flow sign-in for the same login gets a
 * different `ghu_` value and must update the existing row, not add a duplicate.
 */
export function copilotAccountKey(credentials: CopilotCredentials): string {
  return 'gh:' + credentials.host.toLowerCase() + ':' + credentials.login.toLowerCase()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defaultAlias(login: string, position: number): string {
  return login !== '' ? login : 'GitHub Copilot #' + position
}

function snapshotOf(value: unknown): CopilotQuotaSnapshotDto | null {
  if (!isRecord(value)) return null
  const key = typeof value.key === 'string' ? value.key : ''
  if (key === '') return null
  const number = (raw: unknown): number | null => typeof raw === 'number' && Number.isFinite(raw) ? raw : null
  return {
    key,
    unlimited: value.unlimited === true,
    hasQuota: value.hasQuota !== false,
    remaining: number(value.remaining),
    entitlement: number(value.entitlement),
    percentRemaining: number(value.percentRemaining),
    resetsAt: number(value.resetsAt),
  }
}

export function parseCopilotPoolData(value: unknown): PoolData<CopilotPoolAccount> {
  if (!isRecord(value)) throw new Error('Copilot pool payload is invalid')
  const accounts: CopilotPoolAccount[] = []
  for (const raw of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue
    let credentials: CopilotCredentials
    try { credentials = parseCopilotCredentials(raw.credentials) } catch { continue }
    const account: CopilotPoolAccount = {
      id: raw.id,
      alias: typeof raw.alias === 'string' && raw.alias !== '' ? raw.alias : defaultAlias(credentials.login, accounts.length + 1),
      credentials,
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : Date.now(),
      isPrimary: raw.isPrimary === true,
    }
    if (typeof raw.planLabel === 'string' && raw.planLabel !== '') account.planLabel = raw.planLabel
    if (Array.isArray(raw.quota)) {
      const snapshots = raw.quota.map(snapshotOf).filter((entry): entry is CopilotQuotaSnapshotDto => entry !== null)
      if (snapshots.length > 0) account.quota = snapshots
    }
    if (typeof raw.quotaFetchedAt === 'number') account.quotaFetchedAt = raw.quotaFetchedAt
    if (typeof raw.lastUsedAt === 'number') account.lastUsedAt = raw.lastUsedAt
    if (typeof raw.cooldownUntil === 'number') account.cooldownUntil = raw.cooldownUntil
    if (typeof raw.cooldownReason === 'string') account.cooldownReason = raw.cooldownReason
    if (raw.authStatus === 'expired' || raw.authStatus === 'invalid') account.authStatus = raw.authStatus
    if (typeof raw.authFailedReason === 'string') account.authFailedReason = raw.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<CopilotPoolAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

/**
 * Quota as the shared account card draws it.
 *
 * Copilot publishes no window LENGTH, only a reset instant, so the duration is
 * left absent rather than guessed: a bar that names the wrong window length is
 * worse than a bar that names none.
 */
export function copilotAccountQuota(account: CopilotPoolAccount): CopilotAccountSummaryDto['quota'] {
  const snapshots = account.quota
  if (snapshots === undefined || snapshots.length === 0) return undefined
  const fetchedAt = account.quotaFetchedAt ?? Date.now()
  const windows = snapshots
    .map(snapshot => ({ snapshot, used: copilotQuotaUsedPercent(snapshot) }))
    .filter((entry): entry is { snapshot: CopilotQuotaSnapshotDto; used: number } => entry.used !== null)
    .map(entry => quotaWindow(entry.snapshot.key, entry.used, {
      windowDurationMins: null,
      resetsAt: entry.snapshot.resetsAt ?? undefined,
    }))
  if (windows.length === 0) return undefined
  return poolQuota(fetchedAt, windows)
}

export interface CopilotAccountPoolOptions {
  backend?: CredentialStore<PoolData<CopilotPoolAccount>>
  maxAccounts?: number
  preferAccountId?: () => string | null
}

export class CopilotAccountPool extends AccountPoolCore<CopilotCredentials, CopilotPoolAccount, CopilotAccountSummaryDto> {
  constructor(options: CopilotAccountPoolOptions = {}) {
    const hooks: AccountPoolHooks<CopilotCredentials, CopilotPoolAccount, CopilotAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: copilotPoolPath(),
      keychainService: 'dsh-copilot-pool',
      parsePoolData: parseCopilotPoolData,
      dedupeKey: copilotAccountKey,
      accountId: copilotAccountKey,
      defaultAlias: (credentials, position) => defaultAlias(credentials.login, position),
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id,
        alias,
        credentials,
        addedAt,
        isPrimary,
        ...(credentials.planLabel === '' ? {} : { planLabel: credentials.planLabel }),
      }),
      // A GitHub token does not expire on a clock: it lasts until it is revoked,
      // so there is no refresh hook. A 401 from the inference endpoint marks the
      // account expired and asks for a new sign-in instead of silently retrying.
      refreshFailureStatus: () => undefined,
      authRejectedReason: (credentials) => credentials.githubToken === '' ? 'the GitHub token is empty' : undefined,
      extendSummary: (account, base) => {
        const quota = copilotAccountQuota(account)
        return {
          ...base,
          authKind: 'oauth' as const,
          login: account.credentials.login,
          ...(account.planLabel === undefined || account.planLabel === '' ? {} : { copilotPlan: account.planLabel }),
          ...(quota === undefined ? {} : { quota }),
          ...(base.planLabel === undefined && account.planLabel !== undefined ? { planLabel: account.planLabel } : {}),
        }
      },
      emptyMessage: t('copilot.notSignedIn'),
      allAuthFailedMessage: (count) => count === 1
        ? t('copilot.authFailedOne')
        : t('copilot.authFailedAll', { count }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
      ...(options.preferAccountId === undefined ? {} : { preferAccountId: options.preferAccountId }),
    }
    super(hooks)
  }

  /** Remember the plan, SKU and quota a fresh entitlement read produced. */
  async recordFacts(accountId: string, planLabel: string, quota: CopilotQuotaSnapshotDto[] | undefined): Promise<void> {
    await this.updatePool(data => {
      const account = data.accounts.find(entry => entry.id === accountId)
      if (account === undefined) return
      if (planLabel !== '') account.planLabel = planLabel
      if (quota !== undefined) {
        account.quota = quota
        account.quotaFetchedAt = Date.now()
      }
    }).catch(() => undefined)
  }

  async strategy(): Promise<AccountRotationStrategy> { return (await this.read()).rotationStrategy }
}
