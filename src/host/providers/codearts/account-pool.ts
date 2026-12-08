import path from 'node:path'
import {
  AccountPoolCore, normalizeRotationStrategy, type AccountPoolHooks, type PoolAccountShape, type PoolData,
} from '../../common/account-pool.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import type {
  AccountAuthStatus, AccountRotationStrategy, PoolAccountSummaryDto,
} from '../../../shared/account-pool-contracts.ts'
import type { CodeartsAccountSummaryDto } from '../../../shared/codearts-contracts.ts'
import {
  CodeartsCredentialStore, credentialsFromOAuth, parseCodeartsCredentials,
  type CodeartsCredentials,
} from './token-store.ts'
import {
  CodeartsOAuthError, refreshCodeartsToken,
} from './oauth.ts'
import { PROVIDER_ID, PROVIDER_NAME, CODEARTS_MAX_ACCOUNTS, CODEARTS_REFRESH_SKEW_MS } from './types.ts'
import { getCachedCodeartsPlanName, getCachedCodeartsQuota } from './credits.ts'

export interface CodeartsPoolAccount extends PoolAccountShape<CodeartsCredentials> {
  userId: string
  userName: string
  domainId: string
}

export function codeartsPoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'codearts-pool.json')
}

export function codeartsPoolIdentity(credentials: CodeartsCredentials): string | undefined {
  // domainId is tenant-wide and is NOT an account identity: two IAM users in one
  // enterprise share it, so using it would merge two accounts into one row.
  const who = credentials.userId.trim() || credentials.userName.trim()
  if (who !== '') return 'cn-north-4:' + who
  return credentials.dpopPrivateKey.x === '' ? undefined : 'dpop:' + credentials.dpopPrivateKey.x
}

function defaultAlias(credentials: CodeartsCredentials, position: number): string {
  const who = credentials.userName.trim() || credentials.userId.trim()
  return (who === '' ? PROVIDER_NAME + ' 账号 ' + position : who + ' · CodeArts')
}

function projectAccount(input: {
  id: string; alias: string; credentials: CodeartsCredentials; addedAt: number; isPrimary: boolean
}): CodeartsPoolAccount {
  return {
    id: input.id, alias: input.alias, credentials: input.credentials, addedAt: input.addedAt, isPrimary: input.isPrimary,
    userId: input.credentials.userId, userName: input.credentials.userName, domainId: input.credentials.domainId,
  }
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('CodeArts 号池账号字段无效：' + key)
  return value
}

