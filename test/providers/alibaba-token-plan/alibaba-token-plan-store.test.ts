import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  AtpCredentialStore,
  AtpSettingsStore,
  ATP_SELECTION_VERSION,
  defaultAtpSettings,
  mergeAtpSettings,
  parseAtpSettings,
  type AtpCredentials,
} from '../../../src/host/providers/alibaba-token-plan/token-store.ts'
import { getAlibabaTokenPlanWebStatus } from '../../../src/host/providers/alibaba-token-plan/routes.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<AtpCredentials> {
  value: AtpCredentials | null = null
  async load(): Promise<AtpCredentials | null> { return this.value }
  async save(value: AtpCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('Atp settings: the tri-state selection', () => {
  it('distinguishes a missing selection from an explicit empty one', () => {
    expect(parseAtpSettings({}).enabledModelIds).toBeNull()
    expect(parseAtpSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('migrates an untouched v1 default once, but preserves every custom or explicit selection', () => {
    const v1Defaults = [
      'auto', 'qwen4-max', 'qwen4-max-preview', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max',
      'qwen3.7-plus', 'qwen3.6-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214',
      'deepseek-v4.1-flash-1017', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
      'glm-5.3', 'glm-5.2',
    ]
    expect(parseAtpSettings({ selectionVersion: 1, enabledModelIds: v1Defaults }).enabledModelIds).toBeNull()
    expect(parseAtpSettings({ enabledModelIds: ['qwen4-max', 'deepseek-v4-pro'] }).enabledModelIds).toEqual(['qwen4-max', 'deepseek-v4-pro'])
    expect(parseAtpSettings({ enabledModelIds: ['qwen4-max'] }).enabledModelIds).toEqual(['qwen4-max'])
    expect(parseAtpSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseAtpSettings({ selectionVersion: 0, enabledModelIds: ['glm-5.3'] }).enabledModelIds).toEqual(['glm-5.3'])
  })
  it('keeps the deployment, the exact effort and null context-override semantics', () => {
    const current = { ...defaultAtpSettings(), contextWindowOverrides: { 'glm-5.3': 512_000 } }
    const next = mergeAtpSettings(current, { deployment: 'alibaba', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: { 'glm-5.3': null } })
    expect(next).toMatchObject({ deployment: 'alibaba', defaultReasoningEffort: 'none', imageDetail: 'high', contextWindowOverrides: {} })
  })
  it('accepts graded efforts and rejects an unknown deployment or effort instead of guessing', () => {
    expect(parseAtpSettings({ deployment: 'payg' }).deployment).toBe('bailian')
    expect(parseAtpSettings({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBe('xhigh')
    expect(parseAtpSettings({ defaultReasoningEffort: 'minimal' }).defaultReasoningEffort).toBe('minimal')
    expect(parseAtpSettings({ defaultReasoningEffort: 'ultra' }).defaultReasoningEffort).toBeNull()
  })
})

describe('Atp settings and credentials on disk', () => {
  it('round-trips through the production writer, including an explicit empty selection', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atp-settings-')); temporary.push(directory)
    const store = new AtpSettingsStore(path.join(directory, 'settings.json'))
    await store.updateSettings({ enabledModelIds: [], deployment: 'alibaba', defaultReasoningEffort: 'high' })
    const restarted = new AtpSettingsStore(path.join(directory, 'settings.json'))
    expect(await restarted.read()).toMatchObject({ enabledModelIds: [], deployment: 'alibaba', defaultReasoningEffort: 'high' })
  })
  it('writes the marker back without touching the stored selection', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atp-settings-')); temporary.push(directory)
    const file = path.join(directory, 'settings.json')
    await fs.writeFile(file, JSON.stringify({ enabledModelIds: ['qwen4-max', 'deepseek-v4-pro'] }), 'utf8')
    const store = new AtpSettingsStore(file)
    expect((await store.read()).enabledModelIds).toEqual(['qwen4-max', 'deepseek-v4-pro'])
    const disk = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
    expect(disk).toMatchObject({ selectionVersion: ATP_SELECTION_VERSION, enabledModelIds: ['qwen4-max', 'deepseek-v4-pro'] })
  })
  it('stores the inference key and the AccessKey pair without leaking either into status', async () => {
    const backend = new MemoryBackend()
    const credentials = new AtpCredentialStore('/tmp/atp-test', backend)
    await credentials.write({ apiKey: 'atp-never-public', accessKeyId: 'AKLT-public-id', secretAccessKey: 'sk-never-public', authenticatedAt: 1 })
    expect((await credentials.read())?.apiKey).toBe('atp-never-public')
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atp-settings-')); temporary.push(directory)
    const settings = new AtpSettingsStore(path.join(directory, 'settings.json'))
    const status = await getAlibabaTokenPlanWebStatus(credentials, settings)
    expect(status.authenticated).toBe(true)
    expect(status.accessKeyConfigured).toBe(true)
    const serialized = JSON.stringify(status)
    expect(serialized).not.toContain('atp-never-public')
    expect(serialized).not.toContain('sk-never-public')
  })
  it('reports a missing AccessKey pair as unconfigured rather than as an empty quota', async () => {
    const backend = new MemoryBackend()
    const credentials = new AtpCredentialStore('/tmp/atp-test', backend)
    await credentials.write({ apiKey: 'atp-key', accessKeyId: null, secretAccessKey: null, authenticatedAt: 1 })
    const settings = new AtpSettingsStore(path.join(os.tmpdir(), 'atp-none.json'))
    const status = await getAlibabaTokenPlanWebStatus(credentials, settings)
    expect(status.accessKeyConfigured).toBe(false)
    // The deployment is readable in principle; it is the missing AccessKey pair, not the
    // deployment, that leaves the card empty.
    expect(status.quotaReadable).toBe(true)
  })
})
