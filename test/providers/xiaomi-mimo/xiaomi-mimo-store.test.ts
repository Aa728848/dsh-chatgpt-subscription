import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  XiaomiMimoCredentialStore,
  XiaomiMimoSettingsStore,
  defaultXiaomiMimoSettings,
  mergeXiaomiMimoSettings,
  parseXiaomiMimoSettings,
  type XiaomiMimoCredentials,
} from '../../../src/host/providers/xiaomi-mimo/token-store.ts'
import { getXiaomiMimoTokenPlanWebStatus } from '../../../src/host/providers/xiaomi-mimo/routes.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<XiaomiMimoCredentials> {
  value: XiaomiMimoCredentials | null = null
  async load(): Promise<XiaomiMimoCredentials | null> { return this.value }
  async save(value: XiaomiMimoCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}
async function stores() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaomi-mimo-')); temporary.push(directory)
  return {
    store: new XiaomiMimoCredentialStore(path.join(directory, 'credentials.json'), new MemoryBackend()),
    settingsStore: new XiaomiMimoSettingsStore(path.join(directory, 'settings.json')),
  }
}

describe('Xiaomi MiMo Token Plan settings and credentials', () => {
  it('defaults to the China host with the shipped selection, not an all-off one', () => {
    const settings = defaultXiaomiMimoSettings()
    expect(settings.region).toBe('cn')
    expect(settings.enabledModelIds).toBeNull()
    expect(settings.enabled).toBe(true)
    expect(settings.selectionVersion).toBe(1)
  })

  it('reads an unknown region back as the default instead of failing the whole document', () => {
    expect(parseXiaomiMimoSettings({ region: 'mars' }).region).toBe('cn')
    expect(parseXiaomiMimoSettings({ region: 'sgp' }).region).toBe('sgp')
    expect(parseXiaomiMimoSettings({ region: 'ams' }).region).toBe('ams')
    expect(parseXiaomiMimoSettings({}).region).toBe('cn')
  })

  it('keeps an explicit empty selection empty across a merge', () => {
    const current = parseXiaomiMimoSettings({ enabledModelIds: null })
    const next = mergeXiaomiMimoSettings(current, { enabledModelIds: [] })
    expect(next.enabledModelIds).toEqual([])
    expect(mergeXiaomiMimoSettings(next, { enabled: false }).enabledModelIds).toEqual([])
  })

  it('merges a region change without dropping context-window overrides', () => {
    const current = parseXiaomiMimoSettings({ contextWindowOverrides: { 'mimo-v2.6-pro': 262_144 } })
    const next = mergeXiaomiMimoSettings(current, { region: 'sgp' })
    expect(next.region).toBe('sgp')
    expect(next.contextWindowOverrides['mimo-v2.6-pro']).toBe(262_144)
  })

  it('round-trips the encrypted credential store and refuses an empty key', async () => {
    const { store } = await stores()
    expect(await store.read()).toBeNull()
    await store.write({ apiKey: 'tp-test-key', authenticatedAt: 1 })
    expect(await store.read()).toEqual({ apiKey: 'tp-test-key', authenticatedAt: 1 })
    await store.delete()
    expect(await store.read()).toBeNull()
    await expect(store.write({ apiKey: '  ', authenticatedAt: 1 })).rejects.toThrow()
  })

  it('reports the region, its host, and that no quota interface exists', async () => {
    const { store, settingsStore } = await stores()
    await settingsStore.updateSettings({ region: 'ams' })
    const status = await getXiaomiMimoTokenPlanWebStatus(store, settingsStore, { serving: true, conflict: null })
    expect(status.region).toBe('ams')
    expect(status.baseUrl).toBe('https://token-plan-ams.xiaomimimo.com/v1')
    expect(status.quotaSupported).toBe(false)
    expect(status.authenticated).toBe(false)
    expect(status.models.length).toBeGreaterThan(0)
  })
})
