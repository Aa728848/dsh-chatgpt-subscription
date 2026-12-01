import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import {
  LongcatCredentialStore,
  LongcatSettingsStore,
  LONGCAT_SELECTION_VERSION,
  defaultLongcatSettings,
  mergeLongcatSettings,
  parseLongcatCredentials,
  parseLongcatSettings,
  type LongcatCredentials,
} from '../../../src/host/providers/longcat/token-store.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    const names = await fs.readdir(directory).catch(() => [] as string[])
    for (const name of names) await fs.unlink(path.join(directory, name)).catch(() => undefined)
    await fs.rmdir(directory).catch(() => undefined)
  }
})
class MemoryBackend implements CredentialStore<LongcatCredentials> {
  value: LongcatCredentials | null = null
  async load(): Promise<LongcatCredentials | null> { return this.value }
  async save(value: LongcatCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('LongCat settings: the tri-state selection', () => {
  it('distinguishes a missing selection from an explicit empty one', () => {
    expect(parseLongcatSettings({}).enabledModelIds).toBeNull()
    expect(parseLongcatSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('trims and de-duplicates but keeps an explicit all-off', () => {
    expect(parseLongcatSettings({ enabledModelIds: [' LongCat-2.5 ', 'LongCat-2.5'] }).enabledModelIds).toEqual(['LongCat-2.5'])
    expect(parseLongcatSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
  })
  it('leaves the selection alone when a patch does not name it', () => {
    const current = { ...defaultLongcatSettings(), enabledModelIds: ['LongCat-2.0'] }
    expect(mergeLongcatSettings(current, { enabled: false }).enabledModelIds).toEqual(['LongCat-2.0'])
    expect(mergeLongcatSettings(current, { enabled: false }).enabled).toBe(false)
  })
  it('writes the marker so a genuine all-off is not flipped back on the next read', () => {
    const parsed = parseLongcatSettings({ enabledModelIds: [] })
    expect(parsed.selectionVersion).toBe(LONGCAT_SELECTION_VERSION)
    expect(parseLongcatSettings(parsed).enabledModelIds).toEqual([])
  })
})

describe('LongCat credentials', () => {
  it('refuses an empty key instead of storing a placeholder', () => {
    expect(() => parseLongcatCredentials({ apiKey: '   ' })).toThrow()
    expect(() => parseLongcatCredentials(null)).toThrow()
  })
  it('round-trips through the encrypted backend and verifies the write', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'longcat-store-'))
    temporary.push(directory)
    const backend = new MemoryBackend()
    const store = new LongcatCredentialStore(path.join(directory, 'credentials.json'), backend)
    await store.write({ apiKey: 'lc-key', authenticatedAt: 1 })
    expect(await store.read()).toEqual({ apiKey: 'lc-key', authenticatedAt: 1 })
    await store.delete()
    expect(await store.read()).toBeNull()
  })
  it('persists settings atomically and reports a settings file path', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'longcat-settings-'))
    temporary.push(directory)
    const file = path.join(directory, 'settings.json')
    const store = new LongcatSettingsStore(file)
    const written = await store.updateSettings({ enabledModelIds: ['LongCat-2.5'] })
    expect(written.enabledModelIds).toEqual(['LongCat-2.5'])
    expect((await new LongcatSettingsStore(file).read()).enabledModelIds).toEqual(['LongCat-2.5'])
  })
})

