import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  ArkCredentialStore,
  ArkSettingsStore,
  ARK_SELECTION_VERSION,
  defaultArkSettings,
  mergeArkSettings,
  parseArkSettings,
  type ArkCredentials,
} from '../../../src/host/providers/volcengine-ark/token-store.ts'
import { getVolcengineArkWebStatus } from '../../../src/host/providers/volcengine-ark/routes.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<ArkCredentials> {
  value: ArkCredentials | null = null
  async load(): Promise<ArkCredentials | null> { return this.value }
  async save(value: ArkCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('Ark settings: the tri-state selection', () => {
  it('distinguishes a missing selection from an explicit empty one', () => {
    expect(parseArkSettings({}).enabledModelIds).toBeNull()
    expect(parseArkSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('migrates only the unedited pre-release default and preserves explicit choices', () => {
    expect(parseArkSettings({ enabledModelIds: ['ark-code-latest', 'doubao-seed-2.1-pro'] }).enabledModelIds).toBeNull()
    expect(parseArkSettings({ enabledModelIds: ['ark-code-latest'] }).enabledModelIds).toEqual(['ark-code-latest'])
    expect(parseArkSettings({ selectionVersion: ARK_SELECTION_VERSION, enabledModelIds: ['ark-code-latest', 'doubao-seed-2.1-pro'] }).enabledModelIds).toHaveLength(2)
    // The marker is what stops a genuine all-off from being flipped back on.
    expect(parseArkSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('keeps the plan, the exact effort and null context-override semantics', () => {
    const current = { ...defaultArkSettings(), contextWindowOverrides: { 'kimi-k3': 512_000 } }
    const next = mergeArkSettings(current, { plan: 'agent', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: { 'kimi-k3': null } })
    expect(next).toMatchObject({ plan: 'agent', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: {} })
  })
  it('rejects an unknown plan or effort instead of guessing', () => {
    expect(parseArkSettings({ plan: 'payg' }).plan).toBe('coding')
    expect(parseArkSettings({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBeNull()
  })
})

describe('Ark settings and credentials on disk', () => {
  it('round-trips through the production writer, including an explicit empty selection', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-settings-')); temporary.push(directory)
    const store = new ArkSettingsStore(path.join(directory, 'settings.json'))
    await store.updateSettings({ enabledModelIds: [], plan: 'agent', defaultReasoningEffort: 'high' })
    const restarted = new ArkSettingsStore(path.join(directory, 'settings.json'))
    expect(await restarted.read()).toMatchObject({ enabledModelIds: [], plan: 'agent', defaultReasoningEffort: 'high' })
  })
  it('writes the migration marker back through the production writer', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-settings-')); temporary.push(directory)
    const file = path.join(directory, 'settings.json')
    await fs.writeFile(file, JSON.stringify({ enabledModelIds: ['ark-code-latest', 'doubao-seed-2.1-pro'] }), 'utf8')
    const store = new ArkSettingsStore(file)
    expect((await store.read()).enabledModelIds).toBeNull()
    const disk = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    expect(disk).toMatchObject({ selectionVersion: ARK_SELECTION_VERSION, enabledModelIds: null })
  })
  it('stores the inference key and the AccessKey pair without leaking either into status', async () => {
    const backend = new MemoryBackend()
    const credentials = new ArkCredentialStore('/tmp/ark-test', backend)
    await credentials.write({ apiKey: 'ark-never-public', accessKeyId: 'AKLT-public-id', secretAccessKey: 'sk-never-public', authenticatedAt: 1 })
    expect((await credentials.read())?.apiKey).toBe('ark-never-public')
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ark-settings-')); temporary.push(directory)
    const settings = new ArkSettingsStore(path.join(directory, 'settings.json'))
    const status = await getVolcengineArkWebStatus(credentials, settings)
    expect(status.authenticated).toBe(true)
    expect(status.accessKeyConfigured).toBe(true)
    const serialized = JSON.stringify(status)
    expect(serialized).not.toContain('ark-never-public')
    expect(serialized).not.toContain('sk-never-public')
  })
  it('reports a missing AccessKey pair as unconfigured rather than as an empty quota', async () => {
    const backend = new MemoryBackend()
    const credentials = new ArkCredentialStore('/tmp/ark-test', backend)
    await credentials.write({ apiKey: 'ark-key', accessKeyId: null, secretAccessKey: null, authenticatedAt: 1 })
    const settings = new ArkSettingsStore(path.join(os.tmpdir(), 'ark-none.json'))
    const status = await getVolcengineArkWebStatus(credentials, settings)
    expect(status.accessKeyConfigured).toBe(false)
    expect(JSON.stringify(status)).not.toContain('quota')
  })
})
