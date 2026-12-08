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
  credentialsIdentity,
  credentialsLabel,
  isOpenDesignOAuthCredentials,
  parseOpenDesignCredentials,
  type OpenDesignCredentials,
} from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import type { AccountPoolStatusDto } from '../../../shared/account-pool-contracts.ts'
import type { OpenDesignAccountSummaryDto } from '../../../shared/opendesign-contracts.ts'

export type OpenDesignPoolAccount = ModelTrackingPoolAccount<OpenDesignCredentials>
export type OpenDesignPoolStatusDto = AccountPoolStatusDto
export const OPENDESIGN_API_KEY_ENV = 'OPENDESIGN_API_KEY'
export const opendesignPoolPath = (): string => poolStorageFile('opendesign-pool.json')
export const opendesignAccountKey = (credentials: OpenDesignCredentials): string => credentialsIdentity(credentials)
export const parseOpenDesignPoolData = (value: unknown): PoolData<OpenDesignPoolAccount> =>
  parseModelTrackingPoolData(value, 'OpenDesign', parseOpenDesignCredentials)

export interface OpenDesignAccountPoolOptions {
  store?: FileCredentialStore
  backend?: CredentialStore<PoolData<OpenDesignPoolAccount>>
  maxAccounts?: number
}

export class OpenDesignAccountPool extends ModelTrackingAccountPool<
  OpenDesignCredentials,
  OpenDesignAccountSummaryDto,
  FileCredentialStore
> {
  constructor(options: OpenDesignAccountPoolOptions = {}) {
    super(options.store ?? new FileCredentialStore(), {
      providerId: PROVIDER_ID,
      displayName: PROVIDER_NAME,
      label: 'OpenDesign',
      poolFile: opendesignPoolPath(),
      keychainService: 'dsh-opendesign-pool',
      envVar: OPENDESIGN_API_KEY_ENV,
      apiKeyCredentials: (apiKey) => ({ kind: 'api-key', apiKey }),
      parsePoolData: parseOpenDesignPoolData,
      dedupeKey: opendesignAccountKey,
      credentialsLabel,
      extendSummary: (account, base) => {
        const credentials = account.credentials
        const summary: OpenDesignAccountSummaryDto = { ...base, authKind: isOpenDesignOAuthCredentials(credentials) ? 'oauth' : 'api-key' }
        if (isOpenDesignOAuthCredentials(credentials)) {
          if (credentials.user?.email && summary.email === undefined) summary.email = credentials.user.email
          if (credentials.user?.plan) summary.plan = credentials.user.plan
        }
        if (account.lastModelId !== undefined) summary.planLabel = account.lastModelId
        return summary
      },
      backend: options.backend,
      maxAccounts: options.maxAccounts,
    })
  }
}
