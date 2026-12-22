import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  AccountPoolCore, normalizeRotationStrategy,
  type AccountPoolHooks, type PoolAccountShape, type PoolData,
} from '../../common/account-pool.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { ComposioAccountSummaryDto } from '../../../shared/composio-contracts.ts'
import {
  ComposioCredentialStore, parseComposioCredentials,
  type ComposioCredentials,
} from './token-store.ts'
import { parseComposioArenaCredentials, type ComposioCredentialImport } from './credentials.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface ComposioPoolAccount extends PoolAccountShape<ComposioCredentials> {
  orgSlug: string
}

export function composioPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'composio-pool.json')
}

function orgSlugOf(credentials: ComposioCredentials): string {
  return parseComposioArenaCredentials(credentials.apiKey).orgSlug
}

export function composioCredentialFingerprint(credentials: ComposioCredentials): string {
  return createHash('sha256').update(credentials.apiKey).digest('hex')
}

function defaultAlias(credentials: ComposioCredentials, position: number): string {
  return orgSlugOf(credentials) + ' · ' + PROVIDER_NAME + ' #' + position
}

function projectAccount(input: {
  id: string; alias: string; credentials: ComposioCredentials; addedAt: number; isPrimary: boolean
}): ComposioPoolAccount {
  return {
    id: input.id, alias: input.alias, credentials: input.credentials, addedAt: input.addedAt, isPrimary: input.isPrimary,
    orgSlug: orgSlugOf(input.credentials),
  }
}

export function parseComposioPoolData(value: unknown): PoolData<ComposioPoolAccount> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Composio pool payload is invalid')
  const document = value as Record<string, unknown>
  const accounts: ComposioPoolAccount[] = []
  for (const item of Array.isArray(document.accounts) ? document.accounts : []) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string') continue
    let credentials: ComposioCredentials
    try { credentials = parseComposioCredentials(record.credentials) } catch { continue }
    const account = projectAccount({
      id: record.id,
      alias: typeof record.alias === 'string' ? record.alias : defaultAlias(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof record.addedAt === 'number' ? record.addedAt : Date.now(),
      isPrimary: record.isPrimary === true,
    })
    if (typeof record.lastUsedAt === 'number') account.lastUsedAt = record.lastUsedAt
    if (typeof record.cooldownUntil === 'number') account.cooldownUntil = record.cooldownUntil
    if (typeof record.cooldownReason === 'string') account.cooldownReason = record.cooldownReason
    if (record.authStatus === 'expired' || record.authStatus === 'invalid') account.authStatus = record.authStatus
    if (typeof record.authFailedReason === 'string') account.authFailedReason = record.authFailedReason
    accounts.push(account)
  }
  return {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(document.rotationStrategy),
    accounts,
    ...(typeof document.activeAccountId === 'string' ? { activeAccountId: document.activeAccountId } : {}),
  }
}

export interface ComposioAccountPoolOptions {
  store?: ComposioCredentialStore
  backend?: CredentialStore<PoolData<ComposioPoolAccount>>
  maxAccounts?: number
}

export class ComposioAccountPool extends AccountPoolCore<
  ComposioCredentials, ComposioPoolAccount, ComposioAccountSummaryDto
> {
  private readonly store: ComposioCredentialStore

  constructor(options: ComposioAccountPoolOptions = {}) {
    const store = options.store ?? new ComposioCredentialStore()
    const hooks: AccountPoolHooks<ComposioCredentials, ComposioPoolAccount, ComposioAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: composioPoolPath(),
      keychainService: 'dsh-composio-pool',
      parsePoolData: parseComposioPoolData,
      dedupeKey: composioCredentialFingerprint,
      defaultAlias,
      createAccount: input => projectAccount(input),
      legacyAccount: async () => {
        const stored = await store.read().catch(() => null)
        return stored === null ? null : projectAccount({
          id: 'acc_' + composioCredentialFingerprint(stored),
          alias: defaultAlias(stored, 1),
          credentials: stored,
          addedAt: stored.authenticatedAt,
          isPrimary: true,
        })
      },
      mirrorPrimary: async credentials => {
        if (credentials === null) { await store.delete(); return }
        await store.write(credentials)
      },
      extendSummary: (account, base) => ({ ...base, orgSlug: account.orgSlug }),
      emptyMessage: 'No Composio account is configured. Paste a Dashboard session or exported request headers to add one.',
      allUnavailableMessage: (count, waitMinutes) => 'All ' + count + ' Composio accounts are cooling down.'
        + (waitMinutes === null ? '' : ' The earliest recovers in about ' + waitMinutes + ' minutes.'),
      allAuthFailedMessage: count => 'All ' + count + ' Composio accounts need a fresh Dashboard session.',
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      maxAccounts: options.maxAccounts ?? 20,
    }
    super(hooks)
    this.store = store
  }

  mirrorStore(): ComposioCredentialStore { return this.store }

  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    selectionOptions?: { readonly preferAccountIds?: readonly string[] },
  ) {
    return this.getEffectiveAccount(excludeIds, fetchFn, false, undefined, selectionOptions)
  }

  addAccounts(entries: readonly ComposioCredentialImport[]): Promise<ComposioPoolAccount[]> {
    return this.updatePool(data => entries.map(entry => this.addAccountToPool(
      data,
      parseComposioCredentials({ apiKey: JSON.stringify(entry.credentials), authenticatedAt: Date.now() }),
      entry.alias,
    )))
  }

  clearAccounts(): Promise<void> {
    return this.updatePool(data => {
      data.accounts = []
      delete data.activeAccountId
    })
  }
}

export interface ComposioPoolStatus {
  accounts: ComposioAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolInstalled: boolean
}

export async function composioPoolStatus(pool: ComposioAccountPool | undefined): Promise<ComposioPoolStatus> {
  if (pool === undefined) return { accounts: [], rotationStrategy: 'sequential', poolInstalled: false }
  const [data, accounts] = await Promise.all([
    pool.read().catch(() => null),
    pool.listAccounts().catch(() => []),
  ])
  return {
    accounts,
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    poolInstalled: true,
  }
}
