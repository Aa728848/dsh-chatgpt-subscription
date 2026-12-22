import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configurePoolStorage, resetPoolStorage } from '../../src/host/common/pool-storage.ts'
import type { CredentialGrantRecord, CredentialsRecordSeam } from '../../src/host/common/credentials-compat.ts'
import { createPlatformCredentialStore, describePlatformCredentialPath } from '../../src/host/infra/storage/platform-token-store.ts'
import { FileCredentialStore } from '../../src/host/providers/kimi-code/token-store.ts'

const native = vi.hoisted(() => {
  const calls: string[] = []
  class FakeNative {
    private value: unknown = null
    async load(): Promise<unknown> { calls.push('load'); return this.value }
    async save(value: unknown): Promise<void> { calls.push('save'); this.value = structuredClone(value) }
    async clear(): Promise<void> { calls.push('clear'); this.value = null }
  }
  return { calls, FakeNative }
})

vi.mock('../../src/host/infra/storage/token-store-windows.ts', () => ({ WindowsDpapiCredentialStore: native.FakeNative, WindowsDpapiTokenStore: native.FakeNative }))
vi.mock('../../src/host/infra/storage/token-store-macos.ts', () => ({ MacKeychainCredentialStore: native.FakeNative, MacKeychainTokenStore: native.FakeNative }))
vi.mock('../../src/host/infra/storage/credential-store-secret-service.ts', () => ({ SecretServiceCredentialStore: native.FakeNative }))

class FakeCredentialsSeam implements CredentialsRecordSeam {
  readonly records = new Map<string, CredentialGrantRecord>()
  async readRecord(key: string): Promise<CredentialGrantRecord | undefined> { return this.records.get(key) }
  async modifyRecord(key: string, mutate: (current: CredentialGrantRecord | undefined) => Promise<CredentialGrantRecord | undefined>): Promise<CredentialGrantRecord | undefined> {
    const next = await mutate(this.records.get(key))
    if (next !== undefined) this.records.set(key, next)
    return next
  }
  async deleteRecord(key: string): Promise<void> { this.records.delete(key) }
}

const parseToy = (value: unknown): { secret: string } => ({ secret: String((value as { secret?: unknown }).secret ?? '') })

beforeEach(() => { resetPoolStorage(); native.calls.length = 0 })
afterEach(() => { resetPoolStorage(); vi.restoreAllMocks() })

describe('global credential storage selection', () => {
  it('stores Kimi Code credentials in DSH without touching the desktop keyring', async () => {
    const seam = new FakeCredentialsSeam()
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam, ready: async () => {} })
    const store = new FileCredentialStore('/virtual/kimi-code-credentials.json')
    const credentials = {
      accessToken: 'kimi-access', refreshToken: 'kimi-refresh', expiresAt: 4_000_000_000_000,
      expiresIn: 3600, region: 'mainland-cn' as const,
      oauthHost: 'https://kimi.example', baseUrl: 'https://api.kimi.example',
    }
    await store.write(credentials)
    expect(await store.read()).toMatchObject(credentials)
    expect(native.calls).toEqual([])
    expect(seam.records.size).toBe(1)
    const [key, record] = [...seam.records.entries()][0]!
    expect(key).toMatch(/^dsh-chatgpt-subscription\/platform-[a-f0-9]{64}$/)
    expect(record.kind).toBe('grant')
    expect(record.payload).toMatchObject(credentials)
    await store.delete()
    expect(seam.records.size).toBe(0)
    expect(native.calls).toEqual([])
  })

  it('re-resolves a shared platform store per operation, including simulated Linux', async () => {
    const seam = new FakeCredentialsSeam()
    let mode: 'keyring' | 'credentials' = 'keyring'
    configurePoolStorage({ mode: () => mode, credentials: () => seam, ready: async () => {} })
    const store = createPlatformCredentialStore({
      filePath: '/virtual/cached-credentials.json',
      service: 'cached-line',
      parse: parseToy,
      unsupportedMessage: 'unsupported',
      platform: 'linux',
    })
    await store.save({ secret: 'first' })
    expect(native.calls).toEqual(['save'])
    mode = 'credentials'
    await store.save({ secret: 'second' })
    expect(await store.load()).toEqual({ secret: 'second' })
    expect(native.calls).toEqual(['save'])
    expect(seam.records.size).toBe(1)
    await store.clear()
    expect(await seam.readRecord([...seam.records.keys()][0] ?? 'missing')).toBeUndefined()
    expect(native.calls).toEqual(['save'])
  })

  it('fails closed without the credentials service instead of falling back to the keyring', async () => {
    configurePoolStorage({ mode: () => 'credentials', credentials: () => undefined, ready: async () => {} })
    const store = createPlatformCredentialStore({ filePath: '/virtual/no-service.json', service: 'line', parse: parseToy, unsupportedMessage: 'unsupported', platform: 'linux' })
    await expect(store.load()).rejects.toThrow('凭据存储')
    expect(native.calls).toEqual([])
  })

  it('describes the selected DSH record instead of claiming a keyring path', () => {
    const seam = new FakeCredentialsSeam()
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam, ready: async () => {} })
    const path = describePlatformCredentialPath('/virtual/claude-credentials.json', 'claude')
    expect(path).toMatch(/^credentials:\/\/dsh-chatgpt-subscription\/platform-[a-f0-9]{64}$/)
  })
})
