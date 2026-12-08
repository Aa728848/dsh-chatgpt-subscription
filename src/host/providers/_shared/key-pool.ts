/**
 * Shared key-and-OAuth account pool base for Cline-family lines
 * (`cline-pass` and `opendesign`), keeping provider-specific refresh/summary hooks explicit.
 */
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type {
  AccountRotationStrategy,
  PoolAccountSummaryDto,
} from '../../../shared/account-pool-contracts.ts'

export interface ModelTrackingPoolAccount<TCredentials> extends PoolAccountShape<TCredentials> {
  lastModelId?: string
}

export interface MirrorCredentialStore<TCredentials> {
  read(): Promise<TCredentials | null>
  write(credentials: TCredentials): Promise<void>
  clear(): Promise<void>
}

export function poolStorageFile(filename: string): string {
  return path.join(dshHomeDir(), 'storages', filename)
}

export function parseModelTrackingPoolData<TCredentials>(
  value: unknown,
  label: string,
  parseCredentials: (raw: unknown) => TCredentials,
): PoolData<ModelTrackingPoolAccount<TCredentials>> {
  if (!isRecord(value)) throw new Error(`${label} pool payload is invalid`)
  const accounts: ModelTrackingPoolAccount<TCredentials>[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== 'string') continue
    const credentials = parseCredentials(raw.credentials)
    const account: ModelTrackingPoolAccount<TCredentials> = {
      id: raw.id,
      alias: typeof raw.alias === 'string' && raw.alias !== '' ? raw.alias : `${label} 账号`,
      credentials,
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : Date.now(),
      isPrimary: raw.isPrimary === true,
    }
    const lastModelId = raw.lastModelId
    if (lastModelId !== undefined && lastModelId !== null) {
      if (typeof lastModelId !== 'string') throw new Error(`${label} pool account field is invalid`)
      account.lastModelId = lastModelId
    }
    if (typeof raw.lastUsedAt === 'number') account.lastUsedAt = raw.lastUsedAt
    if (typeof raw.cooldownUntil === 'number') account.cooldownUntil = raw.cooldownUntil
    if (typeof raw.cooldownReason === 'string') account.cooldownReason = raw.cooldownReason
    if (raw.authStatus === 'expired' || raw.authStatus === 'invalid') account.authStatus = raw.authStatus
    if (typeof raw.authFailedReason === 'string') account.authFailedReason = raw.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<ModelTrackingPoolAccount<TCredentials>> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

export class ModelTrackingAccountPool<
  TCredentials extends { addedAt?: number },
  TSummary extends PoolAccountSummaryDto,
  TStore extends MirrorCredentialStore<TCredentials>,
> extends AccountPoolCore<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary> {
  private readonly store: TStore

  constructor(
    store: TStore,
    config: {
      providerId: string
      displayName: string
      label: string
      poolFile: string
      keychainService: string
      envVar: string
      apiKeyCredentials: (apiKey: string) => TCredentials
      parsePoolData: (value: unknown) => PoolData<ModelTrackingPoolAccount<TCredentials>>
      dedupeKey: (credentials: TCredentials) => string
      credentialsLabel: (credentials: TCredentials) => string | undefined
      extendSummary: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['extendSummary']
      expiresAt?: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['expiresAt']
      needsRefresh?: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['needsRefresh']
      refresh?: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['refresh']
      refreshFailureStatus?: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['refreshFailureStatus']
      authRejectedReason?: AccountPoolHooks<TCredentials, ModelTrackingPoolAccount<TCredentials>, TSummary>['authRejectedReason']
      backend?: CredentialStore<PoolData<ModelTrackingPoolAccount<TCredentials>>>
      maxAccounts?: number
    },
  ) {
    super({
      providerId: config.providerId,
      displayName: config.displayName,
      poolFile: config.poolFile,
      keychainService: config.keychainService,
      parsePoolData: config.parsePoolData,
      dedupeKey: config.dedupeKey,
      defaultAlias: (credentials, position) => config.credentialsLabel(credentials) ?? `${config.label} 账号 ${position}`,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({ id, alias, credentials, addedAt, isPrimary }),
      legacyAccount: async () => {
        // Keyring failures must not suppress ambient env API keys.
        const stored = await store.read().catch(() => null)
        const envVal = process.env[config.envVar]?.trim()
        const ambient = stored ?? (envVal ? config.apiKeyCredentials(envVal) : null)
        if (ambient === null) return null
        return {
          id: 'acc_primary',
          alias: config.credentialsLabel(ambient) ?? `${config.label} 账号 1`,
          credentials: ambient,
          addedAt: ambient.addedAt ?? Date.now(),
          isPrimary: true,
        }
      },
      mirrorPrimary: async (credentials) => {
        if (credentials === null) { await store.clear(); return }
        await store.write(credentials)
      },
      extendSummary: config.extendSummary,
      ...(config.expiresAt ? { expiresAt: config.expiresAt } : {}),
      ...(config.needsRefresh ? { needsRefresh: config.needsRefresh } : {}),
      ...(config.refresh ? { refresh: config.refresh } : {}),
      ...(config.refreshFailureStatus ? { refreshFailureStatus: config.refreshFailureStatus } : {}),
      ...(config.authRejectedReason ? { authRejectedReason: config.authRejectedReason } : {}),
      ...(config.backend === undefined ? {} : { backend: config.backend }),
      ...(config.maxAccounts === undefined ? {} : { maxAccounts: config.maxAccounts }),
    })
    this.store = store
  }

  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ account: ModelTrackingPoolAccount<TCredentials>; credentials: TCredentials }> {
    return this.getEffectiveAccount(excludeIds, fetchFn)
  }

  mirrorStore(): TStore {
    return this.store
  }

  async strategy(): Promise<AccountRotationStrategy> {
    return (await this.read().catch(() => null))?.rotationStrategy ?? 'sequential'
  }

  async recordModel(accountId: string, model: string): Promise<void> {
    await this.updatePool((data) => {
      const account = data.accounts.find((entry) => entry.id === accountId)
      if (account !== undefined) account.lastModelId = model
    }).catch(() => undefined)
  }
}
