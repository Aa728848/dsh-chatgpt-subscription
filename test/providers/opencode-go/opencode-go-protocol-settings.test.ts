import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { defaultOpenCodeGoSettings, mergeOpenCodeGoSettings, parseOpenCodeGoSettings, OpenCodeGoSettingsStore } from '../../../src/host/providers/opencode-go/token-store.ts'

const files: string[] = []
function tempFile(): string { const file = path.join(tmpdir(), 'opencode-go-protocol-' + randomUUID() + '.json'); files.push(file); return file }

describe('OpenCode Go protocol settings', () => {
  afterEach(async () => { await Promise.all(files.splice(0).map(file => fs.unlink(file).catch(() => undefined))) })

  it('defaults legacy files to automatic routing and empty account overrides', async () => {
    const file = tempFile()
    await fs.writeFile(file, JSON.stringify({ enabled: false, enabledModelIds: ['deepseek-v4.1-flash'], defaultReasoningEffort: 'high', selectedAccountId: 'acc_1' }))
    const store = new OpenCodeGoSettingsStore(file)
    await expect(store.read()).resolves.toEqual({
      enabled: false, enabledModelIds: ['deepseek-v4.1-flash'], contextWindowOverrides: {}, defaultReasoningEffort: 'high', selectedAccountId: 'acc_1', protocol: 'auto', accountProtocols: {},
    })
    expect(defaultOpenCodeGoSettings()).toMatchObject({ protocol: 'auto', accountProtocols: {} })
  })

  it('ignores malformed stored protocol values without discarding valid overrides', () => {
    expect(parseOpenCodeGoSettings({ protocol: 'inherit', accountProtocols: ['responses'] })).toMatchObject({ protocol: 'auto', accountProtocols: {} })
    expect(parseOpenCodeGoSettings({
      protocol: 'messages',
      accountProtocols: { a: 'responses', b: 'auto', c: 'inherit', d: 'gemini', e: null },
    })).toMatchObject({ protocol: 'messages', accountProtocols: { a: 'responses', b: 'auto' } })
    expect(parseOpenCodeGoSettings({ protocol: 'bogus' }).protocol).toBe('auto')
  })

  it('merges protocol fields and per-account overrides without dropping untouched accounts', () => {
    const current = { ...defaultOpenCodeGoSettings(), protocol: 'responses' as const, accountProtocols: { a: 'messages' as const, b: 'auto' as const } }
    const updated = mergeOpenCodeGoSettings(current, { protocol: 'generate-content', accountProtocols: { a: 'responses', c: 'auto', b: 'inherit' } })
    expect(updated.protocol).toBe('generate-content')
    expect(updated.accountProtocols).toEqual({ a: 'responses', c: 'auto' })
    expect(current.accountProtocols).toEqual({ a: 'messages', b: 'auto' })
    const unrelated = mergeOpenCodeGoSettings(updated, { enabled: false })
    expect(unrelated).toMatchObject({ enabled: false, protocol: 'generate-content', accountProtocols: { a: 'responses', c: 'auto' } })
  })

  it('persists the line mode and removes an account override cleared to inherit', async () => {
    const store = new OpenCodeGoSettingsStore(tempFile())
    await store.update({ protocol: 'messages', accountProtocols: { a: 'responses' } })
    await store.update({ accountProtocols: { a: 'inherit' } })
    await expect(store.read()).resolves.toMatchObject({ protocol: 'messages', accountProtocols: {} })
  })
})
