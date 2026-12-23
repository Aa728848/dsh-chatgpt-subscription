import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions as HarnessGenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import type { CredentialStore } from '../../../src/host/infra/storage/token-store.ts'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { VercelTokenPassAdapter } from '../../../src/host/providers/vercel-token-pass/adapter.ts'
import { readVercelTokenPassCacheStats, resetVercelTokenPassCacheStats } from '../../../src/host/providers/vercel-token-pass/cache-stats.ts'
import {
  assertVercelTokenPassStreamComplete,
  buildVercelTokenPassChatRequest,
  classifyVercelTokenPassFailure,
  closeVercelTokenPassStream,
  createVercelTokenPassStreamState,
  parseVercelTokenPassUsage,
  processVercelTokenPassStreamLine,
  readVercelTokenPassCacheUsage,
  streamVercelTokenPassTokenUsage,
} from '../../../src/host/providers/vercel-token-pass/mapper.ts'
import { VercelTokenPassCatalogManager } from '../../../src/host/providers/vercel-token-pass/model-catalog.ts'
import {
  VercelTokenPassCredentialStore,
  VercelTokenPassSettingsStore,
  defaultVercelTokenPassSettings,
  type VercelTokenPassCredentials,
} from '../../../src/host/providers/vercel-token-pass/token-store.ts'
import {
  PROVIDER_ID,
  VERCEL_AI_GATEWAY_CHAT_URL,
  vercelTokenPassHeaders,
} from '../../../src/host/providers/vercel-token-pass/types.ts'

const homes: string[] = []
async function cleanupHome(directory: string): Promise<void> {
  const storages = path.join(directory, 'storages')
  for (const name of await fs.readdir(storages).catch(() => [] as string[])) {
    await fs.unlink(path.join(storages, name)).catch(() => undefined)
  }
  await fs.rmdir(storages).catch(() => undefined)
  for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
    const target = path.join(directory, name)
    const stat = await fs.lstat(target).catch(() => undefined)
    if (stat?.isFile() || stat?.isSymbolicLink()) await fs.unlink(target).catch(() => undefined)
  }
  await fs.rmdir(directory).catch(() => undefined)
}
afterEach(async () => {
  await flushCatalogSnapshots()
  vi.unstubAllEnvs()
  resetVercelTokenPassCacheStats()
  for (const home of homes.splice(0)) await cleanupHome(home)
})

const DEEPSEEK = 'deepseek/deepseek-v4.1-flash-1017'
const KIMI = 'moonshotai/kimi-k3'
const defaults = defaultVercelTokenPassSettings
function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: PROVIDER_ID, model: DEEPSEEK,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...overrides,
  } as unknown as GenerateOptions
}
function parseBody(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}
const TOOLS = [{
  name: 'lookup', description: 'find a value', parameters: { type: 'object', properties: { q: { type: 'string' } } },
}]

