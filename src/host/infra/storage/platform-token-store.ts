import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore, TokenStore } from './token-store.ts'
import { SecretServiceCredentialStore } from './credential-store-secret-service.ts'
import { platformCredentialRecordKey, SelectableCredentialStore } from './credential-store-selected.ts'
import { poolStorageMode } from '../../common/pool-storage.ts'
import { LinuxFileTokenStore } from './token-store-linux.ts'
import { MacKeychainCredentialStore, MacKeychainTokenStore } from './token-store-macos.ts'
import { WindowsDpapiCredentialStore, WindowsDpapiTokenStore } from './token-store-windows.ts'

export function createPlatformTokenStore(platform: NodeJS.Platform = process.platform): TokenStore {
  if (platform === 'win32') return new WindowsDpapiTokenStore()
  if (platform === 'darwin') return new MacKeychainTokenStore()
  if (platform === 'linux') return new LinuxFileTokenStore()
  throw new Error(`Unsupported platform ${platform}; dsh-chatgpt-subscription supports Windows, macOS, and Linux.`)
}

/** Stable SHA-256 account identifier keyed by the resolved credential file path. */
export function credentialAccountDigest(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

export function describePlatformCredentialPath(filePath: string, service: string, account?: string): string {
  const key = account ?? credentialAccountDigest(filePath)
  if (poolStorageMode() === 'credentials') return `credentials://${platformCredentialRecordKey(service, key)}`
  if (process.platform === 'win32') return `${filePath}.dpapi`
  return `${process.platform === 'darwin' ? 'Keychain: ' : 'Secret Service: '}${service}/${key}`
}

export interface PlatformCredentialStoreOptions<T> {
  readonly filePath: string
  readonly service: string
  readonly parse: (value: unknown) => T
  readonly unsupportedMessage: string
  readonly account?: string
  readonly platform?: NodeJS.Platform
}

/** Select the native store or DSH credentials according to the global storage choice. */
export function createPlatformCredentialStore<T>(options: PlatformCredentialStoreOptions<T>): CredentialStore<T> {
  const platform = options.platform ?? process.platform
  const account = options.account ?? credentialAccountDigest(options.filePath)
  let native: CredentialStore<T>
  if (platform === 'win32') native = new WindowsDpapiCredentialStore(`${options.filePath}.dpapi`, options.parse)
  else if (platform === 'darwin') native = new MacKeychainCredentialStore(options.service, account, options.parse)
  else if (platform === 'linux') native = new SecretServiceCredentialStore(options.service, account, options.parse)
  else throw new Error(options.unsupportedMessage)
  return new SelectableCredentialStore(native, platformCredentialRecordKey(options.service, account), options.parse)
}

const sharedFileOperations = new Map<string, Promise<void>>()

/** Serialize async read-modify-write operations targeting the same resolved path. */
export function serializePathOperation<T>(
  filePath: string,
  operation: () => Promise<T>,
  queue: Map<string, Promise<void>> = sharedFileOperations,
): Promise<T> {
  const key = path.resolve(filePath)
  const previous = queue.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(operation)
  const settled = next.then(() => undefined, () => undefined)
  queue.set(key, settled)
  void settled.finally(() => {
    if (queue.get(key) === settled) queue.delete(key)
  })
  return next
}

let atomicWriteSequence = 0

/** Atomically replace a private file using a sibling temp file and owner-only permissions. */
export async function writeAtomicPrivateFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  atomicWriteSequence += 1
  const tempPath = `${filePath}.tmp.${process.pid}.${atomicWriteSequence}`
  try {
    await fs.writeFile(tempPath, content, { encoding: 'utf8', mode })
    await fs.rename(tempPath, filePath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

export interface VerifiedCredentialStoreConfig<T> {
  readonly filePath: string
  readonly service: string
  readonly parse: (value: unknown) => T
  readonly unsupportedMessage: () => string
  readonly verifyFailedMessage: () => string
  readonly backend?: CredentialStore<T>
}

/** Serialized encrypted credential store with read-back verification on every write. */
export class VerifiedCredentialStore<T> {
  protected readonly filePath: string
  private readonly service: string
  private readonly parse: (value: unknown) => T
  private readonly verifyFailedMessage: () => string
  private readonly backend: CredentialStore<T>

  constructor(config: VerifiedCredentialStoreConfig<T>) {
    this.filePath = config.filePath
    this.service = config.service
    this.parse = config.parse
    this.verifyFailedMessage = config.verifyFailedMessage
    this.backend = config.backend ?? createPlatformCredentialStore({
      filePath: config.filePath,
      service: config.service,
      parse: config.parse,
      unsupportedMessage: config.unsupportedMessage(),
    })
  }

  path(): string {
    return describePlatformCredentialPath(this.filePath, this.service)
  }

  read(): Promise<T | null> {
    return serializePathOperation(this.filePath, () => this.backend.load())
  }

  write(credentials: T): Promise<void> {
    return serializePathOperation(this.filePath, async () => {
      const normalized = this.parse(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) throw new Error(this.verifyFailedMessage())
    })
  }

  delete(): Promise<void> {
    return serializePathOperation(this.filePath, () => this.backend.clear())
  }
}

export interface VerifiedJsonSettingsStoreConfig<T, TPatch> {
  readonly filePath: string
  readonly defaults: () => T
  readonly parse: (value: unknown) => T
  readonly merge: (current: T, patch: TPatch) => T
  readonly verifyFailedMessage: () => string
}

/** Atomic owner-only JSON settings store with per-path serialization and read-back verification. */
export class VerifiedJsonSettingsStore<T, TPatch> {
  protected readonly filePath: string
  private readonly defaults: () => T
  private readonly parse: (value: unknown) => T
  private readonly merge: (current: T, patch: TPatch) => T
  private readonly verifyFailedMessage: () => string

  constructor(config: VerifiedJsonSettingsStoreConfig<T, TPatch>) {
    this.filePath = config.filePath
    this.defaults = config.defaults
    this.parse = config.parse
    this.merge = config.merge
    this.verifyFailedMessage = config.verifyFailedMessage
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<T> {
    try {
      return this.parse(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    } catch {
      return this.defaults()
    }
  }

  async write(settings: T): Promise<void> {
    const normalized = this.parse(settings)
    await writeAtomicPrivateFile(this.filePath, JSON.stringify(normalized, null, 2) + '\n', 0o600)
    const restored = this.parse(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    if (!isDeepStrictEqual(restored, normalized)) throw new Error(this.verifyFailedMessage())
  }

  protected updateSerialized(patch: TPatch): Promise<T> {
    return serializePathOperation(this.filePath, async () => {
      const next = this.merge(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

export function parsePositiveContextOverrides(value: unknown, max = Number.MAX_SAFE_INTEGER): Record<string, number> {
  const overrides: Record<string, number> = {}
  if (!isRecord(value)) return overrides
  for (const [id, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= max) overrides[id] = raw
  }
  return overrides
}

export function parseNullableModelIdList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
}
