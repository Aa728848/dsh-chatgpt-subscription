import { createHash } from 'node:crypto'
import { t } from '../../common/i18n/index.ts'
import { credentialsRecordKey } from '../../common/credentials-compat.ts'
import {
  CredentialsRecordStore,
  poolStorageCredentials,
  poolStorageMode,
  poolStorageReady,
} from '../../common/pool-storage.ts'
import type { CredentialStore } from './token-store.ts'

const CREDENTIAL_RECORD_SCOPE = 'dsh-chatgpt-subscription'

/** One DSH credential record per platform credential, independent of the native keyring account id. */
export function platformCredentialRecordKey(service: string, account: string): string {
  const digest = createHash('sha256').update(service).update('\0').update(account).digest('hex')
  return credentialsRecordKey(CREDENTIAL_RECORD_SCOPE, `platform-${digest}`)
}

/**
 * Platform credentials follow the global storage choice on every operation. The native store
 * is constructed eagerly to preserve its platform checks and test seams, but credentials mode
 * never calls it, so Linux hosts without Secret Service can read and write DSH records.
 */
export class SelectableCredentialStore<T> implements CredentialStore<T> {
  private readonly native: CredentialStore<T>
  private readonly recordKey: string
  private readonly parse: (value: unknown) => T

  constructor(native: CredentialStore<T>, recordKey: string, parse: (value: unknown) => T) {
    this.native = native
    this.recordKey = recordKey
    this.parse = parse
  }

  private async backend(): Promise<CredentialStore<T>> {
    await poolStorageReady()
    if (poolStorageMode() !== 'credentials') return this.native
    const seam = poolStorageCredentials()
    if (seam === undefined) throw new Error(t('sc.credentialsServiceUnavailable'))
    return new CredentialsRecordStore(seam, this.recordKey, this.parse, {
      invalidRecord: t('sc.credentialRecordInvalid'),
      invalidPayload: t('sc.credentialRecordPayloadInvalid'),
    })
  }

  async load(): Promise<T | null> {
    return (await this.backend()).load()
  }

  async save(value: T): Promise<void> {
    await (await this.backend()).save(value)
  }

  async clear(): Promise<void> {
    await (await this.backend()).clear()
  }
}
