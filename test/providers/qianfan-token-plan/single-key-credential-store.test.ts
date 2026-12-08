import { createHash } from 'node:crypto'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  configurePoolStorage,
  poolStorageChanged,
  poolStorageRevision,
  resetPoolStorage,
} from '../../../src/host/common/pool-storage.ts'
import type { CredentialGrantRecord, CredentialsRecordSeam } from '../../../src/host/common/credentials-compat.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import { SingleKeyCredentialStore } from '../../../src/host/providers/_openai-chat/token-store.ts'
import { HostLocaleRuntime, installHostLocale, translate } from '../../../src/host/common/i18n/index.ts'

const keyring = vi.hoisted(() => {
  const calls: string[] = []
  const documents = new Map<string, unknown>()
  let loadGate: Promise<void> | undefined

  class FakeKeyring {
    private readonly identity: string
    private readonly parse: (value: unknown) => unknown

    constructor(...args: unknown[]) {
      this.identity = args.slice(0, -1).map(String).join('|')
      this.parse = args.at(-1) as (value: unknown) => unknown
      calls.push('construct')
    }

    async load(): Promise<unknown> {
      calls.push('load')
      await loadGate
      const document = documents.get(this.identity)
      return document === undefined ? null : this.parse(document)
    }

    async save(value: unknown): Promise<void> {
      calls.push('save')
      documents.set(this.identity, structuredClone(value))
    }

    async clear(): Promise<void> {
      calls.push('clear')
      documents.delete(this.identity)
    }
  }

  return {
    calls,
    documents,
    FakeKeyring,
    reset(): void {
      calls.length = 0
      documents.clear()
      loadGate = undefined
    },
    blockLoads(gate: Promise<void>): void { loadGate = gate },
  }
})

vi.mock('../../../src/host/infra/storage/token-store-windows.ts', () => ({ WindowsDpapiCredentialStore: keyring.FakeKeyring }))
vi.mock('../../../src/host/infra/storage/token-store-macos.ts', () => ({ MacKeychainCredentialStore: keyring.FakeKeyring }))
vi.mock('../../../src/host/infra/storage/credential-store-secret-service.ts', () => ({ SecretServiceCredentialStore: keyring.FakeKeyring }))

interface TestCredentials {
  apiKey: string
  authenticatedAt: number
}

function parseCredentials(value: unknown): TestCredentials {
  const record = value as Partial<TestCredentials> | null
  if (typeof record !== 'object' || record === null || typeof record.apiKey !== 'string') {
    throw new Error('invalid credentials')
  }
  return {
    apiKey: record.apiKey.trim(),
    authenticatedAt: typeof record.authenticatedAt === 'number' ? record.authenticatedAt : 0,
  }
}

const config = { providerId: 'qianfan-token-plan', providerLabel: 'Qianfan', parse: parseCredentials }

class FakeCredentialsSeam implements CredentialsRecordSeam {
  readonly records = new Map<string, CredentialGrantRecord>()
  readonly calls: string[] = []

  private checkKey(key: string): void {
    const segments = key.split('/')
    if (segments.length !== 2 || !segments.every(segment => /^[a-z][a-z0-9-]*$/.test(segment))) {
      throw new TypeError(`invalid credential key: ${key}`)
    }
  }

  async readRecord(key: string): Promise<CredentialGrantRecord | undefined> {
    this.checkKey(key)
    this.calls.push('read')
    return this.records.get(key)
  }

  async modifyRecord(
    key: string,
    mutate: (current: CredentialGrantRecord | undefined) => Promise<CredentialGrantRecord | undefined>,
  ): Promise<CredentialGrantRecord | undefined> {
    this.checkKey(key)
    this.calls.push('modify')
    const next = await mutate(this.records.get(key))
    if (next !== undefined) this.records.set(key, next)
    return next
  }

  async deleteRecord(key: string): Promise<void> {
    this.checkKey(key)
    this.calls.push('delete')
    this.records.delete(key)
  }
}

class MemoryBackend implements CredentialStore<TestCredentials> {
  value: TestCredentials | null = null

  async load(): Promise<TestCredentials | null> { return this.value }
  async save(value: TestCredentials): Promise<void> { this.value = structuredClone(value) }
  async clear(): Promise<void> { this.value = null }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error('condition did not settle')
}

function recordKey(filePath: string): string {
  const digest = createHash('sha256').update(path.resolve(filePath)).digest('hex')
  return `dsh-chatgpt-subscription/single-key-${digest}`
}

beforeEach(() => keyring.reset())
afterEach(() => {
  installHostLocale(undefined)
  resetPoolStorage()
  keyring.reset()
})

