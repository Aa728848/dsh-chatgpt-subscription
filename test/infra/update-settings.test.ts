import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeRegistry, UpdateSettingsStore } from '../../src/host/infra/hub/update-settings.ts'

const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    for (const file of await readdir(directory)) await unlink(join(directory, file))
    await rmdir(directory)
  }
})

async function storePair() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-update-settings-'))
  directories.push(directory)
  const settings = join(directory, 'settings.json')
  const state = join(directory, 'state.json')
  return { settings, state, store: new UpdateSettingsStore(settings, state) }
}

describe('automatic update registry validation', () => {
  it('normalizes an empty value and an http(s) registry', () => {
    expect(normalizeRegistry('')).toBeNull()
    expect(normalizeRegistry(null)).toBeNull()
    expect(normalizeRegistry('https://registry.npmmirror.com')).toBe('https://registry.npmmirror.com/')
    expect(normalizeRegistry('http://registry.internal/npm')).toBe('http://registry.internal/npm/')
  })

  it.each([
    'file:///tmp/npm',
    'https://user:secret@registry.example/',
    'https://registry.example/?token=secret',
    'https://registry.example/#fragment',
    'not a url',
  ])('rejects an unsafe or malformed registry %s', (value) => {
    expect(() => normalizeRegistry(value)).toThrow()
  })
})

describe('automatic update persistence', () => {
  it('materializes complete idle defaults before any state file exists', async () => {
    const pair = await storePair()
    await pair.store.hydrate()
    expect(pair.store.settings()).toEqual({ enabled: false, registry: null, intervalMs: 21_600_000 })
    const idle = {
      operationId: 0, bootId: '', trigger: null, phase: 'idle', current: null, latest: null, target: null,
      registryUsed: null, registryIsDefault: false, checkedAt: null, finishedAt: null, outcomeCode: null,
      outcomeFrom: null, outcomeTo: null, activeSessions: null, rollback: null, restoredVersion: null,
      localDshVersion: null, requirements: [], message: null, quarantineRegistry: null, quarantineTarget: null,
    }
    expect(pair.store.state()).toEqual(idle)
    await pair.store.updateState({ phase: 'scheduled' })
    expect(JSON.parse(await readFile(pair.state, 'utf8'))).toEqual({ ...idle, phase: 'scheduled' })
  })

  it('restores settings and the latest result independently', async () => {
    const pair = await storePair()
    await pair.store.updateSettings({ enabled: true, registry: 'https://registry.npmmirror.com' })
    await pair.store.updateState({
      operationId: 4, bootId: 'boot', phase: 'failed', current: '1.0.0', target: '2.0.0',
      outcomeCode: 'install-failed', outcomeFrom: '1.0.0', outcomeTo: '2.0.0', rollback: 'restored', restoredVersion: '1.0.0',
    })
    const restored = new UpdateSettingsStore(pair.settings, pair.state)
    await restored.hydrate()
    expect(restored.settings()).toEqual({ enabled: true, registry: 'https://registry.npmmirror.com/', intervalMs: 21_600_000 })
    expect(restored.state()).toMatchObject({
      operationId: 4, phase: 'failed', outcomeCode: 'install-failed', rollback: 'restored', restoredVersion: '1.0.0',
    })
    await restored.updateState({ phase: 'scheduled' })
    expect(restored.settings().enabled).toBe(true)
    expect(restored.settings().registry).toBe('https://registry.npmmirror.com/')
  })

  it('clears an invalid hydrated registry and disables automation', async () => {
    const pair = await storePair()
    await writeFile(pair.settings, JSON.stringify({ enabled: true, registry: 'https://user:secret@registry.example/' }), 'utf8')
    const restored = new UpdateSettingsStore(pair.settings, pair.state)
    await restored.hydrate()
    expect(restored.settings()).toEqual({ enabled: false, registry: null, intervalMs: 21_600_000 })
    expect(restored.state().outcomeCode).toBe('automatic-unavailable')
  })

  it('discards a corrupt state document without discarding valid settings', async () => {
    const pair = await storePair()
    await pair.store.updateSettings({ enabled: true, registry: 'https://registry.npmmirror.com/' })
    await writeFile(pair.state, '{broken', 'utf8')
    const restored = new UpdateSettingsStore(pair.settings, pair.state)
    await restored.hydrate()
    expect(restored.settings().enabled).toBe(true)
    expect(restored.state().phase).toBe('idle')
  })
})
