import { createHash } from 'node:crypto'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { arb, assertAsyncProperty } from './fast-pbt.ts'
import { configurePoolStorage, resetPoolStorage } from '../../src/host/common/pool-storage.ts'
import type { CredentialGrantRecord, CredentialsRecordSeam } from '../../src/host/common/credentials-compat.ts'
import { SingleKeyCredentialStore } from '../../src/host/providers/_openai-chat/token-store.ts'

const keyring = vi.hoisted(() => {
  const calls: string[] = []
  const documents = new Map<string, unknown>()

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

  return { calls, documents, FakeKeyring }
})

vi.mock('../../src/host/infra/storage/token-store-windows.ts', () => ({ WindowsDpapiCredentialStore: keyring.FakeKeyring }))
vi.mock('../../src/host/infra/storage/token-store-macos.ts', () => ({ MacKeychainCredentialStore: keyring.FakeKeyring }))
vi.mock('../../src/host/infra/storage/credential-store-secret-service.ts', () => ({ SecretServiceCredentialStore: keyring.FakeKeyring }))

interface TestCredentials {
  apiKey: string
  authenticatedAt: number
}

type Step = {
  mode: 'keyring' | 'credentials'
  seam: 0 | 1 | 2
  reconfigure: boolean
  operation: 'read' | 'write' | 'delete'
}

class FakeCredentialsSeam implements CredentialsRecordSeam {
  readonly records = new Map<string, CredentialGrantRecord>()
  readonly calls: string[] = []

  async readRecord(key: string): Promise<CredentialGrantRecord | undefined> {
    this.calls.push('read')
    return this.records.get(key)
  }

  async modifyRecord(
    key: string,
    mutate: (current: CredentialGrantRecord | undefined) => Promise<CredentialGrantRecord | undefined>,
  ): Promise<CredentialGrantRecord | undefined> {
    this.calls.push('modify')
    const next = await mutate(this.records.get(key))
    if (next !== undefined) this.records.set(key, next)
    return next
  }

  async deleteRecord(key: string): Promise<void> {
    this.calls.push('delete')
    this.records.delete(key)
  }
}

function parseCredentials(value: unknown): TestCredentials {
  const record = value as Partial<TestCredentials> | null
  if (typeof record !== 'object' || record === null || typeof record.apiKey !== 'string') {
    throw new Error('invalid credentials')
  }
  return { apiKey: record.apiKey, authenticatedAt: record.authenticatedAt ?? 0 }
}

let sequence = 0

afterEach(() => {
  resetPoolStorage()
  keyring.calls.length = 0
  keyring.documents.clear()
})

describe('single-key storage mode state machine', () => {
  it('PROVES arbitrary mode, revision and seam sequences never fall back silently', async () => {
    const stepArb = arb.record({
      mode: arb.constantFrom<'keyring' | 'credentials'>('keyring', 'credentials'),
      seam: arb.constantFrom<0 | 1 | 2>(0, 1, 2),
      reconfigure: arb.boolean(),
      operation: arb.constantFrom<'read' | 'write' | 'delete'>('read', 'write', 'delete'),
    })

    await assertAsyncProperty(
      arb.array(stepArb, { minLength: 1, maxLength: 12 }),
      async (steps) => {
        keyring.calls.length = 0
        keyring.documents.clear()
        const seams = [new FakeCredentialsSeam(), new FakeCredentialsSeam()] as const
        let mode: Step['mode'] = 'keyring'
        let currentSeam: FakeCredentialsSeam | undefined
        const credentials = vi.fn(() => currentSeam)
        const filePath = `/virtual/single-key-pbt-${sequence++}.json`
        const key = `dsh-chatgpt-subscription/single-key-${createHash('sha256').update(path.resolve(filePath)).digest('hex')}`
        const store = new SingleKeyCredentialStore({
          providerId: 'qianfan-token-plan',
          providerLabel: 'Qianfan',
          parse: parseCredentials,
        }, filePath)
        let keyringValue: TestCredentials | null = null
        const credentialsValues = new Map<FakeCredentialsSeam, TestCredentials | null>()

        try {
          configurePoolStorage({ mode: () => mode, credentials })
          for (const [index, step] of steps.entries()) {
            mode = step.mode
            currentSeam = step.seam === 0 ? undefined : seams[step.seam - 1]
            if (step.reconfigure) configurePoolStorage({ mode: () => mode, credentials })
            const keyringCalls = keyring.calls.length
            const seamCalls = seams.map(seam => seam.calls.length)
            const value: TestCredentials = { apiKey: `key-${index}`, authenticatedAt: index }
            const unavailable = mode === 'credentials' && currentSeam === undefined

            if (mode === 'credentials') {
              expect(store.path()).toBe(`credentials://${key}`)
            } else {
              expect(store.path()).not.toContain('credentials://')
            }

            if (unavailable) {
              const operation = step.operation === 'read' ? store.read()
                : step.operation === 'write' ? store.write(value) : store.delete()
              await expect(operation).rejects.toThrow()
              expect(keyring.calls).toHaveLength(keyringCalls)
              expect(seams.map(seam => seam.calls.length)).toEqual(seamCalls)
              expect(seams.map(seam => seam.records.has(key))).toEqual(
                seams.map(seam => (credentialsValues.get(seam) ?? null) !== null),
              )
              credentials.mockClear()
              continue
            }

            if (step.operation === 'read') {
              const credentialsValue = currentSeam === undefined ? null : credentialsValues.get(currentSeam) ?? null
              expect(await store.read()).toEqual(mode === 'credentials' ? credentialsValue : keyringValue)
            } else if (step.operation === 'write') {
              await store.write(value)
              if (mode === 'credentials' && currentSeam !== undefined) credentialsValues.set(currentSeam, value)
              else keyringValue = value
            } else {
              await store.delete()
              if (mode === 'credentials' && currentSeam !== undefined) credentialsValues.set(currentSeam, null)
              else keyringValue = null
            }

            if (mode === 'credentials') {
              expect(keyring.calls).toHaveLength(keyringCalls)
              expect(credentials).toHaveBeenCalledTimes(1)
              expect(seams.map(seam => seam.records.has(key))).toEqual(
                seams.map(seam => (credentialsValues.get(seam) ?? null) !== null),
              )
            } else {
              expect(credentials).not.toHaveBeenCalled()
              expect(seams.map(seam => seam.calls.length)).toEqual(seamCalls)
              expect(seams.map(seam => seam.records.has(key))).toEqual(
                seams.map(seam => (credentialsValues.get(seam) ?? null) !== null),
              )
            }
            credentials.mockClear()
          }
        } finally {
          resetPoolStorage()
        }
      },
      { numRuns: 80, seed: 0x51_6e_6b_65 },
    )
  })
})
