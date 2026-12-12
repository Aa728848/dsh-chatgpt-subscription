import path from 'node:path'
import { isRecord } from '../../common/json-utils.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  normalizeSub2ApiBaseUrl,
  type Sub2ApiAccountSummaryDto,
  type Sub2ApiProtocol,
  type Sub2ApiResolvedProtocol,
} from '../../../shared/sub2api-contracts.ts'
import {
  EndpointKeyAccountPool,
  defaultEndpointAccountAlias,
  parseEndpointKeyPoolData,
} from '../_shared/endpoint-key-pool.ts'
import {
  parseSub2ApiCredentials,
  sub2ApiCredentialFingerprint,
  sub2ApiEffectiveProtocol,
  type Sub2ApiPoolCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface Sub2ApiPoolAccount extends PoolAccountShape<Sub2ApiPoolCredentials> {}

export function sub2ApiPoolPath(): string { return path.join(dshHomeDir(), 'storages', 'sub2api-pool.json') }
export function sub2ApiAccountKey(credentials: Sub2ApiPoolCredentials): string { return sub2ApiCredentialFingerprint(credentials) }
const aliasFor = (credentials: Sub2ApiPoolCredentials, position: number) =>
  defaultEndpointAccountAlias(credentials.baseUrl, 'Sub2API', position)

/** Parse the encrypted pool document; rows with an unusable deployment URL are dropped. */
export function parseSub2ApiPoolData(value: unknown): PoolData<Sub2ApiPoolAccount> {
  return parseEndpointKeyPoolData(value, 'Sub2API', (raw) => {
    if (!isRecord(raw)) return null
    const normalized = normalizeSub2ApiBaseUrl(raw.baseUrl)
    if (!normalized.ok) return null
    try { return { ...parseSub2ApiCredentials(raw), baseUrl: normalized.value } } catch { return null }
  })
}

export interface Sub2ApiSaveAccountInput {
  accountId?: string
  alias?: string
  baseUrl: string
  apiKey?: string
  protocol?: Sub2ApiProtocol
  resolvedProtocol?: Sub2ApiResolvedProtocol | null
}

export interface Sub2ApiAccountPoolOptions {
  backend?: CredentialStore<PoolData<Sub2ApiPoolAccount>>
  maxAccounts?: number
}

export class Sub2ApiAccountPool extends EndpointKeyAccountPool<
  Sub2ApiPoolCredentials,
  Sub2ApiPoolAccount,
  Sub2ApiAccountSummaryDto
> {
  constructor(options: Sub2ApiAccountPoolOptions = {}) {
    super({
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: sub2ApiPoolPath(),
      keychainService: 'dsh-sub2api-pool',
      parsePoolData: parseSub2ApiPoolData,
      dedupeKey: sub2ApiAccountKey,
      defaultAlias: aliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({ id, alias, credentials, addedAt, isPrimary }),
      emptyMessage: 'Sub2API 尚未配置账号，请先添加部署地址和 API Key。',
      extendSummary: (account, base) => ({
        ...base,
        baseUrl: account.credentials.baseUrl,
        protocol: sub2ApiEffectiveProtocol(account.credentials),
        protocolMode: account.credentials.protocol,
      }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    })
  }

  stableAccount(): Promise<Sub2ApiPoolAccount | null> { return this.readStableAccount(true) }
  accountForTest(accountId?: string): Promise<Sub2ApiPoolAccount | null> { return this.readAccountForTest(accountId, true) }
  strategy(): Promise<AccountRotationStrategy> { return this.readRotationStrategy() }
  async hasCredential(): Promise<boolean> {
    return (await this.read().catch(() => null))?.accounts.some(account => this.isCredentialUsable(account)) === true
  }

  saveAccount(input: Sub2ApiSaveAccountInput): Promise<Sub2ApiPoolAccount> {
    return this.saveEndpointAccount(input, {
      normalizeBaseUrl: normalizeSub2ApiBaseUrl,
      keyOf: sub2ApiAccountKey,
      invalidKeyMessage: 'A valid Sub2API API key is required.',
      notFoundMessage: 'The Sub2API account was not found.',
      duplicateMessage: 'This deployment URL and API key are already configured.',
      buildNew: (apiKey, baseUrl, entry) => ({
        apiKey,
        authenticatedAt: Date.now(),
        baseUrl,
        protocol: entry.protocol ?? 'responses',
        resolvedProtocol: entry.resolvedProtocol ?? null,
      }),
      buildUpdated: (existing, apiKey, baseUrl, entry) => ({
        apiKey: apiKey ?? existing.apiKey,
        authenticatedAt: apiKey === undefined ? existing.authenticatedAt : Date.now(),
        baseUrl,
        protocol: entry.protocol ?? existing.protocol,
        resolvedProtocol: entry.resolvedProtocol === undefined ? existing.resolvedProtocol : entry.resolvedProtocol,
      }),
    })
  }
}