describe('Vercel Token Pass request mapping', () => {
  it('uses exact supported reasoning effort values, including none, and omits unsupported or illegal ones', () => {
    for (const effort of ['none', 'low', 'high', 'max']) {
      const built = buildVercelTokenPassChatRequest(options({ reasoningEffort: effort }))
      expect(built.thinkingSent).toBe(true)
      expect(built.body.reasoning).toEqual({ effort })
    }
    for (const effort of ['medium', 'xhigh', 'turbo', 'NONE']) {
      const built = buildVercelTokenPassChatRequest(options({ reasoningEffort: effort }))
      expect(built.thinkingSent).toBe(false)
      expect(built.body).not.toHaveProperty('reasoning')
    }
    for (const effort of ['none', 'medium', 'xhigh']) {
      const built = buildVercelTokenPassChatRequest(options({ model: KIMI, reasoningEffort: effort }))
      expect(built.thinkingSent).toBe(false)
      expect(built.body).not.toHaveProperty('reasoning')
    }
    const fromDefault = buildVercelTokenPassChatRequest(options(), undefined, { ...defaults(), defaultReasoningEffort: 'low' })
    expect(fromDefault.body.reasoning).toEqual({ effort: 'low' })
    const kimiHigh = buildVercelTokenPassChatRequest(options({ model: KIMI, reasoningEffort: 'high' }))
    expect(kimiHigh.body.reasoning).toEqual({ effort: 'high' })
  })

  it('enables top-level gateway caching only when configured and keeps routing options out of the body', () => {
    const enabled = buildVercelTokenPassChatRequest(options())
    expect(enabled.body.caching).toBe('auto')
    expect(enabled.body).toMatchObject({ model: DEEPSEEK, stream: true, stream_options: { include_usage: true } })
    expect(enabled.body).not.toHaveProperty('providerOptions')
    expect(enabled.body).not.toHaveProperty('only')
    const disabled = buildVercelTokenPassChatRequest(options(), undefined, { ...defaults(), cacheEnabled: false })
    expect(disabled.body).not.toHaveProperty('caching')
    expect(disabled.body).not.toHaveProperty('providerOptions')
    expect(disabled.body).not.toHaveProperty('only')
  })

  it('passes tools through and keeps automatic-routing models free of forced tool choice', () => {
    const built = buildVercelTokenPassChatRequest(options({ model: KIMI, reasoningEffort: 'high', tools: TOOLS }))
    expect(built.body.tool_choice).toBe('auto')
    expect(built.body.parallel_tool_calls).toBe(true)
    const tools = built.body.tools as Array<{ function: { name: string } }>
    expect(tools[0]?.function.name).toBe('lookup')
    const automatic = buildVercelTokenPassChatRequest(options({ model: 'deepseek/deepseek-v4.1-flash', tools: TOOLS }))
    expect(automatic.body.tools).toBeDefined()
    expect(automatic.body).not.toHaveProperty('tool_choice')
    expect(automatic.body).not.toHaveProperty('parallel_tool_calls')
  })

  it('maps images through the shared mapper for every entry and never emits video parts', () => {
    const image = { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'shot.png' }
    const withImage = buildVercelTokenPassChatRequest(options({
      model: KIMI, messages: [{ role: 'user', content: [image] }],
    }))
    expect(JSON.stringify(withImage.body.messages)).toContain('image_url')
    const legacyTextRow = buildVercelTokenPassChatRequest(options({
      model: 'zai/glm-5.3', messages: [{ role: 'user', content: [image] }],
    }))
    expect(JSON.stringify(legacyTextRow.body.messages)).toContain('image_url')
    expect(JSON.stringify(legacyTextRow.body.messages)).toContain('data:image/png;base64,AAAA')
    expect(JSON.stringify(legacyTextRow.body.messages)).not.toContain('image omitted')
    const video = { type: 'video', mediaType: 'video/mp4', data: 'AAAA', name: 'clip.mp4' }
    const withVideo = buildVercelTokenPassChatRequest(options({
      model: KIMI, messages: [{ role: 'user', content: [video] }],
    }))
    expect(JSON.stringify(withVideo.body.messages)).not.toContain('video_url')
  })
})

