import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  VERCEL_TOKEN_PASS_SELECTION_VERSION,
  VercelTokenPassCredentialStore,
  VercelTokenPassSettingsStore,
  defaultVercelTokenPassSettings,
  mergeVercelTokenPassSettings,
  parseVercelTokenPassCredentials,
  parseVercelTokenPassSettings,
  type VercelTokenPassCredentials,
} from '../../../src/host/providers/vercel-token-pass/token-store.ts'

const temporary: string[] = []
async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  temporary.push(directory)
  return directory
}
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
      await fs.unlink(path.join(directory, name)).catch(() => undefined)
    }
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<VercelTokenPassCredentials> {
  value: VercelTokenPassCredentials | null = null
  async load(): Promise<VercelTokenPassCredentials | null> { return this.value }
  async save(value: VercelTokenPassCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('Vercel Token Pass settings validation', () => {
  it('defaults to all models, automatic image detail and gateway caching enabled', () => {
    expect(defaultVercelTokenPassSettings()).toEqual({
      enabled: true, enabledModelIds: null, selectionVersion: VERCEL_TOKEN_PASS_SELECTION_VERSION,
      contextWindowOverrides: {}, defaultReasoningEffort: null, imageDetail: 'auto', cacheEnabled: true,
    })
    expect(parseVercelTokenPassSettings(null)).toEqual(defaultVercelTokenPassSettings())
    expect(parseVercelTokenPassSettings({ cacheEnabled: false }).cacheEnabled).toBe(false)
  })

  it('normalizes invalid stored values and keeps only recognized reasoning efforts', () => {
    const parsed = parseVercelTokenPassSettings({
      enabled: 'yes',
      enabledModelIds: [' deepseek/deepseek-v4.1-flash-1017 ', 'deepseek/deepseek-v4.1-flash-1017', '', 42],
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000, 'zai/glm-5.3': -1, 'moonshotai/kimi-k3': 'big' },
      defaultReasoningEffort: 'turbo',
      imageDetail: 'huge',
      cacheEnabled: 'false',
    })
    expect(parsed).toMatchObject({
      enabled: true, enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'],
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
      defaultReasoningEffort: null, imageDetail: 'auto', cacheEnabled: true,
    })
    expect(parseVercelTokenPassSettings({ defaultReasoningEffort: 'none' }).defaultReasoningEffort).toBe('none')
    expect(parseVercelTokenPassSettings({ imageDetail: 'high' }).imageDetail).toBe('high')
  })

  it('merges the cache switch, effort and explicit empty selection without losing the tri-state', () => {
    const current = { ...defaultVercelTokenPassSettings(), enabledModelIds: [], cacheEnabled: false }
    const disabled = mergeVercelTokenPassSettings(current, { enabled: false, enabledModelIds: [] })
    expect(disabled).toMatchObject({ enabled: false, enabledModelIds: [], cacheEnabled: false })
    const enabled = mergeVercelTokenPassSettings(disabled, { cacheEnabled: true, defaultReasoningEffort: 'none', imageDetail: 'high' })
    expect(enabled).toMatchObject({
      enabled: false, enabledModelIds: [], cacheEnabled: true, defaultReasoningEffort: 'none', imageDetail: 'high',
    })
    expect(mergeVercelTokenPassSettings(enabled, { cacheEnabled: false }).cacheEnabled).toBe(false)
    expect(parseVercelTokenPassSettings(enabled).enabledModelIds).toEqual([])
  })
})

describe('Vercel Token Pass credentials and persistence', () => {
  it('refuses empty credentials and round-trips through the encrypted backend', async () => {
    expect(() => parseVercelTokenPassCredentials({ apiKey: '   ' })).toThrow()
    expect(() => parseVercelTokenPassCredentials(null)).toThrow()
    const directory = await temporaryDirectory('vercel-token-pass-store-')
    const backend = new MemoryBackend()
    const store = new VercelTokenPassCredentialStore(path.join(directory, 'credentials.json'), backend)
    expect(await store.read()).toBeNull()
    await store.write({ apiKey: 'vck-test-key', authenticatedAt: 1 })
    expect(await store.read()).toEqual({ apiKey: 'vck-test-key', authenticatedAt: 1 })
    await store.delete()
    expect(await store.read()).toBeNull()
  })

  it('persists settings atomically across store instances', async () => {
    const directory = await temporaryDirectory('vercel-token-pass-settings-')
    const file = path.join(directory, 'settings.json')
    const store = new VercelTokenPassSettingsStore(file)
    expect(await store.read()).toEqual(defaultVercelTokenPassSettings())
    const written = await store.updateSettings({
      enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'], defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
    })
    expect(written).toMatchObject({
      enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'], defaultReasoningEffort: 'none', imageDetail: 'high', cacheEnabled: false,
      contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
    })
    const reread = await new VercelTokenPassSettingsStore(file).read()
    expect(reread).toEqual(written)
    const merged = await store.updateSettings({ enabled: false })
    expect(merged).toMatchObject({ enabled: false, cacheEnabled: false, enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'] })
  })
})
