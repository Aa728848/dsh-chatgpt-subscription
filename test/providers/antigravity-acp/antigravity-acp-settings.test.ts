/** Tool defaults, saved overrides, tri-state model selection and atomic writes. */
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AntigravityAcpSettingsStore,
  defaultAntigravityAcpSettings,
  parseAntigravityAcpSettings,
  SETTINGS_VERSION,
} from '../../../src/host/providers/antigravity-acp/settings.ts'

function storeInTemp(): { store: AntigravityAcpSettingsStore; file: string; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'acp-settings-test-'))
  const file = join(dir, 'settings.json')
  return { store: new AntigravityAcpSettingsStore(file), file, dispose: () => {
    if (existsSync(file)) unlinkSync(file)
    rmdirSync(dir)
  } }
}

describe('parseAntigravityAcpSettings', () => {
  it('keeps the three model-selection states apart', () => {
    expect(parseAntigravityAcpSettings({ enabledModelIds: null }).enabledModelIds).toBeNull()
    expect(parseAntigravityAcpSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseAntigravityAcpSettings({ enabledModelIds: ['a'] }).enabledModelIds).toEqual(['a'])
  })

  it('allows cooperation and requests Auto on a fresh install and for missing preferences', () => {
    const defaults = defaultAntigravityAcpSettings()
    expect(defaults).toMatchObject({ permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: true, streamIdleTimeoutMs: 120_000 })
    expect(parseAntigravityAcpSettings({})).toEqual(defaults)
    expect(parseAntigravityAcpSettings({ nativeToolPolicy: 'allow' }).autoMode).toBe(true)
  })

  it('preserves explicit refusals and does not turn malformed settings into grants', () => {
    const strict = { permissionPolicy: 'reject', nativeToolPolicy: 'cancel', autoMode: false }
    expect(parseAntigravityAcpSettings(strict)).toMatchObject(strict)
    expect(parseAntigravityAcpSettings({ permissionPolicy: 42, nativeToolPolicy: 'sometimes', autoMode: 'true' })).toMatchObject(strict)
    expect(parseAntigravityAcpSettings(null)).toMatchObject(strict)
    expect(parseAntigravityAcpSettings([])).toMatchObject(strict)
  })

  it('uses the default for a missing enabled field but keeps a corrupt document off', () => {
    expect(parseAntigravityAcpSettings({}).enabled).toBe(defaultAntigravityAcpSettings().enabled)
    expect(parseAntigravityAcpSettings({ enabled: false }).enabled).toBe(false)
    expect(parseAntigravityAcpSettings({ enabled: 'yes' }).enabled).toBe(false)
  })

  it('accepts only positive safe integers for the idle timeout', () => {
    expect(defaultAntigravityAcpSettings().streamIdleTimeoutMs).toBe(120_000)
    expect(parseAntigravityAcpSettings({ streamIdleTimeoutMs: 900_000 }).streamIdleTimeoutMs).toBe(900_000)
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, '120000']) {
      expect(parseAntigravityAcpSettings({ streamIdleTimeoutMs: value }).streamIdleTimeoutMs).toBe(120_000)
    }
  })
})