describe('Vercel Token Pass replay, usage and failure classification', () => {
  it('replays reasoning_content for the same provider and model only', () => {
    const history = (target: string) => options({
      model: target,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'start' }] },
        {
          role: 'assistant',
          source: {
            kind: 'model', provider: PROVIDER_ID, model: DEEPSEEK,
            replayState: { response: { provider: PROVIDER_ID, model: DEEPSEEK, form: 'full' }, blocks: [{}, null] },
          },
          content: [{ type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'answer' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    })
    const assistantOf = (target: string) => {
      const messages = buildVercelTokenPassChatRequest(history(target)).body.messages as Array<Record<string, unknown>>
      return messages.find(message => message.role === 'assistant')
    }
    expect(assistantOf(DEEPSEEK)?.reasoning_content).toBe('private thought')
    expect(assistantOf('deepseek/deepseek-v4.1-flash-1214')).not.toHaveProperty('reasoning_content')
    expect(assistantOf(DEEPSEEK)).not.toHaveProperty('reasoning')
  })

  it('splits cache reads, cache writes and reasoning usage and ignores creation aliases', () => {
    const usage = parseVercelTokenPassUsage({
      prompt_tokens: 1_000, completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 200, cache_creation_input_tokens: 999 },
      completion_tokens_details: { reasoning_tokens: 5 },
    })
    expect(usage).toEqual({
      promptTokens: 1_000, inputTokens: 700, outputTokens: 20, cacheReadTokens: 300, reasoningTokens: 5, cacheWriteTokens: 200,
    })
    expect(parseVercelTokenPassUsage({
      prompt_tokens: 4, prompt_tokens_details: { cache_creation_input_tokens: 77 },
    })?.cacheWriteTokens).toBe(0)
  })

  it('classifies 401, 429 and gateway 403 separately', () => {
    expect(classifyVercelTokenPassFailure(401, '{"error":{"message":"bad key"}}').code).toBe('INVALID_CREDENTIAL')
    expect(classifyVercelTokenPassFailure(429, 'slow down').code).toBe('RATE_LIMIT')
    for (const detail of [
      '{"error":{"message":"Token Pass credit exhausted"}}',
      '{"error":{"code":"no_providers_available","message":"No providers available"}}',
    ]) {
      const failure = classifyVercelTokenPassFailure(403, detail)
      expect(failure.code).not.toBe('INVALID_CREDENTIAL')
      expect(failure.code).toBe('PROVIDER_ERROR')
    }
  })
})

describe('Vercel Token Pass stream assembly', () => {
  it('streams reasoning and text plus tool calls, then emits cache usage before finish', () => {
    const state = createVercelTokenPassStreamState({ model: KIMI })
    const frame = (value: unknown) => 'data: ' + JSON.stringify(value)
    const chunks = [
      ...processVercelTokenPassStreamLine(frame({ choices: [{ delta: { reasoning: 'gateway thought' }, finish_reason: null }] }), state),
      ...processVercelTokenPassStreamLine(frame({ choices: [{ delta: { content: 'answer' }, finish_reason: null }] }), state),
      ...processVercelTokenPassStreamLine(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q"' } }] }, finish_reason: null }] }), state),
      ...processVercelTokenPassStreamLine(frame({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"x"}' } }] }, finish_reason: 'tool_calls' }],
        usage: {
          prompt_tokens: 1_000, completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 300, cache_write_tokens: 200 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      }), state),
      ...processVercelTokenPassStreamLine('data: [DONE]', state),
    ]
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'reasoning-delta', text: 'gateway thought' }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'answer' }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'block-end', block: expect.objectContaining({ type: 'tool-call', name: 'lookup', arguments: '{"q":"x"}' }) }))
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'usage', usage: expect.objectContaining({ inputTokens: 700, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 20, reasoningTokens: 5 }),
    }))
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(chunks.findIndex(chunk => chunk.type === 'usage')).toBeLessThan(chunks.findIndex(chunk => chunk.type === 'finish'))
    expect(state.finished).toBe(true)
    expect(() => assertVercelTokenPassStreamComplete(state)).not.toThrow()
    expect(readVercelTokenPassCacheUsage(state)).toMatchObject({
      inputTokens: 700, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 20, reasoningTokens: 5,
    })
    expect(streamVercelTokenPassTokenUsage(state)).toMatchObject({
      inputTokens: 700, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 20, reasoningTokens: 5,
    })
  })

  it('treats a stream without a terminal event as truncated transport', () => {
    const state = createVercelTokenPassStreamState({ model: KIMI })
    const partial = processVercelTokenPassStreamLine('data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }), state)
    expect(partial.some(chunk => chunk.type === 'text-delta')).toBe(true)
    expect(() => assertVercelTokenPassStreamComplete(state)).toThrow(/ended before its terminal event/)
    expect(closeVercelTokenPassStream(state).map(chunk => chunk.type)).toContain('finish')
  })
})

