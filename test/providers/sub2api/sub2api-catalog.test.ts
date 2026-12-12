import { describe, expect, it } from 'vitest'
import { normalizeSub2ApiBaseUrl, sub2ApiUrl } from '../../../src/shared/sub2api-contracts.ts'
import {
  parsePersistedSub2ApiModelEntries,
  parseSub2ApiModelListing,
  persistedSub2ApiModelEntries,
  resolveSub2ApiModel,
  sub2ApiModelOptions,
} from '../../../src/host/providers/sub2api/model-catalog.ts'
import { modelEntry, settings } from './helpers.ts'

describe('Sub2API catalog', () => {
  it('normalizes a deployment URL and strips the documented /v1 suffix', () => {
    expect(normalizeSub2ApiBaseUrl('https://sub2api.example.com/v1/')).toEqual({ ok: true, value: 'https://sub2api.example.com' })
    expect(normalizeSub2ApiBaseUrl('http://127.0.0.1:8080/gateway/v1')).toEqual({ ok: true, value: 'http://127.0.0.1:8080/gateway' })
    expect(normalizeSub2ApiBaseUrl('ftp://example.com')).toEqual({ ok: false, reason: 'scheme' })
    expect(normalizeSub2ApiBaseUrl('https://user:pass@example.com')).toEqual({ ok: false, reason: 'credentials' })
    expect(normalizeSub2ApiBaseUrl('https://example.com?x=1')).toEqual({ ok: false, reason: 'query' })
    expect(sub2ApiUrl('https://example.com/', '/v1/models')).toBe('https://example.com/v1/models')
  })

  it('parses OpenAI, Anthropic and Gemini listing shapes without inventing capabilities', () => {
    const openai = parseSub2ApiModelListing({
      object: 'list',
      data: [
        { id: 'gpt-6.2-astra', object: 'model', owned_by: 'openai', context_window: 400_000, max_output_tokens: 128_000, supports_images: true },
        { id: 'relay-unknown-model', object: 'model' },
        { id: 'gpt-5.2', object: 'model' },
      ],
    })
    expect(openai).toEqual([
      { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'medium' },
      { id: 'relay-unknown-model', name: 'relay-unknown-model', vendor: null, contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'gpt-5.2', name: 'GPT-5.2', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
    ])
    const anthropic = parseSub2ApiModelListing({ data: [{ id: 'claude-opus-5', type: 'model', display_name: 'Claude Opus 5' }] })
    expect(anthropic[0]).toMatchObject({ id: 'claude-opus-5', name: 'Claude Opus 5', contextWindow: 1_000_000, supportsImages: true })
    const gemini = parseSub2ApiModelListing({ models: [{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 }] })
    expect(gemini[0]).toMatchObject({ id: 'gemini-4-argon', name: 'Gemini 4 Argon', contextWindow: 1_048_576, maxOutputTokens: 65_536 })
  })

  it('round-trips the production snapshot codec', () => {
    const entries = [modelEntry(), modelEntry({ id: 'gemini-4-argon', name: 'Gemini 4 Argon', vendor: 'google', supportsImages: true })]
    const restored = parsePersistedSub2ApiModelEntries(persistedSub2ApiModelEntries(entries))
    expect(restored).toEqual(entries)
    expect(resolveSub2ApiModel(restored!, 'gemini-4-argon')?.name).toBe('Gemini 4 Argon')
  })

  it('keeps selection tri-state and reflects a context override in the hint', () => {
    const entries = [modelEntry()]
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: null }))[0]?.enabled).toBe(true)
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: [] }))[0]?.enabled).toBe(false)
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: ['other'] }))[0]?.enabled).toBe(false)
    const overridden = sub2ApiModelOptions(entries, settings({ enabledModelIds: ['claude-sonnet-5'], contextWindowOverrides: { 'claude-sonnet-5': 1_000_000 } }))[0]
    expect(overridden?.contextWindow).toBe(1_000_000)
    expect(overridden?.hint).toContain('1M')
  })
})
