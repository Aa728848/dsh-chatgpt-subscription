import { spawn } from 'node:child_process'
import { CredentialReadCache, keyringCredentialIdentity } from '../../common/credential-read-cache.ts'
import type { CredentialStore, TokenStore, StoredOAuthCredentials } from './token-store.ts'
import { CorruptStoredDocumentError, parseStoredCredentials } from './token-store.ts'
import { t } from '../../common/i18n/index.ts'

const DEFAULT_SERVICE = 'dsh-chatgpt-subscription'
const DEFAULT_ACCOUNT = 'oauth'

/**
 * Keychain has no mtime, so a short read cache avoids spawning `security` on
 * every lookup; far below the 60 s polling interval.
 */
const KEYRING_READ_CACHE_TTL_MS = 15_000

/** Login Keychain via `security`; encrypted at rest like Windows DPAPI. */
export class MacKeychainCredentialStore<T> implements CredentialStore<T> {
  readonly storage = { kind: 'macos-keychain', encrypted: true } as const
  /**
   * Keychain lookups spawn `security` and one settings request performs several,
   * so the last read is cached by a short time bucket.
   */
  private readonly cache = new CredentialReadCache<T>(
    () => keyringCredentialIdentity(KEYRING_READ_CACHE_TTL_MS),
  )

  private readonly service: string
  private readonly account: string
  private readonly parse: (value: unknown) => T

  constructor(service: string, account: string, parse: (value: unknown) => T) {
    this.service = service
    this.account = account
    this.parse = parse
    if (process.platform !== 'darwin') throw new Error('macOS Keychain storage requires macOS')
  }

  async load(): Promise<T | null> {
    return this.cache.load(async () => {
      const result = await runSecurity(['find-generic-password', '-a', this.account, '-s', this.service, '-w'])
      if (result.code === 44) return null
      if (result.code !== 0) throw new Error('Keychain credential read failed')
      try {
        return this.parse(parseSecurityPayload(result.stdout))
      } catch {
        throw new CorruptStoredDocumentError(t('storage.keychainPayloadInvalid'))
      }
    })
  }

  async save(value: T): Promise<void> {
    const result = await runSecurity(['add-generic-password', '-a', this.account, '-s', this.service, '-w', JSON.stringify(value), '-U'])
    if (result.code !== 0) throw new Error('Keychain credential write failed')
    this.cache.invalidate()
  }

  async clear(): Promise<void> {
    const result = await runSecurity(['delete-generic-password', '-a', this.account, '-s', this.service])
    if (result.code !== 0 && result.code !== 44) throw new Error('Keychain credential deletion failed')
    this.cache.invalidate()
  }
}

/**
 * `security -w` prints hex when the payload contains non-printable characters;
 * pools may hold localized account names, so accept both forms.
 */
export function parseSecurityPayload(stdout: string): unknown {
  let payload = stdout.replace(/\r?\n$/, '')
  if (/^[0-9a-fA-F]+$/.test(payload) && payload.length % 2 === 0) {
    payload = Buffer.from(payload, 'hex').toString('utf8')
  }
  return JSON.parse(payload) as unknown
}

export class MacKeychainTokenStore extends MacKeychainCredentialStore<StoredOAuthCredentials> implements TokenStore {
  constructor(service = DEFAULT_SERVICE, account = DEFAULT_ACCOUNT) {
    super(service, account, parseStoredCredentials)
  }
}

interface ProcessResult {
  code: number
  stdout: string
}

function runSecurity(args: string[]): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('security', args, {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderrLength = 0
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('Keychain helper timed out'))
    }, 10_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 1 << 20) child.kill()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrLength += chunk.length
      if (stderrLength > 1 << 20) child.kill()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
  })
}
