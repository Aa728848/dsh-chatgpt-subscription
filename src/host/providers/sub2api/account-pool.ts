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
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  normalizeSub2ApiBaseUrl,
  type Sub2ApiAccountSummaryDto,
} from '../../../shared/sub2api-contracts.ts'
import {
  parseSub2ApiCredentials,
  sub2ApiCredentialFingerprint,
  sub2ApiEffectiveProtocol,
  type Sub2ApiPoolCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface Sub2ApiPoolAccount extends PoolAccountShape<Sub2ApiPoolCredentials> {}

export function sub2ApiPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'sub2api-pool.json')
}

export function sub2ApiAccountKey(credentials: Sub2ApiPoolCredentials): string {
  return sub2ApiCredentialFingerprint(credentials)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function aliasFor(credentials: Sub2ApiPoolCredentials, position: number): string {
  try {
    return new URL(credentials.baseUrl).host + ' · 账号 ' + position
  } catch {
    return 'Sub2API 账号 ' + position
  }
}

/** Parse the encrypted pool document; rows with an unusable deployment URL are dropped. */
export function parseSub2ApiPoolData(value: unknown): PoolData<Sub2ApiPoolAccount> {
  if (!isRecord(value)) throw new Error('Sub2API pool payload is invalid.')
  const accounts: Sub2ApiPoolAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '' || !isRecord(item.credentials)) continue
    const normalized = normalizeSub2ApiBaseUrl(item.credentials.baseUrl)
    if (!normalized.ok) continue
    let parsed
    try { parsed = parseSub2ApiCredentials(item.credentials) } catch { continue }
    const credentials: Sub2ApiPoolCredentials = { ...parsed, baseUrl: normalized.value }
    const account: Sub2ApiPoolAccount = {
      id: item.id,
      alias: typeof item.alias === 'string' && item.alias.trim() !== '' ? item.alias.trim() : aliasFor(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
      isPrimary: item.isPrimary === true,
    }
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') account.authStatus = item.authStatus
    if (typeof item.authFailedReason === 'string') account.authFailedReason = item.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<Sub2ApiPoolAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

export interface Sub2ApiSaveAccountInput {
  accountId?: string
  alias?: string
  baseUrl: string
  apiKey?: string
  protocol?: import('../../../shared/sub2api-contracts.ts').Sub2ApiProtocol
  resolvedProtocol?: import('../../../shared/sub2api-contracts.ts').Sub2ApiResolvedProtocol | null
}

export interface Sub2ApiAccountPoolOptions {
  backend?: CredentialStore<PoolData<Sub2ApiPoolAccount>>
  maxAccounts?: number
}

export class Sub2ApiAccountPool extends AccountPoolCore<
  Sub2ApiPoolCredentials,
  Sub2ApiPoolAccount,
  Sub2ApiAccountSummaryDto
> {
  constructor(options: Sub2ApiAccountPoolOptions = {}) {
    const hooks: AccountPoolHooks<Sub2ApiPoolCredentials, Sub2ApiPoolAccount, Sub2ApiAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: sub2ApiPoolPath(),
      keychainService: 'dsh-sub2api-pool',
      parsePoolData: parseSub2ApiPoolData,
      dedupeKey: sub2ApiAccountKey,
      defaultAlias: aliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id, alias, credentials, addedAt, isPrimary,
      }),
      emptyMessage: 'Sub2API 尚未配置账号，请先添加部署地址和 API Key。',
      extendSummary: (account, base) => ({
        ...base, baseUrl: account.credentials.baseUrl,
        protocol: sub2ApiEffectiveProtocol(account.credentials),
        protocolMode: account.credentials.protocol,
      }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    }
    super(hooks)
  }

  /** Stable account for the shared catalog and connection defaults. */
  async stableAccount(): Promise<Sub2ApiPoolAccount | null> {
    const data = await this.read().catch(() => null)
    if (data === null) return null
    return data.accounts.find(account => account.isPrimary) ?? data.accounts[0] ?? null
  }

  async accountForTest(accountId?: string): Promise<Sub2ApiPoolAccount | null> {
    if (accountId === undefined) return this.stableAccount()
    const data = await this.read().catch(() => null)
    return data?.accounts.find(account => account.id === accountId) ?? null
  }

  async activeAccountId(): Promise<string | undefined> {
    const data = await this.read().catch(() => null)
    return data?.activeAccountId ?? data?.accounts.find(account => account.isPrimary)?.id ?? data?.accounts[0]?.id
  }

  async strategy(): Promise<AccountRotationStrategy> {
    return (await this.read().catch(() => null))?.rotationStrategy ?? 'sequential'
  }

  async hasCredential(): Promise<boolean> {
    return (await this.read().catch(() => null))?.accounts.some(account => this.isCredentialUsable(account)) === true
  }

  async saveAccount(input: Sub2ApiSaveAccountInput): Promise<Sub2ApiPoolAccount> {
    const normalized = normalizeSub2ApiBaseUrl(input.baseUrl)
    if (!normalized.ok) throw new Error('Invalid baseUrl (' + normalized.reason + ').')
    const apiKey = input.apiKey?.trim()
    if (apiKey !== undefined && (apiKey === '' || apiKey.length > 4096)) throw new Error('A valid Sub2API API key is required.')
    if (input.accountId === undefined) {
      if (apiKey === undefined) throw new Error('A valid Sub2API API key is required.')
      return this.addAccount({
        apiKey, authenticatedAt: Date.now(), baseUrl: normalized.value,
        protocol: input.protocol ?? 'chat', resolvedProtocol: input.resolvedProtocol ?? null,
      }, input.alias)
    }
    const accountId = input.accountId
    return this.updatePool(data => {
      const target = data.accounts.find(account => account.id === accountId)
      if (target === undefined) throw new Error('The Sub2API account was not found.')
      const credentials: Sub2ApiPoolCredentials = {
        apiKey: apiKey ?? target.credentials.apiKey,
        authenticatedAt: apiKey === undefined ? target.credentials.authenticatedAt : Date.now(),
        baseUrl: normalized.value,
        protocol: input.protocol ?? target.credentials.protocol,
        resolvedProtocol: input.resolvedProtocol === undefined ? target.credentials.resolvedProtocol : input.resolvedProtocol,
      }
      const duplicate = data.accounts.some(account => account.id !== accountId && sub2ApiAccountKey(account.credentials) === sub2ApiAccountKey(credentials))
      if (duplicate) throw new Error('This deployment URL and API key are already configured.')
      target.credentials = credentials
      if (input.alias?.trim()) target.alias = input.alias.trim()
      target.authStatus = undefined
      target.authFailedReason = undefined
      target.cooldownUntil = undefined
      target.cooldownReason = undefined
      return target
    })
  }
}
