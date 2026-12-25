import { describe, expect, it } from 'vitest'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import { NO_RESOLVED_IMAGES } from '../../../src/host/common/request-images.ts'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  normalizeChatGptApiBaseUrl,
} from '../../../src/shared/chatgpt-api-contracts.ts'
import {
  ChatGptApiAccountPool,
  chatGptApiAccountKey,
  type ChatGptApiPoolAccount,
} from '../../../src/host/providers/chatgpt-api/account-pool.ts'
import {
  chatGptApiFallbackEntries,
  chatGptApiModelOptions,
  convergeChatGptApiSelection,
  parseLiveChatGptApiModelEntries,
  parsePersistedChatGptApiModelEntries,
  persistedChatGptApiModelRecord,
} from '../../../src/host/providers/chatgpt-api/model-catalog.ts'
import { defaultChatGptApiSettings } from '../../../src/host/providers/chatgpt-api/token-store.ts'
import { buildChatGptApiRequest, latestChatGptApiCompactionIndex } from '../../../src/host/providers/chatgpt-api/mapper.ts'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'

function memoryPool(): ChatGptApiAccountPool {
  let data: PoolData<ChatGptApiPoolAccount> = { version: 1, rotationStrategy: 'sequential', accounts: [] }
  const backend: CredentialStore<PoolData<ChatGptApiPoolAccount>> = {
    load: async () => structuredClone(data),
    save: async value => { data = structuredClone(value) },
    clear: async () => { data = { version: 1, rotationStrategy: 'sequential', accounts: [] } },
  }
  return new ChatGptApiAccountPool({ backend })
}

function options(extra: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'chatgpt-api', model: 'gpt-6.2-sol',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...extra,
  }
}

