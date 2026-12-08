import path from 'node:path'
import { createHash } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import { normalizeChatGptApiBaseUrl, type ChatGptApiAccountSummaryDto } from '../../../shared/chatgpt-api-contracts.ts'
import {
  EndpointKeyAccountPool,
  defaultEndpointAccountAlias,
  parseEndpointKeyPoolData,
} from '../_shared/endpoint-key-pool.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface ChatGptApiPoolCredentials {
  apiKey: string
  authenticatedAt: number
  baseUrl: string
}

export interface ChatGptApiPoolAccount extends PoolAccountShape<ChatGptApiPoolCredentials> {}

export function chatGptApiPoolPath(): string { return path.join(dshHomeDir(), 'storages', 'chatgpt-api-pool.json') }
export function chatGptApiAccountKey(credentials: ChatGptApiPoolCredentials): string {
  return createHash('sha256').update(credentials.apiKey).update('\n').update(credentials.baseUrl).digest('hex')
}
const aliasFor = (credentials: ChatGptApiPoolCredentials, position: number) =>
  defaultEndpointAccountAlias(credentials.baseUrl, 'ChatGPT API', position)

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
  return parseEndpointKeyPoolData(value, 'ChatGPT API', parseCredentials)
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

export class ChatGptApiAccountPool extends EndpointKeyAccountPool<
  ChatGptApiPoolCredentials,
  ChatGptApiPoolAccount,
  ChatGptApiAccountSummaryDto
> {
  constructor(options: ChatGptApiAccountPoolOptions = {}) {
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: chatGptApiPoolPath(),
      keychainService: 'dsh-chatgpt-api-pool',
      parsePoolData: parseChatGptApiPoolData,
      dedupeKey: chatGptApiAccountKey,
      defaultAlias: aliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({ id, alias, credentials, addedAt, isPrimary }),
      emptyMessage: 'ChatGPT API 尚未配置账号，请先添加 Base URL 和 API Key。',
      extendSummary: (account, base) => ({ ...base, baseUrl: account.credentials.baseUrl }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    })
  }

  stableAccount(): Promise<ChatGptApiPoolAccount | null> { return this.readStableAccount(false) }
  accountForTest(accountId?: string): Promise<ChatGptApiPoolAccount | null> { return this.readAccountForTest(accountId, false) }
  currentStrategy(): Promise<AccountRotationStrategy> { return this.readRotationStrategy() }

  saveAccount(input: ChatGptApiSaveAccountInput): Promise<ChatGptApiPoolAccount> {
    return this.saveEndpointAccount(input, {
      normalizeBaseUrl: normalizeChatGptApiBaseUrl,
      keyOf: chatGptApiAccountKey,
      invalidKeyMessage: 'A valid ChatGPT API key is required.',
      notFoundMessage: 'The ChatGPT API account was not found.',
      duplicateMessage: 'This Base URL and API key are already configured.',
      rejectDuplicateOnAdd: true,
      buildNew: (apiKey, baseUrl) => ({ apiKey, authenticatedAt: Date.now(), baseUrl }),
      buildUpdated: (existing, apiKey, baseUrl) => ({
        apiKey: apiKey ?? existing.apiKey,
        authenticatedAt: apiKey === undefined ? existing.authenticatedAt : Date.now(),
        baseUrl,
      }),
    })
  }
}

/** Test seam: a standalone pool backed by an in-memory store. */
export function chatGptApiPoolWithBackend(backend: CredentialStore<PoolData<ChatGptApiPoolAccount>>): ChatGptApiAccountPool {
  return new ChatGptApiAccountPool({ backend })
}
