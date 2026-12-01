import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  TOKENHUB_SELECTION_VERSION,
  TokenHubCredentialStore,
  TokenHubSettingsStore,
  defaultTokenHubSettings,
  mergeTokenHubSettings,
  parseTokenHubSettings,
  parseTokenHubCredentials,
  type TokenHubCredentials,
} from '../../../src/host/providers/tencent-tokenhub/token-store.ts'
import { getTencentTokenHubWebStatus } from '../../../src/host/providers/tencent-tokenhub/routes.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<TokenHubCredentials> {
  value: TokenHubCredentials | null = null
  async load(): Promise<TokenHubCredentials | null> { return this.value }
  async save(value: TokenHubCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('TokenHub settings: the tri-state selection', () => {
  it('distinguishes a missing selection from an explicit empty one', () => {
    expect(parseTokenHubSettings({}).enabledModelIds).toBeNull()
    expect(parseTokenHubSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('keeps the deployment, the effort and null context-override semantics', () => {
    const current = { ...defaultTokenHubSettings(), contextWindowOverrides: { 'glm-5.3': 512_000 } }
    const next = mergeTokenHubSettings(current, { deployment: 'intl', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: { 'glm-5.3': null } })
    expect(next).toMatchObject({ deployment: 'intl', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: {} })
  })
  it('rejects an unknown deployment or effort instead of guessing', () => {
    expect(parseTokenHubSettings({ deployment: 'payg' }).deployment).toBe('cn')
    expect(parseTokenHubSettings({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBeNull()
  })
})

describe('TokenHub settings and credentials on disk', () => {
  it('round-trips through the production writer, including an explicit empty selection', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenhub-settings-')); temporary.push(directory)
    const store = new TokenHubSettingsStore(path.join(directory, 'settings.json'))
    await store.updateSettings({ enabledModelIds: [], deployment: 'intl', defaultReasoningEffort: 'high' })
    const restarted = new TokenHubSettingsStore(path.join(directory, 'settings.json'))
    expect(await restarted.read()).toMatchObject({ enabledModelIds: [], deployment: 'intl', defaultReasoningEffort: 'high', selectionVersion: TOKENHUB_SELECTION_VERSION })
  })
  it('stores the plan key and the account pair without leaking either into status', async () => {
    const backend = new MemoryBackend()
    const credentials = new TokenHubCredentialStore('/tmp/tokenhub-test', backend)
    await credentials.write({ apiKey: 'sk-tp-never-public', secretId: 'AKIDpublicid', secretKey: 'sk-never-public', authenticatedAt: 1 })
    expect((await credentials.read())?.apiKey).toBe('sk-tp-never-public')
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenhub-settings-')); temporary.push(directory)
    const settings = new TokenHubSettingsStore(path.join(directory, 'settings.json'))
    const status = await getTencentTokenHubWebStatus(credentials, settings)
    expect(status.authenticated).toBe(true)
    expect(status.secretKeyConfigured).toBe(true)
    const serialized = JSON.stringify(status)
    expect(serialized).not.toContain('sk-tp-never-public')
    expect(serialized).not.toContain('sk-never-public')
  })
  it('reports a missing SecretId pair as unconfigured rather than as an empty quota', async () => {
    const backend = new MemoryBackend()
    const credentials = new TokenHubCredentialStore('/tmp/tokenhub-test', backend)
    await credentials.write({ apiKey: 'sk-tp-key', secretId: null, secretKey: null, authenticatedAt: 1 })
    const settings = new TokenHubSettingsStore(path.join(os.tmpdir(), 'tokenhub-none.json'))
    const status = await getTencentTokenHubWebStatus(credentials, settings)
    expect(status.secretKeyConfigured).toBe(false)
    expect(JSON.stringify(status)).not.toContain('quota')
  })
  it('rejects a credential payload with no inference key', () => {
    expect(() => parseTokenHubCredentials({ secretId: 'a', secretKey: 'b' })).toThrow()
  })
})