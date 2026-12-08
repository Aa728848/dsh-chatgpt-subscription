import { LlmError } from '@deepseek-ai/dsh-llm'
import type { PoolData } from '../../common/account-pool.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  ModelTrackingAccountPool,
  parseModelTrackingPoolData,
  poolStorageFile,
  type ModelTrackingPoolAccount,
} from '../_shared/key-pool.ts'
import {
  FileCredentialStore,
  credentialsExpiresAt,
  credentialsIdentity,
  credentialsLabel,
  isOAuthCredentials,
  parseClinePassCredentials,
  type ClinePassCredentials,
} from './token-store.ts'
import { clinePassNeedsRefresh, isClinePassInvalidGrant, refreshClinePassCredentials } from './oauth.ts'
import { DEFAULT_BASE_URL, PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import type { AccountPoolStatusDto } from '../../../shared/account-pool-contracts.ts'
import type { ClinePassAccountSummaryDto } from '../../../shared/cline-pass-contracts.ts'

export type ClinePassPoolAccount = ModelTrackingPoolAccount<ClinePassCredentials>
export type ClinePassPoolStatusDto = AccountPoolStatusDto
export const CLINE_PASS_API_KEY_ENV = 'CLINE_PASS_API_KEY'
export const clinePassPoolPath = (): string => poolStorageFile('cline-pass-pool.json')
export const clinePassAccountKey = (credentials: ClinePassCredentials): string => credentialsIdentity(credentials)
export const parseClinePassPoolData = (value: unknown): PoolData<ClinePassPoolAccount> =>
  parseModelTrackingPoolData(value, 'Cline Pass', parseClinePassCredentials)

export interface ClinePassAccountPoolOptions {
  store?: FileCredentialStore
  backend?: CredentialStore<PoolData<ClinePassPoolAccount>>
  maxAccounts?: number
  baseURL?: () => string
}

export class ClinePassAccountPool extends ModelTrackingAccountPool<
  ClinePassCredentials,
  ClinePassAccountSummaryDto,
  FileCredentialStore
> {
  constructor(options: ClinePassAccountPoolOptions = {}) {
    super(options.store ?? new FileCredentialStore(), {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      label: 'Cline Pass',
      poolFile: clinePassPoolPath(),
      keychainService: 'dsh-cline-pass-pool',
      envVar: CLINE_PASS_API_KEY_ENV,
      apiKeyCredentials: (apiKey) => ({ kind: 'api-key', apiKey }),
      parsePoolData: parseClinePassPoolData,
      dedupeKey: clinePassAccountKey,
      credentialsLabel,
      expiresAt: credentialsExpiresAt,
      needsRefresh: (credentials, now) => isOAuthCredentials(credentials) && clinePassNeedsRefresh(credentials, now),
      refresh: async (credentials, fetchFn) => {
        if (!isOAuthCredentials(credentials)) return credentials
        const baseURL = credentials.baseURL?.trim() || options.baseURL?.() || DEFAULT_BASE_URL
        try {
          return await refreshClinePassCredentials(fetchFn, credentials, { baseURL })
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
          const statusNote = typeof status === 'number' ? ` (HTTP ${status})` : ''
          if (isClinePassInvalidGrant(error)) {
            throw new LlmError(`Cline Pass sign-in expired; sign in again.${statusNote} ${detail}`, 'AUTH', { status: 401, cause: error })
          }
          throw new LlmError(`Cline Pass token refresh failed: ${detail}`, 'TRANSPORT', { cause: error })
        }
      },
      refreshFailureStatus: (error) => (
        isClinePassInvalidGrant(error)
        || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'AUTH')
          ? 'invalid'
          : undefined
      ),
      authRejectedReason: (credentials) => (
        isOAuthCredentials(credentials) && credentials.refresh.trim() === ''
          ? 'This Cline session has no refresh token; sign in again.'
          : undefined
      ),
      extendSummary: (account, base) => {
        const credentials = account.credentials
        const summary: ClinePassAccountSummaryDto = { ...base, authKind: isOAuthCredentials(credentials) ? 'oauth' : 'api-key' }
        if (isOAuthCredentials(credentials) && credentials.email && summary.email === undefined) summary.email = credentials.email
        if (account.lastModelId !== undefined) summary.planLabel = account.lastModelId
        return summary
      },
      backend: options.backend,
      maxAccounts: options.maxAccounts,
    })
  }
}
