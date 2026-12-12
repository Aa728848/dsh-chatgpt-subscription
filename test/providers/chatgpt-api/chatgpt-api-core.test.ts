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
import {
  resolveRequestMedia,
  type ResolvedRequestMedia,
} from '../../../src/host/providers/chatgpt-api/request-media.ts'
import { collectNativeAudioBlocks } from '../../../src/host/common/native-audio.ts'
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
      { id: 'gpt-new-family', object: 'model' },
      { id: 'text-embedding-3-large', object: 'model' },
      { id: 'gpt-audio', object: 'model' },
      { id: 'gpt-6.2-sol', object: 'model' },
    ] })
    expect(entries?.map(entry => entry.id)).toEqual(['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-new-family'])
    expect(entries?.[0]?.name).toBe('6.2 Sol')
    expect(entries?.[1]?.name).toBe('6.3 Astra')
    expect(entries?.[2]?.supportsServerCompaction).toBe(true)
    const fallback = chatGptApiFallbackEntries()
    expect(fallback.find(entry => entry.id === 'gpt-6.3-astra')?.contextWindow).toBe(1_050_000)
    expect(fallback.find(entry => entry.id === 'gpt-6.3-astra')).toMatchObject({ supportsAudio: true, supportsVideo: true })
    expect(fallback.find(entry => entry.id === 'gpt-6.2-sol')).toMatchObject({ supportsAudio: false, supportsVideo: false })
    expect(fallback.find(entry => entry.id === 'gpt-6.2-sol')?.contextWindow).toBe(1_050_000)
    expect(fallback.find(entry => entry.id === 'gpt-5.6-sol')?.contextWindow).toBe(1_050_000)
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

  it('maps native audio and video only for gpt-6.3-astra', () => {
    const entry63 = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
    const media: ResolvedRequestMedia = {
      audio: new Map([['audio-1', { kind: 'inline', mediaType: 'audio/mpeg', dataUrl: 'data:audio/mpeg;base64,AAAA' }]]),
      video: new Map([['video-1', { kind: 'file', fileId: 'file-video-1' }]]),
    }
    const messages: Message[] = [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch and listen' },
        { type: 'audio', attachment: { attachmentId: 'audio-1', mediaType: 'audio/mpeg', bytes: 3, name: 'clip.mp3', origin: 'dsh-file' } },
        { type: 'video', attachment: { attachmentId: 'video-1', mediaType: 'video/mp4', bytes: 3, name: 'clip.mp4', origin: 'dsh-file' } },
      ] as unknown as Message['content'],
    }]
    const body = buildChatGptApiRequest(options({ model: 'gpt-6.3-astra', messages }), NO_RESOLVED_IMAGES, {
      entry: entry63, settings: defaultChatGptApiSettings(),
    }, media)
    const input = body.input as Array<Record<string, unknown>>
    const content = input[0]?.content as Array<Record<string, unknown>>
    expect(content).toContainEqual({ type: 'input_audio', audio_url: 'data:audio/mpeg;base64,AAAA' })
    expect(content).toContainEqual({ type: 'input_video_reference', execution: 'server', file_id: 'file-video-1' })
    expect(body.tools).toContainEqual({ type: 'video_read', execution: 'server' })

    const older = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.2-sol')!
    const olderBody = buildChatGptApiRequest(options({ model: 'gpt-6.2-sol', messages }), NO_RESOLVED_IMAGES, {
      entry: older, settings: defaultChatGptApiSettings(),
    }, media)
    expect(JSON.stringify(olderBody)).toContain('audio omitted')
    expect(JSON.stringify(olderBody)).toContain('video omitted')
    expect(olderBody.tools).toBeUndefined()
  })

  it('reads audio inline and uploads video through the Files API', async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const reader = {
      readFileStream: async function* () { yield bytes },
    }
    const requests: string[] = []
    const fetchFn = (async (input: string | URL | Request) => {
      requests.push(String(input))
      return new Response(JSON.stringify({ id: 'file-123' }), { status: 200 })
    }) as typeof fetch
    const messages: Message[] = [{
      role: 'user',
      content: [
        { type: 'audio', attachment: { attachmentId: 'audio-1', mediaType: 'audio/mpeg', bytes: 3, name: 'clip.mp3', origin: 'dsh-file' } },
        { type: 'video', attachment: { attachmentId: 'video-1', mediaType: 'video/mp4', bytes: 3, name: 'clip.mp4', origin: 'dsh-file' } },
      ] as unknown as Message['content'],
    }]
    const media = await resolveRequestMedia(
      options({ model: 'gpt-6.3-astra', messages }),
      reader as never,
      { audio: true, video: true },
      { baseUrl: 'https://api.openai.com', apiKey: 'sk-test' },
      fetchFn,
    )
    expect(requests).toEqual(['https://api.openai.com/v1/files'])
    expect(media.audio.get('audio-1')).toEqual({ kind: 'inline', mediaType: 'audio/mpeg', dataUrl: 'data:audio/mpeg;base64,AQID' })
    expect(media.video.get('video-1')).toEqual({ kind: 'file', fileId: 'file-123' })
  })

  it('promotes an attached audio file before DSH projects it to text', () => {
    const blocks = collectNativeAudioBlocks([{
      role: 'user',
      content: [{ type: 'file', attachment: { attachmentId: 'audio-1', name: 'clip.mp3', bytes: 3 } }],
    }], 1024)
    expect(blocks).toEqual([{
      name: 'clip.mp3',
      attachment: { attachmentId: 'audio-1', mediaType: 'audio/mpeg', bytes: 3, name: 'clip.mp3', origin: 'dsh-file' },
    }])
  })
})