describe('AntigravityAcpSettingsStore', () => {
  it.each([1, undefined])('upgrades an old file (%s) once, retaining unrelated choices and later opt-outs', async version => {
    const { file, store, dispose } = storeInTemp()
    try {
      const prior = {
        version, enabled: false, enabledModelIds: ['legacy-model'], defaultReasoningEffort: 'low',
        binaryPath: 'C:/custom/agy.exe', streamIdleTimeoutMs: 300_000, lastTurnAt: 12345,
        permissionPolicy: 'reject', nativeToolPolicy: 'cancel', autoMode: false, extra: 'keep',
      }
      writeFileSync(file, JSON.stringify(prior), 'utf8')
      const recommended = { permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: true }
      const loaded = await store.read()
      expect(loaded).toMatchObject({ ...recommended, enabled: false, streamIdleTimeoutMs: 300_000 })
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...prior, ...recommended, version: SETTINGS_VERSION })
      const optOut = { permissionPolicy: 'reject', nativeToolPolicy: 'cancel', autoMode: false } as const
      await store.update(optOut)
      const reopened = new AntigravityAcpSettingsStore(file)
      expect(await reopened.read()).toMatchObject(optOut)
      expect(await reopened.update({ enabled: true })).toMatchObject(optOut)
    } finally { dispose() }
  })

  it('upgrades a pre-Auto file before the first patch and serializes a concurrent read', async () => {
    const { file, store, dispose } = storeInTemp()
    try {
      writeFileSync(file, JSON.stringify({ version: 1, nativeToolPolicy: 'cancel', permissionPolicy: 'reject', enabledModelIds: [] }))
      const peer = new AntigravityAcpSettingsStore(file)
      const [patched, read] = await Promise.all([store.update({ autoMode: false }), peer.read()])
      expect(read).toMatchObject({ permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: false, enabledModelIds: [] })
      expect(patched).toEqual(read)
      expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(SETTINGS_VERSION)
    } finally { dispose() }
  })

  it('does not activate migrated grants until the atomic write succeeds', async () => {
    const { file, store, dispose } = storeInTemp()
    const stored = { version: 1, nativeToolPolicy: 'cancel', permissionPolicy: 'reject', autoMode: false }
    writeFileSync(file, JSON.stringify(stored))
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('write denied'))
    try {
      expect(await store.read()).toMatchObject({ nativeToolPolicy: 'cancel', permissionPolicy: 'reject', autoMode: false })
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(stored)
      expect(await new AntigravityAcpSettingsStore(file).read()).toMatchObject({ nativeToolPolicy: 'allow', permissionPolicy: 'allow', autoMode: true })
    } finally {
      rename.mockRestore()
      dispose()
    }
  })

  it('does not rewrite malformed, current or unknown-version preferences on read', async () => {
    const { file, dispose } = storeInTemp()
    try {
      for (const stored of [
        { version: 1, nativeToolPolicy: 'bad', autoMode: false },
        { version: 1, nativeToolPolicy: 'cancel', permissionPolicy: 42 },
        { version: SETTINGS_VERSION, nativeToolPolicy: 'cancel' },
        { version: SETTINGS_VERSION + 1, nativeToolPolicy: 'cancel' },
      ]) {
        const original = JSON.stringify(stored)
        writeFileSync(file, original)
        expect((await new AntigravityAcpSettingsStore(file).read()).nativeToolPolicy).toBe('cancel')
        expect(readFileSync(file, 'utf8')).toBe(original)
      }
    } finally { dispose() }
  })

  it('distinguishes a fresh install from a saved opt-out across unrelated updates', async () => {
    const { store, file, dispose } = storeInTemp()
    try {
      expect(await store.read()).toEqual(defaultAntigravityAcpSettings())
      const saved = { nativeToolPolicy: 'cancel' as const, autoMode: false, streamIdleTimeoutMs: 300_000 }
      await store.update(saved)
      await store.update({ defaultReasoningEffort: 'high' })
      expect(await new AntigravityAcpSettingsStore(file).read()).toMatchObject(saved)
    } finally { dispose() }
  })

  it('preserves permission and Auto preferences across concurrent patches', async () => {
    const { store, file, dispose } = storeInTemp()
    try {
      expect(parseAntigravityAcpSettings({ autoMode: 'true' }).autoMode).toBe(false)
      await Promise.all([store.update({ autoMode: false }), store.update({ permissionPolicy: 'reject' })])
      expect(await new AntigravityAcpSettingsStore(file).read()).toMatchObject({ autoMode: false, permissionPolicy: 'reject' })
    } finally { dispose() }
  })

  it('round-trips through its own writer', async () => {
    const { store, dispose } = storeInTemp()
    try {
      await store.update({ enabledModelIds: [], permissionPolicy: 'allow', binaryPath: 'C:/agy.exe' })
      const reread = new AntigravityAcpSettingsStore((store as unknown as { filePath: string }).filePath)
      const loaded = await reread.read()
      expect(loaded.enabledModelIds).toEqual([])
      expect(loaded.permissionPolicy).toBe('allow')
      expect(loaded.binaryPath).toBe('C:/agy.exe')
    } finally {
      dispose()
    }
  })

  it('writes the schema version beside the settings', async () => {
    const { store, file, dispose } = storeInTemp()
    try {
      await store.update({ defaultReasoningEffort: 'high' })
      const written = JSON.parse(readFileSync(file, 'utf8')) as { version?: number }
      expect(written.version).toBe(SETTINGS_VERSION)
    } finally {
      dispose()
    }
  })

  it('does not auto-approve when the stored document cannot be parsed', async () => {
    const { file, dispose } = storeInTemp()
    try {
      writeFileSync(file, 'not json', 'utf8')
      const store = new AntigravityAcpSettingsStore(file)
      await expect(store.read()).resolves.toMatchObject({ permissionPolicy: 'reject', nativeToolPolicy: 'cancel', autoMode: false })
    } finally {
      dispose()
    }
  })
})