export function parseCodeartsPoolData(value: unknown): PoolData<CodeartsPoolAccount> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('CodeArts 号池载荷无效')
  const document = value as Record<string, unknown>
  const accounts: CodeartsPoolAccount[] = []
  for (const item of Array.isArray(document.accounts) ? document.accounts : []) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string') continue
    let credentials: CodeartsCredentials
    try { credentials = parseCodeartsCredentials(record.credentials) } catch { continue }
    const account = projectAccount({
      id: record.id,
      alias: typeof record.alias === 'string' ? record.alias : defaultAlias(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof record.addedAt === 'number' ? record.addedAt : Date.now(),
      isPrimary: record.isPrimary === true,
    })
    const userId = optionalString(record, 'userId')
    if (userId !== undefined) account.userId = userId
    const userName = optionalString(record, 'userName')
    if (userName !== undefined) account.userName = userName
    const domainId = optionalString(record, 'domainId')
    if (domainId !== undefined) account.domainId = domainId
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

function expirationMs(credentials: CodeartsCredentials): number | undefined {
  const parsed = Date.parse(credentials.expiration)
  return Number.isFinite(parsed) ? parsed : undefined
}

function refreshFailureStatus(error: unknown): AccountAuthStatus | undefined {
  if (error instanceof CodeartsOAuthError) {
    if (error.permanent && !error.refreshTokenUsed) return 'expired'
    return undefined
  }
  return undefined
}

export interface CodeartsAccountPoolOptions {
  store?: CodeartsCredentialStore
  backend?: CredentialStore<PoolData<CodeartsPoolAccount>>
  maxAccounts?: number
  preferAccountId?: () => string | null
}

export class CodeartsAccountPool extends AccountPoolCore<
  CodeartsCredentials, CodeartsPoolAccount, CodeartsAccountSummaryDto
> {
  private readonly store: CodeartsCredentialStore
  constructor(options: CodeartsAccountPoolOptions = {}) {
    const store = options.store ?? new CodeartsCredentialStore()
    const hooks: AccountPoolHooks<CodeartsCredentials, CodeartsPoolAccount, CodeartsAccountSummaryDto> = {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      poolFile: codeartsPoolPath(),
      keychainService: 'dsh-codearts-pool',
      parsePoolData: parseCodeartsPoolData,
      dedupeKey: codeartsPoolIdentity,
      defaultAlias,
      createAccount: input => projectAccount(input),
      expiresAt: expirationMs,
      needsRefresh: (credentials, now) => {
        const expiry = expirationMs(credentials)
        return expiry !== undefined && expiry - now <= CODEARTS_REFRESH_SKEW_MS
      },
      refresh: async (credentials, fetchFn) => credentialsFromOAuth(
        await refreshCodeartsToken(credentials, { fetchFn }),
      ),
      refreshFailureStatus,
      legacyAccount: async () => {
        const stored = await store.read().catch(() => null)
        return stored === null ? null : projectAccount({
          id: 'acc_primary', alias: defaultAlias(stored, 1), credentials: stored, addedAt: Date.now(), isPrimary: true,
        })
      },
      mirrorPrimary: async credentials => {
        if (credentials === null) { await store.delete(); return }
        await store.write(credentials)
      },
      extendSummary: (account, base, now) => {
        const quota = getCachedCodeartsQuota(account.id)
        const planName = getCachedCodeartsPlanName(account.id)
        return {
          ...base,
          userId: account.userId || undefined,
          userName: account.userName || undefined,
          domainId: account.domainId || undefined,
          ...(planName === undefined ? {} : { planName }),
          ...(quota === undefined ? {} : { quota }),
        }
      },
      emptyMessage: '还没有登录华为云 CodeArts 账号。请在设置页点击登录。',
      allUnavailableMessage: (count, waitMinutes) => '全部 ' + count + ' 个 CodeArts 账号正在冷却中。'
        + (waitMinutes === null ? '暂未测得解除时间。' : '最短预计 ' + waitMinutes + ' 分钟后恢复。'),
      allAuthFailedMessage: count => '全部 ' + count + ' 个 CodeArts 账号都需要重新登录。',
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      maxAccounts: options.maxAccounts ?? CODEARTS_MAX_ACCOUNTS,
      ...(options.preferAccountId === undefined ? {} : { preferAccountId: options.preferAccountId }),
    }
    super(hooks)
    this.store = store
  }
  mirrorStore(): CodeartsCredentialStore { return this.store }
  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
    selectionOptions?: { readonly preferAccountIds?: readonly string[] },
  ) {
    return this.getEffectiveAccount(excludeIds, fetchFn, false, undefined, selectionOptions)
  }
  async getQuotaReadTarget(fetchFn: typeof fetch = fetch): Promise<{ accountId: string; credentials: CodeartsCredentials }> {
    const data = await this.read()
    const target = data.accounts.find(account => account.id === data.activeAccountId)
      ?? data.accounts.find(account => account.isPrimary) ?? data.accounts[0]
    if (target === undefined) {
      await this.getFreshCredential(undefined, fetchFn)
      throw new Error(PROVIDER_NAME + ' 号池中没有账号。')
    }
    return { accountId: target.id, credentials: await this.getFreshCredential(target.id, fetchFn) }
  }
}

export interface CodeartsPoolStatus {
  accounts: CodeartsAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolInstalled: boolean
}

export async function codeartsPoolStatus(pool: CodeartsAccountPool | undefined): Promise<CodeartsPoolStatus> {
  if (pool === undefined) return { accounts: [], rotationStrategy: 'sequential', poolInstalled: false }
  const data = await pool.read().catch(() => null)
  const accounts = await pool.listAccounts().catch(() => [])
  return {
    accounts,
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    poolInstalled: true,
  }
}

