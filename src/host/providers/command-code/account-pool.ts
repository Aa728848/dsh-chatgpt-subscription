import { createHash } from 'node:crypto'
import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import type {
  CommandCodeAccountQuota,
  CommandCodeAccountSummaryDto,
  CommandCodeApiEnv,
} from '../../../shared/command-code-contracts.ts'
import type { PoolAccountShape, PoolData } from '../../common/account-pool.ts'
import {
  CliMirroredAccountPool,
  labeledPoolQuota,
  parseStrictPoolData,
  pickDefinedFields,
  type CliAccountPoolOptions,
} from '../_shared/cli-account-pool.ts'
import { poolStoragePath, withOptionalQuota } from '../_shared/regional-account-pool.ts'
import { getCachedQuotaFor } from './client.ts'
import { commandCodePlanLabel } from './plans.ts'
import {
  FileCredentialStore,
  parseCommandCodeCredentials,
  type CommandCodeCredentials,
} from './token-store.ts'
import { PROVIDER_ID, resolveApiEnv } from './types.ts'

const ACCOUNT_FIELDS = ['email', 'userName', 'keyName', 'organizationName', 'planLabel', 'planId', 'userId'] as const

/** Map one cached quota snapshot to the shared account-card shape (dropping unmeasured windows). */
export function commandCodePoolQuota(cached: CommandCodeAccountQuota): PoolAccountQuotaDto | undefined {
  return labeledPoolQuota(cached)
}

/** One pooled Command Code key: the bearer key plus the account facts the card renders. */
export interface CommandCodePoolAccount extends PoolAccountShape<CommandCodeCredentials> {
  email?: string
  userName?: string
  keyName?: string
  organizationName?: string
  planLabel?: string
  planId?: string
  userId?: string
}

export type { CommandCodeAccountSummaryDto }

/** Encrypted pool file this line owns; the pre-pool credential file stays the mirror. */
export function commandCodePoolPath(): string {
  return poolStoragePath('command-code-pool.json')
}

/** Stable identity of one key (`userId:keyName`, or an unpersisted sha256 digest when no user id exists). */
export function commandCodeAccountKey(credentials: CommandCodeCredentials): string {
  if (credentials.userId !== undefined && credentials.userId !== '') {
    return `${credentials.userId}:${credentials.keyName ?? ''}`
  }
  return createHash('sha256').update(credentials.apiKey).digest('hex')
}

/** Validate and normalize one whole pool document. */
export function parseCommandCodePoolData(value: unknown): PoolData<CommandCodePoolAccount> {
  return parseStrictPoolData(value, {
    label: 'Command Code',
    parseCredentials: parseCommandCodeCredentials,
    fallbackAlias: (credentials) => credentials.email || credentials.keyName || '账号',
    stringFields: ACCOUNT_FIELDS,
    hydrate: (account, _raw, credentials) => {
      if (account.email === undefined && credentials.email !== undefined) account.email = credentials.email
      if (account.userId === undefined && credentials.userId !== undefined) account.userId = credentials.userId
    },
  })
}

export interface CommandCodeAccountPoolOptions extends CliAccountPoolOptions<FileCredentialStore, CommandCodePoolAccount> {}

/** Pool of long-lived Command Code bearer keys with single-file primary mirroring. */
export class CommandCodeAccountPool extends CliMirroredAccountPool<
  CommandCodeCredentials,
  CommandCodePoolAccount,
  CommandCodeAccountSummaryDto,
  FileCredentialStore
> {
  constructor(options: CommandCodeAccountPoolOptions = {}) {
    const store = options.store ?? new FileCredentialStore()
    super(store, {
      providerId: PROVIDER_ID,
      displayName: 'Command Code',
      poolFile: commandCodePoolPath(),
      keychainService: 'dsh-command-code-pool',
      parsePoolData: parseCommandCodePoolData,
      dedupeKey: commandCodeAccountKey,
      defaultAlias: (credentials, position) => credentials.email
        ?? credentials.userName
        ?? credentials.keyName
        ?? `账号 ${position}`,
      legacyAlias: (stored) => stored.email || stored.userName || stored.keyName || '主账号',
      projectFields: (credentials) => pickDefinedFields(credentials, ACCOUNT_FIELDS),
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => ({
        id,
        alias,
        credentials,
        addedAt,
        isPrimary,
        ...pickDefinedFields(credentials, ACCOUNT_FIELDS),
      }),
      extendSummary: (account, base) => {
        const planLabel = commandCodePlanLabel(account.planId ?? account.credentials.planId)
          ?? account.planLabel
          ?? account.credentials.planLabel
        const email = account.email ?? account.credentials.email
        const keyName = account.keyName ?? account.credentials.keyName
        const cached = getCachedQuotaFor(account.id)
        return {
          ...base,
          ...(email === undefined ? {} : { email }),
          ...(planLabel === undefined ? {} : { planLabel }),
          ...(keyName === undefined ? {} : { keyName }),
          ...pickDefinedFields(account, ['userName', 'organizationName', 'planId', 'userId'] as const),
          ...withOptionalQuota(cached === undefined ? undefined : commandCodePoolQuota(cached)),
        }
      },
      // Keep pre-pool wording so existing missing-credential diagnostics still match.
      emptyMessage: 'Not signed in to Command Code. 请在「设置 → 订阅服务 → Command Code」中添加账号或粘贴 API Key。',
    }, options)
  }

  /** Pick the next key together with the API environment it was issued for. */
  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ account: CommandCodePoolAccount; credentials: CommandCodeCredentials; apiEnv: CommandCodeApiEnv }> {
    const { account, credentials } = await this.getEffectiveAccount(excludeIds, fetchFn)
    return { account, credentials, apiEnv: credentials.apiEnv ?? resolveApiEnv() }
  }
}