describe('ChatGPT API contracts and catalog', () => {
  it('normalizes the default endpoint and strips a trailing /v1', () => {
    expect(normalizeChatGptApiBaseUrl('https://api.openai.com/v1/')).toEqual({ ok: true, value: CHATGPT_API_DEFAULT_BASE_URL })
    expect(normalizeChatGptApiBaseUrl('http://127.0.0.1:8080/proxy/v1')).toEqual({ ok: true, value: 'http://127.0.0.1:8080/proxy' })
    expect(normalizeChatGptApiBaseUrl('https://user:pass@example.com')).toEqual({ ok: false, reason: 'credentials' })
  })

  it('parses a live listing into known and unknown chat models only', () => {
    const entries = parseLiveChatGptApiModelEntries({ data: [
      { id: 'gpt-6.2-sol', object: 'model' },
      { id: 'gpt-6.3-astra', object: 'model' },
      { id: 'gpt-6.9-new', object: 'model' },
      { id: 'text-embedding-3-large', object: 'model' },
      { id: 'gpt-audio', object: 'model' },
      { id: 'gpt-6.2-sol', object: 'model' },
    ] })
    expect(entries?.map(entry => entry.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.9-new'])
    expect(entries?.[0]?.name).toBe('6.2 Sol')
    expect(entries?.[1]?.name).toBe('6.3 Astra')
    expect(entries?.[2]?.supportsServerCompaction).toBe(true)
    expect(entries?.[2]?.contextWindow).toBe(272_000)
    const fallback = chatGptApiFallbackEntries()
    expect(fallback.find(entry => entry.id === 'gpt-6.3-astra')?.contextWindow).toBe(500_000)
    expect(fallback.find(entry => entry.id === 'gpt-6.2-sol')?.contextWindow).toBe(500_000)
    expect(fallback.find(entry => entry.id === 'gpt-5.6-sol')?.contextWindow).toBe(272_000)
    expect(fallback.find(entry => entry.id === 'gpt-5.4')?.contextWindow).toBe(272_000)
  })

  it('round-trips the production snapshot codec', () => {
    const source = chatGptApiFallbackEntries().slice(0, 2)
    const parsed = parsePersistedChatGptApiModelEntries(source.map(persistedChatGptApiModelRecord))
    expect(parsed).toEqual(source)
  })

  it('does not filter the shipped fallback through a live-catalog whitelist', () => {
    const entries = chatGptApiFallbackEntries()
    const settings = { ...defaultChatGptApiSettings(), enabledModelIds: ['only-a-live-id'] }
    expect(convergeChatGptApiSelection(entries, settings, false)).toEqual(new Set(entries.map(entry => entry.id)))
    expect(convergeChatGptApiSelection(entries, settings, true)).toEqual(new Set())
    expect(chatGptApiModelOptions(entries, { ...settings, enabledModelIds: [] }, false).every(model => !model.enabled)).toBe(true)
  })
})

describe('ChatGPT API account pool', () => {
  it('stores the endpoint with the key and rejects an exact duplicate', async () => {
    const pool = memoryPool()
    const first = await pool.saveAccount({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', alias: 'Primary' })
    expect(first.credentials.baseUrl).toBe('https://api.openai.com')
    expect(first.alias).toBe('Primary')
    expect(chatGptApiAccountKey(first.credentials)).toHaveLength(64)
    await expect(pool.saveAccount({ baseUrl: 'https://api.openai.com', apiKey: 'sk-test' })).rejects.toThrow(/already configured/)
    const data = await pool.read()
    expect(pool.summariesOf(data)[0]?.baseUrl).toBe('https://api.openai.com')
  })
})

describe('ChatGPT API request mapper', () => {
  const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.2-sol')!
  const settings = {
    ...defaultChatGptApiSettings(),
    defaultReasoningEffort: 'medium' as const,
    verbosity: 'low' as const,
    fastMode: true,
  }

  it('maximizes native Responses fields without leaking a key', () => {
    const body = buildChatGptApiRequest(options({
      system: 'You are DSH.',
      maxTokens: 1234,
      tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
      reasoningEffort: 'max' as GenerateOptions['reasoningEffort'],
    }), NO_RESOLVED_IMAGES, { entry, settings, promptCacheKey: 'cache-key' })
    expect(entry.reasoningEfforts).toContain('max')
    expect(entry.reasoningEfforts).not.toContain('none')
    expect(body).toMatchObject({
      model: 'gpt-6.2-sol', stream: true, store: false,
      max_output_tokens: 1234,
      service_tier: 'priority',
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'max', summary: 'auto' },
      text: { verbosity: 'low' },
      parallel_tool_calls: true,
    })
    expect(body.instructions).toBeUndefined()
    expect(body.prompt_cache_key).toBeUndefined()
    const input = body.input as Array<Record<string, unknown>>
    expect(input[0]).toMatchObject({ type: 'message', role: 'developer' })
    expect(JSON.stringify(input[0])).toContain('You are DSH.')
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: Math.floor(entry.contextWindow * 0.9) }])
    expect(JSON.stringify(body)).not.toContain('Bearer ')
    expect((body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ type: 'function', name: 'read_file', strict: false })
  })

  it('requests immediate native compaction for a DSH compaction transaction', () => {
    const body = buildChatGptApiRequest({ ...options({}), purpose: 'compaction' }, NO_RESOLVED_IMAGES, { entry, settings })
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: 1000 }])
    const disabled = buildChatGptApiRequest({ ...options({}), purpose: 'compaction' }, NO_RESOLVED_IMAGES, {
      entry, settings: { ...settings, serverCompaction: false },
    })
    expect(disabled.context_management).toBeUndefined()
  })

  it('uses the GPT-6.3 profile when that model carries tools', () => {
    const latest = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
    const body = buildChatGptApiRequest(options({
      model: 'gpt-6.3-astra',
      system: 'You are DSH.',
      tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }],
    }), NO_RESOLVED_IMAGES, { entry: latest, settings, promptCacheKey: 'cache-key' })
    const developer = JSON.stringify((body.input as Array<Record<string, unknown>>)[0])
    expect(developer).toContain('You are DSH.')
    expect(developer).toContain('Follow repository conventions.')
    expect(developer).toContain('never bypass permissions, approvals, sandbox restrictions, or explicit user instructions')
    expect(developer).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(developer).not.toContain('smallest COMPLETE change')
  })
  it('maps cache lifetime to the control the model generation supports', () => {
    const newer = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-5.6-sol')!
    const older = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-5.4')!
    const newerBody = buildChatGptApiRequest(options({ model: 'gpt-5.6-sol' }), NO_RESOLVED_IMAGES, {
      entry: newer, settings: { ...defaultChatGptApiSettings(), cacheTtl: '12h' }, promptCacheKey: 'old-key',
    })
    expect(newerBody.prompt_cache_options).toEqual({ ttl: '12h' })
    expect(newerBody.prompt_cache_key).toBeUndefined()
    const olderBody = buildChatGptApiRequest(options({ model: 'gpt-5.4' }), NO_RESOLVED_IMAGES, {
      entry: older, settings: { ...defaultChatGptApiSettings(), cacheTtl: '24h' }, promptCacheKey: 'old-key',
    })
    expect(olderBody.prompt_cache_retention).toBe('24h')
    expect(olderBody.prompt_cache_options).toBeUndefined()
    expect(olderBody.prompt_cache_key).toBe('old-key')
  })

  it('replays an encrypted compaction item and drops earlier wire input', () => {
    const compaction = { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' }
    const assistant: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'earlier answer' }],
      source: {
        kind: 'model',
        replayState: {
          response: {
            provider: 'chatgpt-api',
            outputItems: [compaction, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier answer' }] }],
          },
        },
      },
    }
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'old question' }] },
      assistant,
      { role: 'user', content: [{ type: 'text', text: 'new question' }] },
    ]
    expect(latestChatGptApiCompactionIndex(messages)).toBe(1)
    const body = buildChatGptApiRequest(options({ messages }), NO_RESOLVED_IMAGES, { entry, settings })
    const input = body.input as Array<Record<string, unknown>>
    expect(input[0]).toEqual(compaction)
    expect(JSON.stringify(input)).not.toContain('old question')
    expect(JSON.stringify(input)).toContain('new question')
  })
})

