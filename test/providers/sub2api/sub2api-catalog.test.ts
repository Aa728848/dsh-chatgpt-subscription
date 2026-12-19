import { describe, expect, it } from 'vitest'
import { normalizeSub2ApiBaseUrl, sub2ApiUrl } from '../../../src/shared/sub2api-contracts.ts'
import {
  parsePersistedSub2ApiModelEntries,
  parseSub2ApiModelListing,
  persistedSub2ApiModelEntries,
  resolveSub2ApiModel,
  selectSub2ApiModelProtocol,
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

  it('keeps a known DeepSeek model on Chat when the gateway labels it OpenAI', () => {
    const [entry] = parseSub2ApiModelListing({ data: [{ id: 'deepseek-v4.1-flash', owned_by: 'openai' }] })
    expect(entry).toMatchObject({ id: 'deepseek-v4.1-flash', vendor: 'openai', protocol: 'chat' })
  })
  it('fills exact 1214 metadata without inheriting it into other DeepSeek ids', () => {
    const [current, previous, unknown] = parseSub2ApiModelListing({ data: [
      { id: 'deepseek-v4.1-flash-1214' },
      { id: 'deepseek-v4.1-flash-1017' },
      { id: 'deepseek-v4.1-flash-1214-fast' },
    ] })
    expect(current).toMatchObject({
      id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', vendor: 'deepseek', protocol: 'chat',
      contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true,
      reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high',
    })
    expect(previous).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [] })
    expect(unknown).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [] })
  })

  it('fills exact Gemini Helium metadata without extending it to suffixed ids', () => {
    const [helium, unknown] = parseSub2ApiModelListing({ data: [
      { id: 'gemini-helium', owned_by: 'google' },
      { id: 'gemini-helium-preview', owned_by: 'google' },
    ] })
    expect(helium).toMatchObject({
      id: 'gemini-helium', name: 'Gemini Helium', vendor: 'google', protocol: 'chat',
      contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true,
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high',
    })
    expect(unknown).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null })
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
      { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', vendor: 'openai', protocol: 'responses', contextWindow: 500_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'medium' },
      { id: 'relay-unknown-model', name: 'relay-unknown-model', vendor: null, protocol: 'chat', contextWindow: 128_000, maxOutputTokens: 8_192, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'gpt-5.2', name: 'GPT-5.2', vendor: 'openai', protocol: 'responses', contextWindow: 272_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' },
    ])
    const anthropic = parseSub2ApiModelListing({ data: [{ id: 'claude-opus-5', type: 'model', display_name: 'Claude Opus 5' }] })
    expect(anthropic[0]).toMatchObject({ id: 'claude-opus-5', name: 'Claude Opus 5', protocol: 'messages', contextWindow: 1_000_000, supportsImages: true })
    const gemini = parseSub2ApiModelListing({ models: [{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 }] })
    expect(gemini[0]).toMatchObject({ id: 'gemini-4-argon', name: 'Gemini 4 Argon', protocol: 'chat', contextWindow: 1_048_576, maxOutputTokens: 65_536 })
  })

  it('selects the wire protocol per model instead of from one listing shape', () => {
    expect(selectSub2ApiModelProtocol('gpt-6.3-astra', null)).toBe('responses')
    expect(selectSub2ApiModelProtocol('o4-mini', 'other')).toBe('responses')
    expect(selectSub2ApiModelProtocol('vendor-alias', 'OpenAI')).toBe('responses')
    expect(selectSub2ApiModelProtocol('claude-sonnet-5', null)).toBe('messages')
    expect(selectSub2ApiModelProtocol('vendor-alias', 'anthropic')).toBe('messages')
    expect(selectSub2ApiModelProtocol('claude-sonnet-5', 'openai')).toBe('messages')
    expect(selectSub2ApiModelProtocol('gpt-5.4', 'anthropic')).toBe('responses')
    expect(selectSub2ApiModelProtocol('deepseek-v4.1-flash', 'deepseek')).toBe('chat')
    expect(selectSub2ApiModelProtocol('deepseek-v4.1-flash', 'openai')).toBe('chat')
    expect(selectSub2ApiModelProtocol('deepseek-v4.1-flash-sg', 'openai')).toBe('chat')
    expect(selectSub2ApiModelProtocol('gemini-4-argon', 'google')).toBe('chat')
    expect(selectSub2ApiModelProtocol('gemini-4-argon', 'openai')).toBe('chat')
  })

  it('round-trips the production snapshot codec', () => {
    const entries = [modelEntry(), modelEntry({ id: 'gemini-4-argon', name: 'Gemini 4 Argon', vendor: 'google', protocol: 'chat', supportsImages: true })]
    const restored = parsePersistedSub2ApiModelEntries(persistedSub2ApiModelEntries(entries))
    expect(restored).toEqual(entries)
    expect(resolveSub2ApiModel(restored!, 'gemini-4-argon')?.name).toBe('Gemini 4 Argon')
  })

  it('recomputes routing for a legacy snapshot without a protocol field', () => {
    const legacy = [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', vendor: 'openai', contextWindow: 400_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: [], defaultReasoningEffort: null }]
    expect(parsePersistedSub2ApiModelEntries(legacy)?.[0]?.protocol).toBe('responses')
  })

  it('keeps selection tri-state and reflects a context override in the hint', () => {
    const entries = [modelEntry()]
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: null }))[0]?.enabled).toBe(true)
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: [] }))[0]?.enabled).toBe(false)
    expect(sub2ApiModelOptions(entries, settings({ enabledModelIds: ['other'] }))[0]?.enabled).toBe(false)
    const overridden = sub2ApiModelOptions(entries, settings({ enabledModelIds: ['claude-sonnet-5'], contextWindowOverrides: { 'claude-sonnet-5': 1_000_000 } }))[0]
    expect(overridden?.contextWindow).toBe(1_000_000)
    expect(overridden?.hint).toContain('1M')
    expect(overridden?.protocol).toBe('messages')
    expect(overridden?.hint).toContain('Claude Messages')
    const native = sub2ApiModelOptions(
      [modelEntry({ id: 'gpt-6.3-astra', vendor: 'openai', protocol: 'responses' })],
      settings({ protocol: 'messages', accountProtocols: { acc_1: 'messages' } }),
    )[0]
    expect(native?.protocol).toBe('responses')
    expect(native?.hint).toContain('Responses')
  })
})