class MemoryBackend implements CredentialStore<VercelTokenPassCredentials> {
  value: VercelTokenPassCredentials | null = null
  async load(): Promise<VercelTokenPassCredentials | null> { return this.value }
  async save(value: VercelTokenPassCredentials): Promise<void> { this.value = value }
  async clear(): Promise<void> { this.value = null }
}

describe('Vercel Token Pass adapter stream path', () => {
  it('restores before list/resolve/request, sends hashed affinity and honors per-request settings', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vercel-token-pass-adapter-'))
    homes.push(home)
    vi.stubEnv('DSH_HOME', home)
    const writer = new VercelTokenPassCatalogManager()
    const listing = vi.fn(async () => Response.json({
      data: [{ id: DEEPSEEK, reasoning_options: [{ type: 'effort', values: ['low'] }] }],
    })) as unknown as typeof fetch
    await writer.refresh(listing)
    await flushCatalogSnapshots()
    const catalog = new VercelTokenPassCatalogManager()
    const backend = new MemoryBackend()
    backend.value = { apiKey: 'vck-adapter-key', authenticatedAt: 1 }
    const store = new VercelTokenPassCredentialStore(path.join(home, 'credentials.json'), backend)
    const settingsStore = new VercelTokenPassSettingsStore(path.join(home, 'settings.json'))
    const SSE = [
      'data: ' + JSON.stringify({ choices: [{ delta: { reasoning: 'gateway thought' }, finish_reason: null }] }),
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: null }] }),
      'data: ' + JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1_000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 } },
      }),
      'data: [DONE]', '',
    ].join('\n\n')
    const seen: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      seen.push({ url: String(input), init })
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const adapter = new VercelTokenPassAdapter(store, settingsStore, catalog, { fetchFn: fetchFn as unknown as typeof fetch })
    expect((await adapter.listModels()).map(model => model.id)).toEqual([DEEPSEEK])
    const resolved = await adapter.resolveModel(PROVIDER_ID, DEEPSEEK)
    expect((resolved.reasoning?.efforts ?? []).map(effort => String(effort.id))).toEqual(['low'])
    expect(resolved.inputModalities).toEqual(['text', 'image'])
    const request = (overrides: Record<string, unknown> = {}) => ({
      provider: PROVIDER_ID, model: DEEPSEEK,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      ...overrides,
    }) as unknown as HarnessGenerateOptions

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(request({ sessionId: 'affinity-session', reasoningEffort: 'max', maxTokens: 321 }))) chunks.push(chunk)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'reasoning-delta', text: 'gateway thought' }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'OK' }))
    expect(chunks.find(chunk => chunk.type === 'finish')).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe(VERCEL_AI_GATEWAY_CHAT_URL)
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('authorization')).toBe('Bearer vck-adapter-key')
    const affinity = headers.get('x-session-affinity')
    expect(affinity).toBe(vercelTokenPassHeaders('vck-adapter-key', 'affinity-session')['x-session-affinity'])
    expect(affinity).toMatch(/^dsh-[0-9a-f]{32}$/)
    expect(affinity).not.toContain('affinity-session')
    expect(vercelTokenPassHeaders('vck-adapter-key', 'another-session')['x-session-affinity']).not.toBe(affinity)
    expect(headers.get('accept')).toBe('text/event-stream')
    const body = parseBody(JSON.parse(String(seen[0]?.init?.body)))
    expect(body).toMatchObject({ model: DEEPSEEK, max_tokens: 321, caching: 'auto', stream: true })
    expect(body).not.toHaveProperty('reasoning')
    expect(body).not.toHaveProperty('providerOptions')
    expect(body).not.toHaveProperty('only')
    expect(readVercelTokenPassCacheStats()).toMatchObject({ requests: 1, cacheReadTokens: 200, cacheWriteTokens: 300 })

    await settingsStore.updateSettings({ cacheEnabled: false, defaultReasoningEffort: 'low' })
    const second: StreamChunk[] = []
    for await (const chunk of adapter.stream(request())) second.push(chunk)
    expect(second.some(chunk => chunk.type === 'finish')).toBe(true)
    expect(seen).toHaveLength(2)
    const secondBody = parseBody(JSON.parse(String(seen[1]?.init?.body)))
    expect(secondBody.reasoning).toEqual({ effort: 'low' })
    expect(secondBody).not.toHaveProperty('caching')
    expect(new Headers(seen[1]?.init?.headers).has('x-session-affinity')).toBe(false)
  })

  it('refuses non-featured manual ids before resolution or network billing', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vercel-token-pass-non-featured-'))
    homes.push(home)
    const backend = new MemoryBackend()
    backend.value = { apiKey: 'vck-non-featured-key', authenticatedAt: 1 }
    const store = new VercelTokenPassCredentialStore(path.join(home, 'credentials.json'), backend)
    const settingsStore = new VercelTokenPassSettingsStore(path.join(home, 'settings.json'))
    const fetchFn = vi.fn(async () => new Response('data: [DONE]\n\n'))
    const adapter = new VercelTokenPassAdapter(store, settingsStore, new VercelTokenPassCatalogManager(), { fetchFn: fetchFn as unknown as typeof fetch })
    const unknown = 'openai/gpt-6-astra'
    await expect(adapter.resolveModel(PROVIDER_ID, unknown)).rejects.toThrow(/refusing possible pay-as-you-go routing/)
    const stream = adapter.stream({
      provider: PROVIDER_ID, model: unknown,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as unknown as HarnessGenerateOptions)[Symbol.asyncIterator]()
    await expect(stream.next()).rejects.toThrow(/refusing possible pay-as-you-go routing/)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('shares one restore promise and blocks list, resolve and request until restoration settles', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vercel-token-pass-restore-'))
    homes.push(home)
    const baseCatalog = new VercelTokenPassCatalogManager()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const restore = vi.fn(() => gate)
    const restoringCatalog = {
      restore,
      snapshot: () => baseCatalog.snapshot(),
    } as unknown as VercelTokenPassCatalogManager
    const backend = new MemoryBackend()
    backend.value = { apiKey: 'vck-restore-key', authenticatedAt: 1 }
    const store = new VercelTokenPassCredentialStore(path.join(home, 'credentials.json'), backend)
    const settingsStore = new VercelTokenPassSettingsStore(path.join(home, 'settings.json'))
    vi.spyOn(settingsStore, 'read').mockResolvedValue(defaults())
    const SSE = [
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: null }] }),
      'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]', '',
    ].join('\n\n')
    const fetchFn = vi.fn(async () => new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const adapter = new VercelTokenPassAdapter(store, settingsStore, restoringCatalog, { fetchFn: fetchFn as unknown as typeof fetch })
    let listSettled = false
    let resolveSettled = false
    let requestSettled = false
    const listed = adapter.listModels().then(models => { listSettled = true; return models })
    const resolved = adapter.resolveModel(PROVIDER_ID, DEEPSEEK).then(model => { resolveSettled = true; return model })
    const requested = (async () => {
      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: PROVIDER_ID, model: DEEPSEEK,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      } as unknown as HarnessGenerateOptions)) chunks.push(chunk)
      requestSettled = true
      return chunks
    })()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(restore).toHaveBeenCalledTimes(1)
    expect(listSettled).toBe(false)
    expect(resolveSettled).toBe(false)
    expect(requestSettled).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    release()
    const [models, model, chunks] = await Promise.all([listed, resolved, requested])
    expect(models).toHaveLength(8)
    expect(model.inputModalities).toEqual(['text', 'image'])
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'OK' }))
    expect(restore).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
