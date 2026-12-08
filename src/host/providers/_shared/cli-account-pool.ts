/**
 * Shared strict pool-document parser, labeled quota mapper, and single-file mirror
 * helpers for CLI-backed account pools (`command-code` and `kimi-code`).
 */
import type {
  PoolAccountQuotaDto,
  PoolAccountSummaryDto,
} from '../../../shared/account-pool-contracts.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { optionalPoolString } from './regional-account-pool.ts'

export function labeledPoolQuota(
  snapshot: {
    fetchedAt: number
    windows: readonly {
      label: string
      usedPercent: number | null
      windowDurationMins?: number | null
      resetsAt?: number | null
    }[]
  } | null | undefined,
): PoolAccountQuotaDto | undefined {
  if (snapshot === null || snapshot === undefined) return undefined
  return poolQuota(snapshot.fetchedAt, snapshot.windows.map((window) => quotaWindow(
    window.label,
    window.usedPercent,
    { windowDurationMins: window.windowDurationMins, resetsAt: window.resetsAt },
  )))
}

export function pickDefinedFields<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Partial<Pick<T, K>> {
  const result: Partial<Pick<T, K>> = {}
  for (const key of keys) {
    if (source[key] !== undefined) result[key] = source[key]
  }
  return result
}

/**
 * Validate and normalize a pool document strictly: unparseable row credentials
 * throw immediately instead of being dropped silently.
 */
export function parseStrictPoolData<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TField extends keyof TAccount,
>(
  value: unknown,
  config: {
    label: string
    parseCredentials: (raw: unknown) => TCredentials
    fallbackAlias: (credentials: TCredentials) => string
    stringFields: readonly TField[]
    hydrate?: (account: TAccount, raw: Record<string, unknown>, credentials: TCredentials) => void
  },
): PoolData<TAccount> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${config.label} pool payload is invalid`)
  }
  const record = value as Record<string, unknown>
  const fieldError = () => `${config.label} pool account field is invalid`
  const accounts: TAccount[] = []
  for (const item of Array.isArray(record.accounts) ? record.accounts : []) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string') continue
    const credentials = config.parseCredentials(raw.credentials)
    const account = {
      id: raw.id,
      alias: typeof raw.alias === 'string' ? raw.alias : config.fallbackAlias(credentials),
      credentials,
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : Date.now(),
      isPrimary: raw.isPrimary === true,
    } as TAccount
    for (const key of config.stringFields) {
      const parsed = optionalPoolString(raw, String(key), fieldError)
      if (parsed !== undefined) account[key] = parsed as TAccount[TField]
    }
    config.hydrate?.(account, raw, credentials)
    if (typeof raw.lastUsedAt === 'number') account.lastUsedAt = raw.lastUsedAt
    if (typeof raw.cooldownUntil === 'number') account.cooldownUntil = raw.cooldownUntil
    if (typeof raw.cooldownReason === 'string') account.cooldownReason = raw.cooldownReason
    if (raw.authStatus === 'expired' || raw.authStatus === 'invalid') account.authStatus = raw.authStatus
    if (typeof raw.authFailedReason === 'string') account.authFailedReason = raw.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<TAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(record.rotationStrategy),
    accounts,
  }
  if (typeof record.activeAccountId === 'string') result.activeAccountId = record.activeAccountId
  return result
}

export interface CredentialMirrorStore<TCredentials> {
  read(): Promise<TCredentials | null>
  write(credentials: TCredentials): Promise<void>
  delete(): Promise<void>
}

export interface CliAccountPoolOptions<TStore, TAccount> {
  /** Pre-pool credential file the pool mirrors its primary account into. */
  store?: TStore
  /** Test seam; production builds the platform backend from the pool path. */
  backend?: CredentialStore<PoolData<TAccount>>
  /** Accounts this pool accepts; defaults to the core's limit. */
  maxAccounts?: number
}

export type CliPoolHooks<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TSummary extends PoolAccountSummaryDto,
> = Omit<
  AccountPoolHooks<TCredentials, TAccount, TSummary>,
  'legacyAccount' | 'mirrorPrimary' | 'backend' | 'maxAccounts'
> & {
  legacyAlias: (credentials: TCredentials) => string
  projectFields: (credentials: TCredentials) => Partial<TAccount>
}

/** Account pool base that projects and mirrors the pre-pool single-credential file. */
export class CliMirroredAccountPool<
  TCredentials,
  TAccount extends PoolAccountShape<TCredentials>,
  TSummary extends PoolAccountSummaryDto,
  TStore extends CredentialMirrorStore<TCredentials>,
> extends AccountPoolCore<TCredentials, TAccount, TSummary> {
  private readonly store: TStore

  constructor(
    store: TStore,
    hooks: CliPoolHooks<TCredentials, TAccount, TSummary>,
    options: CliAccountPoolOptions<TStore, TAccount>,
  ) {
    const { legacyAlias, projectFields, ...coreHooks } = hooks
    super({
      ...coreHooks,
      legacyAccount: async () => {
        const stored = await store.read()
        if (stored === null) return null
        return {
          id: 'acc_primary',
          alias: legacyAlias(stored),
          credentials: stored,
          addedAt: Date.now(),
          isPrimary: true,
          ...projectFields(stored),
        } as TAccount
      },
      mirrorPrimary: async (credentials) => {
        if (credentials === null) return void await store.delete()
        await store.write(credentials)
      },
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    })
    this.store = store
  }

  /** The pre-pool credential file this pool mirrors its primary account into. */
  mirrorStore(): TStore {
    return this.store
  }
}