describe('single-key credential storage selection', () => {
  const filePath = '/virtual/qianfan-credentials.json'
  const first: TestCredentials = { apiKey: 'first-key', authenticatedAt: 1 }
  const second: TestCredentials = { apiKey: 'second-key', authenticatedAt: 2 }

  it('round-trips, reports and deletes a credential record without touching the keyring', async () => {
    const seam = new FakeCredentialsSeam()
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam })
    const store = new SingleKeyCredentialStore(config, filePath)
    const key = recordKey(filePath)

    expect(await store.read()).toBeNull()
    expect(store.path()).toBe(`credentials://${key}`)
    await store.write({ ...first, apiKey: '  first-key  ' })
    expect(seam.records.get(key)).toEqual({ kind: 'grant', payload: first })
    expect(await store.read()).toEqual(first)
    await store.delete()
    expect(await store.read()).toBeNull()
    expect(seam.records.has(key)).toBe(false)
    expect(keyring.calls).toEqual([])
  })

  it('fails every operation when credentials are selected but the seam is missing', async () => {
    configurePoolStorage({ mode: () => 'credentials', credentials: () => undefined })
    const store = new SingleKeyCredentialStore(config, filePath)

    await expect(store.read()).rejects.toThrow()
    await expect(store.write(first)).rejects.toThrow()
    await expect(store.delete()).rejects.toThrow()
    expect(store.path()).toBe(`credentials://${recordKey(filePath)}`)
    expect(keyring.calls).toEqual([])
  })

  it('resolves a cached backend error in the locale active at failure time', async () => {
    const seam = new FakeCredentialsSeam()
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam })
    const store = new SingleKeyCredentialStore(config, filePath)
    await store.write(first)
    seam.records.set(recordKey(filePath), { kind: 'api-key' } as never)
    const locale = new HostLocaleRuntime()
    installHostLocale(locale)

    locale.set('en')
    await expect(store.read()).rejects.toThrow(translate('en', 'sc.credentialRecordInvalid'))
    locale.set('ru')
    await expect(store.read()).rejects.toThrow(translate('ru', 'sc.credentialRecordInvalid'))
  })

  it('switches backend on revision without migrating or reading the other store', async () => {
    const seam = new FakeCredentialsSeam()
    const credentials = vi.fn(() => seam)
    configurePoolStorage({ mode: () => 'keyring', credentials })
    const store = new SingleKeyCredentialStore(config, filePath)

    await store.write(first)
    expect(await store.read()).toEqual(first)
    expect(credentials).not.toHaveBeenCalled()
    expect(seam.records.size).toBe(0)

    configurePoolStorage({ mode: () => 'credentials', credentials })
    keyring.calls.length = 0
    expect(await store.read()).toBeNull()
    await store.write(second)
    expect(await store.read()).toEqual(second)
    expect(keyring.calls).toEqual([])
    expect(seam.records.get(recordKey(filePath))).toEqual({ kind: 'grant', payload: second })

    configurePoolStorage({ mode: () => 'keyring', credentials })
    expect(await store.read()).toEqual(first)
    expect(seam.records.get(recordKey(filePath))).toEqual({ kind: 'grant', payload: second })
  })

  it('resolves a seam mounted after the choice revision changes', async () => {
    let seam: FakeCredentialsSeam | undefined
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam })
    const store = new SingleKeyCredentialStore(config, filePath)
    await expect(store.read()).rejects.toThrow()

    seam = new FakeCredentialsSeam()
    poolStorageChanged()
    await store.write(first)
    expect(await store.read()).toEqual(first)
    expect(keyring.calls).toEqual([])
  })

  it('recovers when the seam mounts without a choice revision change', async () => {
    let seam: FakeCredentialsSeam | undefined
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam })
    const revision = poolStorageRevision()
    const store = new SingleKeyCredentialStore(config, filePath)

    await expect(store.read()).rejects.toThrow()
    seam = new FakeCredentialsSeam()
    await store.write(first)
    expect(await store.read()).toEqual(first)

    expect(poolStorageRevision()).toBe(revision)
    expect(seam.records.get(recordKey(filePath))).toEqual({ kind: 'grant', payload: first })
    expect(keyring.calls).toEqual([])
  })

  it('keeps reusing the keyring backend while the choice revision is unchanged', async () => {
    const credentials = vi.fn(() => new FakeCredentialsSeam())
    configurePoolStorage({ mode: () => 'keyring', credentials })
    const store = new SingleKeyCredentialStore(config, filePath)

    expect(await store.read()).toBeNull()
    expect(await store.read()).toBeNull()

    expect(keyring.calls).toEqual(['construct', 'load', 'load'])
    expect(credentials).not.toHaveBeenCalled()
  })

  it('uses the choice that is current after settings hydration finishes', async () => {
    const hydration = deferred()
    const seam = new FakeCredentialsSeam()
    let mode: 'keyring' | 'credentials' = 'keyring'
    const ready = vi.fn(async () => { await hydration.promise })
    configurePoolStorage({ mode: () => mode, credentials: () => seam, ready })
    const store = new SingleKeyCredentialStore(config, filePath)

    const pending = store.read()
    await flushUntil(() => ready.mock.calls.length === 1)
    mode = 'credentials'
    poolStorageChanged()
    hydration.resolve()

    expect(await pending).toBeNull()
    expect(seam.calls).toEqual(['read'])
    expect(keyring.calls).toEqual([])
  })

  it('keeps an explicit backend independent of pool storage settings', async () => {
    const backend = new MemoryBackend()
    const ready = vi.fn(() => new Promise<void>(() => undefined))
    configurePoolStorage({ mode: () => 'credentials', credentials: () => undefined, ready })
    const store = new SingleKeyCredentialStore(config, filePath, backend)

    await store.write(first)
    expect(await store.read()).toEqual(first)
    await store.delete()
    expect(await store.read()).toBeNull()
    expect(ready).not.toHaveBeenCalled()
  })

  it('serializes a mode switch behind an in-flight operation on the same path', async () => {
    const gate = deferred()
    const seam = new FakeCredentialsSeam()
    configurePoolStorage({ mode: () => 'keyring', credentials: () => seam })
    const store = new SingleKeyCredentialStore(config, filePath)
    keyring.blockLoads(gate.promise)

    const writing = store.write(first)
    await flushUntil(() => keyring.calls.includes('load'))
    configurePoolStorage({ mode: () => 'credentials', credentials: () => seam })
    const reading = store.read()
    await Promise.resolve()
    expect(seam.calls).toEqual([])

    gate.resolve()
    await writing
    expect(await reading).toBeNull()
    expect(seam.calls).toEqual(['read'])
    expect(keyring.documents.size).toBe(1)
  })
})
