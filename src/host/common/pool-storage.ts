/**
 * Explicit two-value pool storage choice: keyring or DSH credentials. No auto mode,
 * because a pool moving stores looks like data loss; an unusable choice is reported,
 * not substituted.
 */
import { MacKeychainCredentialStore } from '../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore, type SecretServiceAvailability } from '../infra/storage/credential-store-secret-service.ts'
import { WindowsDpapiCredentialStore } from '../infra/storage/token-store-windows.ts'
import { CorruptStoredDocumentError, type CredentialStore } from '../infra/storage/token-store.ts'
import { credentialsRecordKey, type CredentialsRecordSeam } from './credentials-compat.ts'
import { t } from './i18n/index.ts'
import type {
  PoolStorageBackend,
  PoolStorageDto,
  PoolStorageMode,
  PoolStorageUnavailableReason,
} from '../../shared/contracts.ts'

export const DEFAULT_POOL_STORAGE_MODE: PoolStorageMode = 'keyring'

const POOL_RECORD_SCOPE = 'dsh-chatgpt-subscription'

/**
 * Prefix is load-bearing: the seam needs keys starting with a letter, while a
 * sha256 digest may start with a digit and would break activation on the next
 * start. `pool-` leaves the digest stable and Secret Service unaffected.
 */
function poolRecordKey(account: string): string {
  return credentialsRecordKey(POOL_RECORD_SCOPE, `pool-${account}`)
}

/**
 * Read where lines are built; module state avoids threading one deployment-wide
 * choice through every provider constructor.
 */
export interface PoolStorageDefaults {
  mode?: () => PoolStorageMode
  ready?: () => Promise<void>
  /**
   * A getter because the service is not in `inject`; capturing once would send every
   * pool down "no credentials service" for the process lifetime.
   */
  credentials?: () => CredentialsRecordSeam | undefined
  logger?: Pick<Console, 'info' | 'warn'>
}

let defaults: PoolStorageDefaults = { mode: () => DEFAULT_POOL_STORAGE_MODE }

/**
 * Pools re-resolve when the choice revision moves; otherwise a settings switch
 * would keep serving the cached backend until restart.
 */
let revision = 0

export function configurePoolStorage(next: PoolStorageDefaults): void {
  defaults = next.mode === undefined ? { ...next, mode: () => DEFAULT_POOL_STORAGE_MODE } : next
  revision += 1
}

/** Called after the new choice is on disk; pools resolve again on their next read. */
export function poolStorageChanged(): void {
  revision += 1
}

export function poolStorageRevision(): number {
  return revision
}

export function poolStorageMode(): PoolStorageMode {
  return defaults.mode?.() ?? DEFAULT_POOL_STORAGE_MODE
}

/** Single-key stores await settings hydration before choosing their backend. */
export function poolStorageReady(): Promise<void> {
  return defaults.ready?.() ?? Promise.resolve()
}

/**
 * Read the record seam without capturing it: availability is runtime state, and
 * callers must resolve it again after the storage choice changes.
 */
export function poolStorageCredentials(): CredentialsRecordSeam | undefined {
  return defaults.credentials?.()
}

export function resetPoolStorage(): void {
  defaults = { mode: () => DEFAULT_POOL_STORAGE_MODE }
  revision += 1
}

export interface ProbeableKeyringStore<T> extends CredentialStore<T> {
  ping(): Promise<SecretServiceAvailability>
}

export interface PoolStorageRequest<T> {
  mode?: PoolStorageMode
  platform?: NodeJS.Platform
  displayName: string
  poolFile: string
  keychainService: string
  account: string
  parsePoolData: (value: unknown) => T
  credentials?: CredentialsRecordSeam
  logger?: Pick<Console, 'info' | 'warn'>
  keyring?: ProbeableKeyringStore<T>
  /**
   * Test seam for the Windows/macOS store: those constructors refuse to exist on
   * other platforms, which would leave their branches untestable in CI.
   */
  desktopStore?: CredentialStore<T>
}

export interface PoolStorageResolution<T> {
  store: CredentialStore<T>
  storage: PoolStorageDto
}

const BACKEND_LABELS: Record<PoolStorageBackend, string> = {
  keyring: 'desktop keyring (Secret Service)',
  credentials: 'DSH credential store',
  dpapi: 'Windows DPAPI',
  keychain: 'macOS Keychain',
}