describe('ChatGPT API audio input', () => {
  const settings = defaultChatGptApiSettings()
  const audioNotice = {
    role: 'user' as const,
    content: [{ type: 'audio', attachment: { attachmentId: 'sha256:wav', mediaType: 'audio/wav', bytes: 4, name: 'beeps.wav', origin: 'dsh-file' } }],
  } as unknown as Message
  const audio = new Map([['sha256:wav', { kind: 'inline' as const, url: 'data:audio/wav;base64,UklGRg==' }]])

  it('sends the recording to GPT-6.3 Astra as an input_audio part', () => {
    const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
    const body = buildChatGptApiRequest(options({
      model: 'gpt-6.3-astra',
      messages: [...options().messages, audioNotice],
    }), NO_RESOLVED_IMAGES, { entry, settings, audio }) as { input: Array<{ role?: string; content?: unknown }> }
    expect(body.input.at(-1)).toEqual({ role: 'user', content: [
      { type: 'input_text', text: '<audio name=[Audio #1] path="beeps.wav">' },
      { type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' },
      { type: 'input_text', text: '</audio>' },
    ] })
  })

  it('states the omission for a model without audio input', () => {
    const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.2-sol')!
    const body = buildChatGptApiRequest(options({
      messages: [...options().messages, audioNotice],
    }), NO_RESOLVED_IMAGES, { entry, settings, audio }) as { input: Array<{ role?: string; content?: unknown }> }
    expect(body.input.at(-1)).toEqual({ role: 'user', content: [
      { type: 'input_text', text: '[audio omitted: beeps.wav - the selected model does not accept audio input]' },
    ] })
  })
})
