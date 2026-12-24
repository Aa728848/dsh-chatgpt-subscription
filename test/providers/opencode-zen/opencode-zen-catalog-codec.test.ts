import { describe, expect, it } from 'vitest'
import {
  OPENCODE_ZEN_MODEL_CATALOG,
  parseOpenCodeZenModelEntries,
  parsePersistedOpenCodeZenModelEntries,
  persistedOpenCodeZenModelEntries,
} from '../../../src/host/providers/opencode-zen/model-catalog.ts'

describe('opencode-zen catalog codec', () => {
  it('round-trips through the production serializer and parser', () => {
    const written = JSON.stringify(persistedOpenCodeZenModelEntries(OPENCODE_ZEN_MODEL_CATALOG))
    const read = parsePersistedOpenCodeZenModelEntries(JSON.parse(written) as unknown)
    expect(read).not.toBeUndefined()
    expect(read).toHaveLength(OPENCODE_ZEN_MODEL_CATALOG.length)
    expect(read?.[0]).toEqual(OPENCODE_ZEN_MODEL_CATALOG[0])
  })

  it('bundled fallback carries the live thinking ladders instead of hiding every effort', () => {
    const byId = new Map(OPENCODE_ZEN_MODEL_CATALOG.map(entry => [entry.id, entry]))
    expect(byId.get('deepseek-v4.1-flash-free')?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(byId.get('deepseek-v4.1-flash')?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(byId.get('deepseek-v4-pro')?.reasoningEfforts).toEqual(['high'])
    expect(byId.get('glm-5.3')?.reasoningEfforts).toEqual(['low', 'high'])
    expect(byId.get('glm-5.3-flash')?.reasoningEfforts).toEqual(['low', 'high'])
    expect(byId.get('hy4-flash-free')).toMatchObject({
      name: 'Hy4.1 flash Free',
      canonicalId: 'tencent/hy4-flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      reasoningEfforts: ['high'],
      supportsTools: true,
      supportsImages: true,
      free: true,
      protocol: 'chat-completions',
    })
    for (const [id, canonicalId] of [['claude-opus-5-6', 'anthropic/claude-opus-5-6'], ['claude-sonnet-5-6', 'anthropic/claude-sonnet-5-6']] as const) {
      expect(byId.get(id), id).toMatchObject({
        canonicalId, contextWindow: 1_000_000, maxOutputTokens: 128_000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        supportsTools: true, supportsImages: true, free: false, protocol: 'messages',
      })
    }
  })

  it('carries the 1214 fast variant in the cold-start catalog without relabeling the aliases that still serve 1017', () => {
    const byId = new Map(OPENCODE_ZEN_MODEL_CATALOG.map(entry => [entry.id, entry]))
    expect(byId.get('deepseek-v4.1-flash-fast')).toMatchObject({
      name: 'DeepSeek V4.1 Flash Fast',
      canonicalId: 'deepseek/deepseek-v4.1-flash-1214',
      reasoningEfforts: ['low', 'high', 'max'],
      supportsImages: true,
      free: false,
      protocol: 'chat-completions',
    })
    expect(byId.get('deepseek-v4.1-flash-ultra-fast')).toMatchObject({
      canonicalId: 'deepseek/deepseek-v4.1-flash-1017',
      reasoningEfforts: ['low', 'high', 'max'],
      supportsImages: true,
      free: false,
      protocol: 'chat-completions',
    })
    expect(byId.get('deepseek-v4.1-flash')?.canonicalId).toBe('deepseek/deepseek-v4.1-flash-1017')
    expect(byId.get('deepseek-v4.1-flash-free')?.canonicalId).toBe('deepseek/deepseek-v4.1-flash-1017')
  })

  it('keeps a free model free and its protocol across the snapshot', () => {
    const written = JSON.stringify(persistedOpenCodeZenModelEntries(OPENCODE_ZEN_MODEL_CATALOG.filter(entry => entry.free)))
    const read = parsePersistedOpenCodeZenModelEntries(JSON.parse(written) as unknown) ?? []
    expect(read.length).toBeGreaterThan(0)
    expect(read.every(entry => entry.free)).toBe(true)
    expect(read.every(entry => entry.protocol === 'chat-completions')).toBe(true)
  })

  it('rejects a record written by a different shape', () => {
    expect(parsePersistedOpenCodeZenModelEntries([{ id: 'x' }])).toEqual([])
    expect(parsePersistedOpenCodeZenModelEntries({ data: [] })).toBeUndefined()
  })

  it('reads the live listing: free by price, images by modality, tools by capability', () => {
    const live = parseOpenCodeZenModelEntries([{
      id: 'free-model',
      name: 'Free Model',
      type: 'chat',
      cost: { text: { input: { price: 0 } } },
      modalities: { input: ['text', 'image/png'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high', 'xhigh', 'max', 'bogus'] } },
      limit: { context: 200_000, output: 32_000 },
      api: { 'chat-completions': { base_url: 'https://opencode.ai/zen/v1' } },
    }]) ?? []
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ id: 'free-model', free: true, supportsImages: true, supportsTools: true, protocol: 'chat-completions' })
    expect(live[0]?.reasoningEfforts).toEqual(['low', 'high', 'xhigh', 'max'])
  })

  it('reads the Hy4.1 flash rename on the retained free wire id', () => {
    const live = parseOpenCodeZenModelEntries([{
      id: 'hy4-flash-free',
      name: 'Hy4.1 flash Free',
      canonical_id: 'tencent/hy4-flash',
      type: 'chat',
      description: "Tencent's lower-cost Hy4 tier for everyday agent and productivity tasks, with image understanding and a 1M-token context window.",
      modalities: { input: ['text', 'image/jpeg', 'image/png'], output: ['text'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['none', 'high'] } },
      limit: { context: 1_048_576, output: 65_536 },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      api: { 'chat-completions': { base_url: 'https://opencode.ai/zen/v1' } },
    }]) ?? []
    expect(live).toHaveLength(1)
    expect(live[0]).toEqual(OPENCODE_ZEN_MODEL_CATALOG.find((entry) => entry.id === 'hy4-flash-free'))
  })

  it('keeps a model whose listing names only the Messages shape', () => {
    const [opus] = parseOpenCodeZenModelEntries([{
      id: 'claude-opus-5-6', name: 'Claude Opus 5.6', type: 'chat', canonical_id: 'anthropic/claude-opus-5-6',
      cost: { text: { input: { price: 4 }, output: { price: 20 } } },
      modalities: { input: ['text', 'image/png', 'application/pdf'], output: ['text'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'] } },
      limit: { context: 1_000_000, output: 128_000 },
      api: { messages: { base_url: 'https://opencode.ai/inference/anthropic/v1' } },
    }]) ?? []
    expect(opus).toMatchObject({ id: 'claude-opus-5-6', protocol: 'messages', free: false, supportsImages: true, contextWindow: 1_000_000, maxOutputTokens: 128_000 })
    expect(opus?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    const live = parseOpenCodeZenModelEntries([{
      id: 'messages-only', type: 'chat',
      api: { messages: { base_url: 'https://opencode.ai/zen' } },
    }]) ?? []
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ id: 'messages-only', protocol: 'messages' })
  })

  it('still leaves out a model that names no shape this line speaks', () => {
    const live = parseOpenCodeZenModelEntries([{
      id: 'embedding-only', type: 'chat',
      api: { embeddings: { base_url: 'https://opencode.ai/zen/v1' } },
    }]) ?? []
    expect(live).toEqual([])
  })
})