export function poolStorageBackendLabel(backend: PoolStorageBackend): string {
  return BACKEND_LABELS[backend]
}

export function poolStorageEncrypted(backend: PoolStorageBackend): boolean {
  return backend === 'keyring' || backend === 'dpapi' || backend === 'keychain'
}

export interface CredentialsRecordMessages {
  invalidRecord: string | (() => string)
  invalidPayload: string | (() => string)
}

function messageOf(message: string | (() => string)): string {
  return typeof message === 'function' ? message() : message
}

/**
 * Stored through the seam's record half: the payload is this plugin's own format.
 * Writes are last-writer-wins because a whole document is saved from one copy;
 * the lock makes the write atomic, not a cross-process transaction.
 */
export class CredentialsRecordStore<T> implements CredentialStore<T> {
  private readonly seam: CredentialsRecordSeam
  private readonly key: string
  private readonly parse: (value: unknown) => T
  private readonly messages?: CredentialsRecordMessages

  constructor(
    seam: CredentialsRecordSeam,
    key: string,
    parse: (value: unknown) => T,
    messages?: CredentialsRecordMessages,
  ) {
    this.seam = seam
    this.key = key
    this.parse = parse
    this.messages = messages
  }

  recordKey(): string {
    return this.key
  }

  async load(): Promise<T | null> {
    const record = await this.seam.readRecord(this.key)
    if (record === undefined) return null
    const messages = this.messages ?? {
      invalidRecord: t('pool.recordInvalid'),
      invalidPayload: t('pool.recordPayloadInvalid'),
    }
    if (record.kind !== 'grant') throw new CorruptStoredDocumentError(messageOf(messages.invalidRecord))
    try {
      return this.parse(record.payload)
    } catch (error) {
      // Corrupt, not unavailable: the next write repairs corruption, while an
      // unresponsive seam must not be read as an empty pool.
      throw new CorruptStoredDocumentError(messageOf(messages.invalidPayload), { cause: error })
    }
  }

  async save(value: T): Promise<void> {
    // The seam only promises a JSON round trip, so normalize before writing:
    // an `undefined` field would vanish and fail write verification on a good save.
    const payload = JSON.parse(JSON.stringify(value)) as unknown
    // `current` is not merged: the caller owns load-modify-save. Writing it back
    // would resurrect accounts this process just deleted.
    await this.seam.modifyRecord(this.key, async () => ({ kind: 'grant', payload }))
  }

  async clear(): Promise<void> {
    await this.seam.deleteRecord(this.key)
  }
}

/**
 * Kept so a bad instruction is reported, not silently substituted: a different
 * store would spread one deployment's accounts and show a backend the user did
 * not choose. Every operation fails with the card's own sentence.
 */
class UnusablePoolStore<T> implements CredentialStore<T> {
  private readonly message: string

  constructor(message: string) {
    this.message = message
  }

  async load(): Promise<T | null> {
    throw new Error(this.message)
  }

  async save(): Promise<void> {
    throw new Error(this.message)
  }

  async clear(): Promise<void> {
    throw new Error(this.message)
  }
}

