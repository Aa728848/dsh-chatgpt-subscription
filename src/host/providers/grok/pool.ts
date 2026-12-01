import path from 'node:path'
import { createHash } from 'node:crypto'
import { dshHomeDir } from '../../common/home.ts'
import { AccountPoolCore, normalizeRotationStrategy, type AccountPoolHooks, type PoolAccountShape, type PoolData } from '../../common/account-pool.ts'
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../../shared/account-pool-contracts.ts'
import type { GrokAccountSummaryDto } from '../../../shared/grok-contracts.ts'
import { GrokCredentialStore, parseGrokCredentials, type GrokCredentials } from './token-store.ts'
import { refreshGrokCredentials } from './oauth.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface GrokPoolAccount extends PoolAccountShape<GrokCredentials> {
  email?: string
  teamName?: string
}

export function grokPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'grok-pool.json')
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }

export function grokAccountKey(credentials: GrokCredentials): string {
  if (credentials.mode === 'api-key') return 'key:' + createHash('sha256').update(credentials.apiKey ?? '').digest('hex')
  const identity = credentials.accountLabel ?? credentials.accessToken ?? ''
  return 'sub:' + (credentials.issuer ?? 'https://auth.x.ai') + ':' + createHash('sha256').update(identity).digest('hex')
}

export function parseGrokPoolData(value: unknown): PoolData<GrokPoolAccount> {
  if (!isRecord(value)) throw new Error('Grok pool payload is invalid')
  const accounts: GrokPoolAccount[] = []
  for (const raw of Array.isArray(value.accounts) ? value.accounts : []) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue
    let credentials: GrokCredentials
    try { credentials = parseGrokCredentials(raw.credentials) } catch { continue }
    const account: GrokPoolAccount = {
      id: raw.id,
      alias: typeof raw.alias === 'string' && raw.alias.trim() !== '' ? raw.alias.trim() : (credentials.accountLabel ?? 'Grok'),
      credentials,
      addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : Date.now(),
      isPrimary: raw.isPrimary === true,
    }
    if (typeof raw.email === 'string' && raw.email !== '') account.email = raw.email
    if (typeof raw.teamName === 'string' && raw.teamName !== '') account.teamName = raw.teamName
    if (typeof raw.lastUsedAt === 'number') account.lastUsedAt = raw.lastUsedAt
    if (typeof raw.cooldownUntil === 'number') account.cooldownUntil = raw.cooldownUntil
    if (typeof raw.cooldownReason === 'string') account.cooldownReason = raw.cooldownReason
    if (raw.authStatus === 'expired' || raw.authStatus === 'invalid') account.authStatus = raw.authStatus
    if (typeof raw.authFailedReason === 'string') account.authFailedReason = raw.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<GrokPoolAccount> = { version: 1, rotationStrategy: normalizeRotationStrategy(value.rotationStrategy), accounts }
  if (typeof value.activeAccountId === 'string') result.activeAccountId = value.activeAccountId
  return result
}

export interface GrokPoolOptions {
  store?: GrokCredentialStore
  backend?: import('../../infra/storage/token-store.ts').CredentialStore<PoolData<GrokPoolAccount>>
  maxAccounts?: number
}

export class GrokAccountPool extends AccountPoolCore<GrokCredentials, GrokPoolAccount, GrokAccountSummaryDto> {
  constructor(options: GrokPoolOptions = {}) {
    const store = options.store ?? new GrokCredentialStore()
    const hooks: AccountPoolHooks<GrokCredentials, GrokPoolAccount, GrokAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: grokPoolPath(),
      keychainService: 'dsh-grok-pool',
      parsePoolData: parseGrokPoolData,
      dedupeKey: grokAccountKey,
      accountId: grokAccountKey,
      defaultAlias: (credentials, position) => credentials.accountLabel ?? (credentials.mode === 'api-key' ? 'xAI API Key #' + position : 'Grok #' + position),
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id, alias, credentials, addedAt, isPrimary,
        ...(credentials.accountLabel !== null && credentials.accountLabel.includes('@') ? { email: credentials.accountLabel } : {}),
        ...(credentials.teamName === null ? {} : { teamName: credentials.teamName }),
      }),
      expiresAt: credentials => credentials.expiresAt ?? undefined,
      needsRefresh: (credentials, now) => credentials.mode === 'subscription'
        && credentials.expiresAt !== null
        && credentials.expiresAt - now < 5 * 60_000,
      refresh: (credentials, fetchFn) => refreshGrokCredentials(credentials, fetchFn),
      refreshFailureStatus: error => {
        const message = error instanceof Error ? error.message : String(error)
        return /invalid_grant|invalid_token|401|unauthorized/i.test(message) ? 'invalid' : undefined
      },
      authRejectedReason: credentials => credentials.mode === 'subscription' && credentials.accessToken === null ? 'the Grok session has no access token' : undefined,
      legacyAccount: async () => {
        const credentials = await store.read()
        if (credentials === null) return null
        const id = grokAccountKey(credentials)
        return {
          id, alias: credentials.accountLabel ?? 'Grok', credentials, addedAt: credentials.authenticatedAt, isPrimary: true,
          ...(credentials.accountLabel !== null && credentials.accountLabel.includes('@') ? { email: credentials.accountLabel } : {}),
          ...(credentials.teamName === null ? {} : { teamName: credentials.teamName }),
        }
      },
      mirrorPrimary: async credentials => credentials === null ? store.delete() : store.write(credentials),
      extendSummary: (account, base): GrokAccountSummaryDto => ({
        ...base,
        authMode: account.credentials.mode,
        ...(account.email === undefined ? {} : { email: account.email }),
        ...(account.teamName === undefined ? {} : { teamName: account.teamName }),
        ...(account.credentials.accountLabel === null ? {} : { alias: account.alias }),
      }),
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    }
    super(hooks)
  }
  async strategy(): Promise<AccountRotationStrategy> { return (await this.read()).rotationStrategy }
}
export type { PoolAccountSummaryDto }
