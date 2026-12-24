import { describe, expect, it } from 'vitest'
import { openCodeGoModelOptions, parseOpenCodeGoModelEntries, parsePersistedOpenCodeGoModelEntries, persistedOpenCodeGoModelEntries, resolveOpenCodeGoModel } from '../../../src/host/providers/opencode-go/model-catalog.ts'
import { fetchOpenCodeGoUsage } from '../../../src/host/providers/opencode-go/client.ts'
import { credential, jsonResponse, settings } from './helpers.ts'

const rawModels = [{
  id: 'deepseek-v4.1-flash', object: 'model', type: 'chat', name: 'DeepSeek V4.1 Flash 1214', canonical_id: 'deepseek/deepseek-v4.1-flash-1214',
  capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
  modalities: { input: ['text', 'image/png'], output: ['text'] }, limit: { context: 1_000_000, output: 384_000 },
  go: { training: false, zdr: true, limited_regions: false },
}]

const kimiK32Flash = {
  id: 'kimi-k3.2-flash', object: 'model', type: 'chat', name: 'Kimi K3.2 Flash', canonical_id: 'moonshotai/kimi-k3.2-flash',
  capabilities: { tools: { supported: true }, reasoning: { supported: true, default: { type: 'effort', value: 'high' }, effort: ['low', 'high', 'max'] } },
  modalities: { input: ['text', 'image/png', 'video/mp4'], output: ['text'] },
  limit: { context: 1_048_576, output: 1_048_576 },
  api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
  go: { training: false, zdr: true, limited_regions: false, monthly_usage: { go: 15, 'go-plus': 60, 'go-teams': 20 } },
}

const hy41Flash = {
  id: 'hy4-flash', object: 'model', type: 'chat', name: 'Hy4.1 flash', canonical_id: 'tencent/hy4-flash',
  release_date: '2026-11-30',
  capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['none', 'high'] } },
  modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
  limit: { context: 1_048_576, output: 65_536 },
  api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
  go: { training: false, zdr: true, limited_regions: false, monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } },
}

describe('OpenCode Go model catalog and quota', () => {
  it('uses only declared model capabilities and preserves tri-state selection', () => {
    const entries = parseOpenCodeGoModelEntries(rawModels)!
    expect(entries).toHaveLength(1)
    expect(entries[0]?.contextWindow).toBe(1_000_000)
    expect(entries[0]?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(openCodeGoModelOptions(entries, settings({ enabledModelIds: null }))[0]?.enabled).toBe(true)
    expect(openCodeGoModelOptions(entries, settings({ enabledModelIds: [] }))[0]?.enabled).toBe(false)
    expect(openCodeGoModelOptions(entries, settings({ enabledModelIds: ['other'] }))[0]?.enabled).toBe(false)
    expect(openCodeGoModelOptions(entries, settings({ enabledModelIds: ['deepseek-v4.1-flash'] }))[0]?.enabled).toBe(true)
  })

  it('round-trips the production snapshot codec', () => {
    const entries = parseOpenCodeGoModelEntries(rawModels)!
    const restored = parsePersistedOpenCodeGoModelEntries(persistedOpenCodeGoModelEntries(entries))
    expect(restored).toEqual(entries)
    expect(resolveOpenCodeGoModel(restored!, 'deepseek-v4.1-flash').canonicalId).toBe('deepseek/deepseek-v4.1-flash-1214')
  })

  it('publishes K3.2 Flash from the live listing without a static catalog override', () => {
    const entries = parseOpenCodeGoModelEntries([kimiK32Flash])!
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'kimi-k3.2-flash',
      name: 'Kimi K3.2 Flash',
      canonicalId: 'moonshotai/kimi-k3.2-flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
      reasoningEfforts: ['low', 'high', 'max'],
      supportsTools: true,
      supportsImages: true,
      protocol: 'chat-completions',
      monthlyUsage: { go: 15, 'go-plus': 60, 'go-teams': 20 },
    })
    expect(resolveOpenCodeGoModel(entries, 'kimi-k3.2-flash').name).toBe('Kimi K3.2 Flash')
  })

  it('publishes Hy4.1 flash through the retained legacy wire id without a static catalog override', () => {
    const entries = parseOpenCodeGoModelEntries([hy41Flash])!
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'hy4-flash',
      name: 'Hy4.1 flash',
      canonicalId: 'tencent/hy4-flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      reasoningEfforts: ['none', 'high'],
      supportsTools: true,
      supportsImages: true,
      protocol: 'chat-completions',
      monthlyUsage: { go: 100, 'go-plus': 200, 'go-teams': 105 },
    })
  })

  it('keeps aggregated chat entries when tools are declared unsupported', () => {
    const unsupported = structuredClone(rawModels[0]!)
    unsupported.capabilities.tools.supported = false
    const entries = parseOpenCodeGoModelEntries([unsupported]) ?? []
    expect(entries).toHaveLength(1)
    expect(entries[0]?.supportsTools).toBe(false)
    expect(openCodeGoModelOptions(entries, settings())[0]?.hint).toContain('no tools')
  })

  it('does not let an earlier account overwrite a newer account catalog', async () => {
    const { OpenCodeGoCatalogManager } = await import('../../../src/host/providers/opencode-go/model-catalog.ts')
    const manager = new OpenCodeGoCatalogManager()
    let release: (() => void) | undefined
    let started: (() => void) | undefined
    const fetching = new Promise<void>(resolve => { started = resolve })
    const first = manager.warm({ account: { id: 'acc_a' }, credentials: credential('acc_a') }, async () => {
      started?.()
      await new Promise<void>(resolve => { release = resolve })
      return jsonResponse({ data: [{ id: 'model-a', type: 'chat' }] })
    }, true)
    await fetching
    const second = manager.warm({ account: { id: 'acc_b' }, credentials: credential('acc_b') }, async () => jsonResponse({ data: [{ id: 'model-b', type: 'chat' }] }), true)
    release?.()
    const [firstEntries] = await Promise.all([first, second])
    expect(firstEntries.map(entry => entry.id)).toEqual(['model-a'])
    expect(manager.snapshot().scope).toBe('acc_b')
    expect(manager.snapshot().entries.map(entry => entry.id)).toEqual(['model-b'])
  })

  it('rejects a model the current account does not serve', () => {
    expect(() => resolveOpenCodeGoModel([], 'not-available')).toThrow(/current key catalog/)
  })

  it('maps rolling, weekly and monthly usage without fabricating plan data', async () => {
    const snapshot = await fetchOpenCodeGoUsage('acc_1', credential(), async () => jsonResponse({ usage: {
      rolling: { status: 'ok', percent: 12, resetsAt: '2026-11-25T12:00:00Z' },
      weekly: { status: 'ok', percent: 24, resetsAt: '2026-11-30T00:00:00Z' },
      monthly: { status: 'ok', percent: 38, resetsAt: '2026-12-25T00:00:00Z' },
    } }))
    expect(snapshot.windows.map(window => window.key)).toEqual(['rolling', 'weekly', 'monthly'])
    expect(snapshot.windows.map(window => window.usedPercent)).toEqual([12, 24, 38])
    expect(snapshot.planName).toBeNull()
  })

  it('rejects incomplete usage payloads', async () => {
    await expect(fetchOpenCodeGoUsage('acc_1', credential(), async () => jsonResponse({ usage: {} }))).rejects.toThrow(/missing a window/)
  })
})
