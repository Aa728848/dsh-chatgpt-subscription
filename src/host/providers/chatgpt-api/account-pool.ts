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
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  normalizeChatGptApiBaseUrl,
  type ChatGptApiAccountSummaryDto,
} from '../../../shared/chatgpt-api-contracts.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface ChatGptApiPoolCredentials {
  apiKey: string
  authenticatedAt: number
  baseUrl: string
}

export interface ChatGptApiPoolAccount extends PoolAccountShape<ChatGptApiPoolCredentials> {}

export function chatGptApiPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'chatgpt-api-pool.json')
}

export function chatGptApiAccountKey(credentials: ChatGptApiPoolCredentials): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(credentials.baseUrl).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function aliasFor(credentials: ChatGptApiPoolCredentials, position: number): string {
  try {
    return new URL(credentials.baseUrl).host + ' · 账号 ' + position
  } catch {
    return 'ChatGPT API 账号 ' + position
  }
}

function parseCredentials(value: unknown): ChatGptApiPoolCredentials | null {
  if (!isRecord(value)) return null
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  if (apiKey === '' || apiKey.length > 4096) return null
  const baseUrl = normalizeChatGptApiBaseUrl(value.baseUrl)
  if (!baseUrl.ok) return null
  return {
    apiKey,
    authenticatedAt: typeof value.authenticatedAt === 'number' && Number.isFinite(value.authenticatedAt) ? value.authenticatedAt : Date.now(),
    baseUrl: baseUrl.value,
  }
}

export function parseChatGptApiPoolData(value: unknown): PoolData<ChatGptApiPoolAccount> {
  if (!isRecord(value)) throw new Error('ChatGPT API pool payload is invalid.')
  const accounts: ChatGptApiPoolAccount[] = []
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue
    const credentials = parseCredentials(item.credentials)
    if (credentials === null) continue
    const account: ChatGptApiPoolAccount = {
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
  const result: PoolData<ChatGptApiPoolAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(value.rotationStrategy),
    accounts,
  }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

export interface ChatGptApiAccountPoolOptions {
  backend?: CredentialStore<PoolData<ChatGptApiPoolAccount>>
  maxAccounts?: number
}

export interface ChatGptApiSaveAccountInput {
  accountId?: string
  alias?: string
  baseUrl: string
  apiKey?: string
}

export class ChatGptApiAccountPool extends AccountPoolCore<
  ChatGptApiPoolCredentials,
  ChatGptApiPoolAccount,
  ChatGptApiAccountSummaryDto
> {
  constructor(options: ChatGptApiAccountPoolOptions = {}) {
    const hooks: AccountPoolHooks<ChatGptApiPoolCredentials, ChatGptApiPoolAccount, ChatGptApiAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: chatGptApiPoolPath(),
      keychainService: 'dsh-chatgpt-api-pool',
      parsePoolData: parseChatGptApiPoolData,
      dedupeKey: chatGptApiAccountKey,
      defaultAlias: aliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id, alias, credentials, addedAt, isPrimary,
      }),
      emptyMessage: 'ChatGPT API 尚未配置账号，请先添加 Base URL 和 API Key。',
      extendSummary: (account, base) => ({ ...base, baseUrl: account.credentials.baseUrl }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    }
    super(hooks)
  }

  /** Stable account for the shared catalog and connection defaults. */
  async stableAccount(): Promise<ChatGptApiPoolAccount | null> {
    const data = await this.read()
    return data.accounts.find(account => account.isPrimary) ?? data.accounts[0] ?? null
  }

  async accountForTest(accountId?: string): Promise<ChatGptApiPoolAccount | null> {
    const data = await this.read()
    return accountId === undefined
      ? data.accounts.find(account => account.isPrimary) ?? data.accounts[0] ?? null
      : data.accounts.find(account => account.id === accountId) ?? null
  }

  async currentStrategy(): Promise<AccountRotationStrategy> {
    const data = await this.read().catch(() => null)
    return data?.rotationStrategy ?? 'sequential'
  }

  async saveAccount(input: ChatGptApiSaveAccountInput): Promise<ChatGptApiPoolAccount> {
    const normalized = normalizeChatGptApiBaseUrl(input.baseUrl)
    if (!normalized.ok) throw new Error('Invalid baseUrl (' + normalized.reason + ').')
    const apiKey = input.apiKey?.trim()
    if (apiKey !== undefined && (apiKey === '' || apiKey.length > 4096)) throw new Error('A valid ChatGPT API key is required.')
    if (input.accountId === undefined) {
      if (apiKey === undefined) throw new Error('A valid ChatGPT API key is required.')
      const credentials: ChatGptApiPoolCredentials = { apiKey, authenticatedAt: Date.now(), baseUrl: normalized.value }
      const data = await this.read()
      if (data.accounts.some(account => chatGptApiAccountKey(account.credentials) === chatGptApiAccountKey(credentials))) {
        throw new Error('This Base URL and API key are already configured.')
      }
      return this.addAccount(credentials, input.alias)
    }
    const accountId = input.accountId
    return this.updatePool(data => {
      const target = data.accounts.find(account => account.id === accountId)
      if (target === undefined) throw new Error('The ChatGPT API account was not found.')
      const credentials: ChatGptApiPoolCredentials = {
        apiKey: apiKey ?? target.credentials.apiKey,
        authenticatedAt: apiKey === undefined ? target.credentials.authenticatedAt : Date.now(),
        baseUrl: normalized.value,
      }
      const duplicate = data.accounts.some(account => account.id !== accountId && chatGptApiAccountKey(account.credentials) === chatGptApiAccountKey(credentials))
      if (duplicate) throw new Error('This Base URL and API key are already configured.')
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

/** Test seam: a standalone pool backed by an in-memory store. */
export function chatGptApiPoolWithBackend(
  backend: CredentialStore<PoolData<ChatGptApiPoolAccount>>,
): ChatGptApiAccountPool {
  return new ChatGptApiAccountPool({ backend })
}
