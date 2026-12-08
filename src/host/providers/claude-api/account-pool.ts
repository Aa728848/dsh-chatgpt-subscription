import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import { normalizeClaudeApiBaseUrl, type ClaudeApiAccountSummaryDto } from '../../../shared/claude-api-contracts.ts'
import {
  EndpointKeyAccountPool,
  defaultEndpointAccountAlias,
  parseEndpointKeyPoolData,
} from '../_shared/endpoint-key-pool.ts'
import {
  claudeApiCredentialFingerprint,
  parseClaudeApiCredentials,
  ClaudeApiCredentialStore,
  ClaudeApiSettingsStore,
  type ClaudeApiCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

/** A pooled credential owns its endpoint as well as its secret. */
export interface ClaudeApiPoolCredentials extends ClaudeApiCredentials {
  baseUrl: string
}

export interface ClaudeApiPoolAccount extends PoolAccountShape<ClaudeApiPoolCredentials> {}

export function claudeApiPoolPath(): string { return path.join(dshHomeDir(), 'storages', 'claude-api-pool.json') }
export function claudeApiAccountKey(credentials: ClaudeApiPoolCredentials): string {
  return claudeApiCredentialFingerprint(credentials, credentials.baseUrl)
}
const aliasFor = (credentials: ClaudeApiPoolCredentials, position: number) =>
  defaultEndpointAccountAlias(credentials.baseUrl, 'Claude API', position)

export function parseClaudeApiPoolData(value: unknown): PoolData<ClaudeApiPoolAccount> {
  return parseEndpointKeyPoolData(value, 'Claude API', (raw) => {
    if (!isRecord(raw)) return null
    const normalized = normalizeClaudeApiBaseUrl(raw.baseUrl)
    if (!normalized.ok) return null
    try { return { ...parseClaudeApiCredentials(raw), baseUrl: normalized.value } } catch { return null }
  })
}

export interface ClaudeApiAccountPoolOptions {
  store?: ClaudeApiCredentialStore | null
  settingsStore?: ClaudeApiSettingsStore
  backend?: CredentialStore<PoolData<ClaudeApiPoolAccount>>
  maxAccounts?: number
}

export interface ClaudeApiSaveAccountInput {
  accountId?: string
  alias?: string
  baseUrl: string
  apiKey?: string
}

export class ClaudeApiAccountPool extends EndpointKeyAccountPool<
  ClaudeApiPoolCredentials,
  ClaudeApiPoolAccount,
  ClaudeApiAccountSummaryDto
> {
  private readonly legacyStore: ClaudeApiCredentialStore | null

  constructor(options: ClaudeApiAccountPoolOptions = {}) {
    const legacyStore = options.store === undefined ? new ClaudeApiCredentialStore() : options.store
    const settings = options.settingsStore ?? new ClaudeApiSettingsStore()
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: claudeApiPoolPath(),
      keychainService: 'dsh-claude-api-pool',
      parsePoolData: parseClaudeApiPoolData,
      dedupeKey: claudeApiAccountKey,
      defaultAlias: aliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({ id, alias, credentials, addedAt, isPrimary }),
      emptyMessage: 'Claude API 尚未配置账号，请先添加 Base URL 和 API Key。',
      extendSummary: (account, base) => ({ ...base, baseUrl: account.credentials.baseUrl }),
      ...(legacyStore === null ? {} : {
        legacyAccount: async () => {
          const [legacy, current] = await Promise.all([legacyStore.read().catch(() => null), settings.read()])
          if (legacy === null) return null
          const credentials: ClaudeApiPoolCredentials = { ...legacy, baseUrl: current.baseUrl }
          return { id: 'acc_primary', alias: aliasFor(credentials, 1), credentials, addedAt: legacy.authenticatedAt, isPrimary: true }
        },
        mirrorPrimary: async (credentials) => {
          if (credentials === null) { await legacyStore.delete(); return }
          await legacyStore.write({ apiKey: credentials.apiKey, authenticatedAt: credentials.authenticatedAt })
          await settings.update({ baseUrl: credentials.baseUrl })
        },
      }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    })
    this.legacyStore = legacyStore
  }

  stableAccount(): Promise<ClaudeApiPoolAccount | null> { return this.readStableAccount(true) }
  accountForTest(accountId?: string): Promise<ClaudeApiPoolAccount | null> { return this.readAccountForTest(accountId, true) }
  strategy(): Promise<AccountRotationStrategy> { return this.readRotationStrategy() }
  mirrorStore(): ClaudeApiCredentialStore | null { return this.legacyStore }

  saveAccount(input: ClaudeApiSaveAccountInput): Promise<ClaudeApiPoolAccount> {
    return this.saveEndpointAccount(input, {
      normalizeBaseUrl: normalizeClaudeApiBaseUrl,
      keyOf: claudeApiAccountKey,
      invalidKeyMessage: 'A valid Claude API key is required.',
      notFoundMessage: 'The Claude API account was not found.',
      duplicateMessage: 'This Base URL and API key are already configured.',
      buildNew: (apiKey, baseUrl) => ({ apiKey, authenticatedAt: Date.now(), baseUrl }),
      buildUpdated: (existing, apiKey, baseUrl) => ({
        apiKey: apiKey ?? existing.apiKey,
        authenticatedAt: apiKey === undefined ? existing.authenticatedAt : Date.now(),
        baseUrl,
      }),
    })
  }
}

/** Wrap a standalone single-credential store in an in-memory pool adapter. */
export function claudeApiPoolFor(
  store: ClaudeApiCredentialStore | ClaudeApiAccountPool,
  settingsStore: ClaudeApiSettingsStore,
): ClaudeApiAccountPool {
  if (store instanceof ClaudeApiAccountPool) return store
  let memory: PoolData<ClaudeApiPoolAccount> | null = null
  return new ClaudeApiAccountPool({
    store,
    settingsStore,
    backend: {
      load: async () => memory === null ? null : structuredClone(memory),
      save: async value => { memory = structuredClone(value) },
      clear: async () => { memory = null },
    },
  })
}