/** Async because credentials availability is runtime state and the choice may still be loading. */
export async function resolvePoolStorage<T>(request: PoolStorageRequest<T>): Promise<PoolStorageResolution<T>> {
  const platform = request.platform ?? process.platform
  const logger = request.logger ?? defaults.logger ?? console
  await defaults.ready?.()
  const mode = request.mode ?? defaults.mode?.() ?? DEFAULT_POOL_STORAGE_MODE
  const seam = request.credentials ?? defaults.credentials?.()

  if (mode === 'credentials') {
    if (seam === undefined) {
      const reason = t('pool.credentialsUnavailable')
      logger.warn(`[dsh-chatgpt-subscription] ${reason}`)
      return unusable<T>(mode, 'credentials', 'no-credentials-service', reason)
    }
    const store = new CredentialsRecordStore(
      seam,
      poolRecordKey(request.account),
      request.parsePoolData,
    )
    logger.info(`[dsh-chatgpt-subscription] account pool stored in ${BACKEND_LABELS.credentials}`)
    return resolved(store, mode, 'credentials')
  }

  // The platform store: DPAPI, Keychain or Secret Service.
  if (platform === 'win32' || platform === 'darwin') {
    const backend: PoolStorageBackend = platform === 'win32' ? 'dpapi' : 'keychain'
    const store = request.desktopStore ?? (platform === 'win32'
      ? new WindowsDpapiCredentialStore(`${request.poolFile}.dpapi`, request.parsePoolData)
      : new MacKeychainCredentialStore(request.keychainService, request.account, request.parsePoolData))
    logger.info(`[dsh-chatgpt-subscription] account pool stored in ${BACKEND_LABELS[backend]}`)
    return resolved(store, mode, backend)
  }
  if (platform !== 'linux') {
    throw new Error(t('pool.unsupportedPlatform', { provider: request.displayName }))
  }

  const keyring = request.keyring
    ?? new SecretServiceCredentialStore(request.keychainService, request.account, request.parsePoolData)
  const availability = await probeKeyring(keyring)
  if (!availability.available && availability.transient !== true) {
    // No silent fallback: a save must fail with the sentence naming the fix, not
    // succeed invisibly in a store the user did not choose.
    const message = t('pool.keyringUnavailable')
    const reason = availability.reason === undefined ? message : `${message} (${availability.reason})`
    logger.warn(`[dsh-chatgpt-subscription] ${reason}`)
    return unusable<T>(mode, 'keyring', 'keyring-unreachable', reason)
  }
  if (!availability.available) {
    // A timeout or killed helper does not prove the keyring is absent. Keep the
    // selected backend so the next read can recover instead of stopping the line.
    const reason = availability.reason ?? t('storage.secretServiceBusy')
    logger.warn(`[dsh-chatgpt-subscription] Linux Secret Service did not answer; keeping the desktop keyring selected (${reason})`)
  }
  logger.info(`[dsh-chatgpt-subscription] account pool stored in ${BACKEND_LABELS.keyring}`)
  return resolved(keyring, mode, 'keyring')
}

/**
 * A caller backend replaces the STORE, not the choice; deriving policy from the
 * platform avoids describing `{keyring, encrypted:false}`, which cannot exist.
 */
export function poolStorageBackendForPlatform(platform: NodeJS.Platform): PoolStorageBackend {
  if (platform === 'win32') return 'dpapi'
  if (platform === 'darwin') return 'keychain'
  return 'keyring'
}

/** The selected backend without touching a credential, for the global runtime settings page. */
export function describePoolStorageChoice(
  mode: PoolStorageMode,
  platform: NodeJS.Platform = process.platform,
  credentialsAvailable = true,
): PoolStorageDto {
  if (mode === 'credentials') {
    return {
      mode,
      backend: 'credentials',
      encrypted: false,
      ...(credentialsAvailable ? {} : { unavailable: 'no-credentials-service' as const }),
    }
  }
  const backend = poolStorageBackendForPlatform(platform)
  return { mode, backend, encrypted: poolStorageEncrypted(backend) }
}

function resolved<T>(
  store: CredentialStore<T>,
  mode: PoolStorageMode,
  backend: PoolStorageBackend,
): PoolStorageResolution<T> {
  return { store, storage: { mode, backend, encrypted: poolStorageEncrypted(backend) } }
}

function unusable<T>(
  mode: PoolStorageMode,
  backend: PoolStorageBackend,
  unavailable: PoolStorageUnavailableReason,
  message: string,
): PoolStorageResolution<T> {
  return {
    store: new UnusablePoolStore<T>(message),
    storage: { mode, backend, encrypted: poolStorageEncrypted(backend), unavailable },
  }
}

async function probeKeyring<T>(keyring: ProbeableKeyringStore<T>): Promise<SecretServiceAvailability> {
  if (typeof keyring.ping !== 'function') return { available: true }
  return keyring.ping()
}

/** A location, never a credential, derived from the backend that actually won. */
export function describePoolStoragePath(
  platform: NodeJS.Platform,
  poolFile: string,
  storage: PoolStorageDto,
  keychainService: string,
  account: string,
): string {
  if (storage.backend === 'dpapi') return `${poolFile}.dpapi`
  if (storage.backend === 'credentials') return `credentials://${poolRecordKey(account)}`
  return `${platform === 'darwin' ? 'Keychain' : 'Secret Service'}: ${keychainService}/${account}`
}
