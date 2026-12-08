/**
 * Shared endpoint-scoped API-key account pool base (`chatgpt-api`, `claude-api`, `sub2api`).
 */
import { isRecord } from '../../common/json-utils.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../../shared/account-pool-contracts.ts'

export interface EndpointKeyCredentials {
  apiKey: string
  authenticatedAt: number
  baseUrl: string
}

export type BaseUrlNormalizer = (value: unknown) => { ok: true; value: string } | { ok: false; reason: string }

export function defaultEndpointAccountAlias(baseUrl: string, brandLabel: string, position: number): string {
  try {
    return new URL(baseUrl).host + ' · 账号 ' + position
  } catch {
    return brandLabel + ' 账号 ' + position
  }
}

export function parseEndpointKeyPoolData<
  TCreds extends EndpointKeyCredentials,
  TAccount extends PoolAccountShape<TCreds>,
>(
  value: unknown,
  brandLabel: string,
  parseCredentials: (raw: unknown) => TCreds | null,
): PoolData<TAccount> {
  if (!isRecord(value)) throw new Error(`${brandLabel} pool payload is invalid.`)
  const accounts: TAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue
    const credentials = parseCredentials(item.credentials)
    if (credentials === null) continue
    const account = {
      id: item.id,
      alias: typeof item.alias === 'string' && item.alias.trim() !== ''
        ? item.alias.trim()
        : defaultEndpointAccountAlias(credentials.baseUrl, brandLabel, accounts.length + 1),
      credentials,
      addedAt: typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : Date.now(),
      isPrimary: item.isPrimary === true,
    } as TAccount
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') account.authStatus = item.authStatus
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

export interface SaveEndpointAccountConfig<
  TCreds extends EndpointKeyCredentials,
  TInput extends { accountId?: string; alias?: string; baseUrl: string; apiKey?: string },
> {
  readonly normalizeBaseUrl: BaseUrlNormalizer
  readonly keyOf: (credentials: TCreds) => string
  readonly invalidKeyMessage: string
  readonly notFoundMessage: string
  readonly duplicateMessage: string
  readonly rejectDuplicateOnAdd?: boolean
  readonly buildNew: (apiKey: string, baseUrl: string, input: TInput) => TCreds
  readonly buildUpdated: (existing: TCreds, apiKey: string | undefined, baseUrl: string, input: TInput) => TCreds
}

export abstract class EndpointKeyAccountPool<
  TCreds extends EndpointKeyCredentials,
  TAccount extends PoolAccountShape<TCreds>,
  TSummary extends PoolAccountSummaryDto,
> extends AccountPoolCore<TCreds, TAccount, TSummary> {
  constructor(hooks: AccountPoolHooks<TCreds, TAccount, TSummary>) {
    super(hooks)
  }

  protected async readStableAccount(swallowReadError: boolean): Promise<TAccount | null> {
    const data = swallowReadError ? await this.read().catch(() => null) : await this.read()
    if (data === null) return null
    return data.accounts.find(account => account.isPrimary) ?? data.accounts[0] ?? null
  }

  protected async readAccountForTest(accountId: string | undefined, swallowReadError: boolean): Promise<TAccount | null> {
    if (accountId === undefined) return this.readStableAccount(swallowReadError)
    const data = swallowReadError ? await this.read().catch(() => null) : await this.read()
    return data?.accounts.find(account => account.id === accountId) ?? null
  }

  async activeAccountId(): Promise<string | undefined> {
    const data = await this.read().catch(() => null)
    return data?.activeAccountId ?? data?.accounts.find(account => account.isPrimary)?.id ?? data?.accounts[0]?.id
  }

  protected async readRotationStrategy(): Promise<AccountRotationStrategy> {
    return (await this.read().catch(() => null))?.rotationStrategy ?? 'sequential'
  }

  protected async saveEndpointAccount<TInput extends { accountId?: string; alias?: string; baseUrl: string; apiKey?: string }>(
    input: TInput,
    config: SaveEndpointAccountConfig<TCreds, TInput>,
  ): Promise<TAccount> {
    const normalized = config.normalizeBaseUrl(input.baseUrl)
    if (!normalized.ok) throw new Error('Invalid baseUrl (' + normalized.reason + ').')
    const apiKey = input.apiKey?.trim()
    if (apiKey !== undefined && (apiKey === '' || apiKey.length > 4096)) throw new Error(config.invalidKeyMessage)
    if (input.accountId === undefined) {
      if (apiKey === undefined) throw new Error(config.invalidKeyMessage)
      const credentials = config.buildNew(apiKey, normalized.value, input)
      if (config.rejectDuplicateOnAdd) {
        const data = await this.read()
        if (data.accounts.some(account => config.keyOf(account.credentials) === config.keyOf(credentials))) {
          throw new Error(config.duplicateMessage)
        }
      }
      return this.addAccount(credentials, input.alias)
    }
    const accountId = input.accountId
    return this.updatePool(data => {
      const target = data.accounts.find(account => account.id === accountId)
      if (target === undefined) throw new Error(config.notFoundMessage)
      const credentials = config.buildUpdated(target.credentials, apiKey, normalized.value, input)
      if (data.accounts.some(account => account.id !== accountId && config.keyOf(account.credentials) === config.keyOf(credentials))) {
        throw new Error(config.duplicateMessage)
      }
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
