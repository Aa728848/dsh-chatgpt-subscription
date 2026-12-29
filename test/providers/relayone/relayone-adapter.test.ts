import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { catalogSnapshotName, catalogSnapshotPath, flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import { relayOneCredentialFingerprint } from '../../../src/host/providers/relayone/token-store.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { RelayOneAdapter } from '../../../src/host/providers/relayone/adapter.ts'
import { RelayOneCatalogManager } from '../../../src/host/providers/relayone/catalog-manager.ts'
import { RelayOneAccountPool, type RelayOnePoolAccount } from '../../../src/host/providers/relayone/account-pool.ts'
import type { PoolData } from '../../../src/host/common/account-pool.ts'
import {
  defaultRelayOneSettings,
  type RelayOneCredentials,
  type RelayOneSettings,
} from '../../../src/host/providers/relayone/token-store.ts'
import type { RelayOneCredentialStore, RelayOneSettingsStore } from '../../../src/host/providers/relayone/token-store.ts'
import {
  RELAYONE_CHAT_URL,
  RELAYONE_MESSAGES_URL,
  RELAYONE_RESPONSES_URL,
} from '../../../src/host/providers/relayone/types.ts'
import { RELAYONE_PROVIDER_ID } from '../../../src/shared/relayone-contracts.ts'
import {
  latestRelayOneCompaction,
  relayOneCompactionReplayMetadata,
  relayOneRemoteCompactionOwns,
  resetRelayOneRemoteCompaction,
  type RelayOneRemoteCompactionCheckpoint,
} from '../../../src/host/providers/relayone/remote-compaction.ts'

const models = {
  object: 'list', data: [
    { id: 'gpt-6-astra', supported_endpoint_types: ['openai'] },
    { id: 'claude-opus-5-5', supported_endpoint_types: ['openai', 'anthropic'] },
    { id: 'deepseek-v4.1-flash-1017', supported_endpoint_types: ['openai'] },
    { id: 'seedream-5.0', supported_endpoint_types: ['openai', 'image-generation'] },
  ],
}
const pricing = {
  data: [
    { model_name: 'gpt-6-astra', vendor_id: -1012, enable_groups: ['openai'], supported_endpoint_types: ['openai'] },
    { model_name: 'claude-opus-5-5', vendor_id: -1002, enable_groups: ['claude'], supported_endpoint_types: ['openai', 'anthropic'] },
    { model_name: 'deepseek-v4.1-flash-1017', vendor_id: -1005, enable_groups: ['domestic'], supported_endpoint_types: ['openai'] },
    { model_name: 'seedream-5.0', vendor_id: -1012, enable_groups: ['images'], supported_endpoint_types: ['openai', 'image-generation'] },
  ],
  vendors: [{ id: -1012, name: 'OpenAI' }, { id: -1002, name: 'Anthropic' }, { id: -1005, name: 'DeepSeek' }],
}
function options(model: string, tools = false): GenerateOptions {
  return {
    provider: RELAYONE_PROVIDER_ID, model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...(tools ? { tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] } : {}),
  } as GenerateOptions
}
async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of stream) result.push(chunk)
  return result
}
function fakeStores(key = 'sk-test', initialSettings = defaultRelayOneSettings()) {
  let credentials: RelayOneCredentials | null = { apiKey: key, authenticatedAt: 1 }
  let settings: RelayOneSettings = initialSettings
  const store = {
    read: async () => credentials,
    write: async (next: RelayOneCredentials) => { credentials = next },
    delete: async () => { credentials = null },
    path: () => 'memory',
  } as unknown as RelayOneCredentialStore
  const settingsStore = {
    read: async () => settings,
    updateSettings: async (patch: Partial<RelayOneSettings>) => { settings = { ...settings, ...patch }; return settings },
  } as unknown as RelayOneSettingsStore
  return {
    store, settingsStore,
    setKey(value: string) { credentials = { apiKey: value, authenticatedAt: Date.now() } },
    setSettings(value: RelayOneSettings) { settings = value },
  }
}
function catalogFetch(fetchGeneration?: (url: string, init?: RequestInit) => Promise<Response>, listing: unknown = models) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url.endsWith('/v1/models')) return new Response(JSON.stringify(listing), { status: 200 })
    if (url.endsWith('/api/pricing')) return new Response(JSON.stringify(pricing), { status: 200 })
    if (fetchGeneration !== undefined) return fetchGeneration(url, init)
    throw new Error('unexpected fetch ' + url)
  }) as unknown as typeof fetch
}
function chatResponse(text = 'ok', finishReason = 'stop'): Response {
  const frames = [
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
  ]
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200 })
}
function responsesToolStream(): Response {
  const frames = [
    { type: 'response.output_item.added', item_id: 'item_a', item: { type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'item_a', call_id: 'call_a', name: 'lookup', delta: '{"x":' },
    { type: 'response.function_call_arguments.done', item_id: 'item_a', call_id: 'call_a', name: 'lookup', arguments: '{"x":1}' },
    { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"x":1}' }], usage: { input_tokens: 2, output_tokens: 3 } } },
  ]
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { status: 200 })
}

let testHome = ''
beforeEach(async () => {
  testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'relayone-adapter-'))
  vi.stubEnv('DSH_HOME', testHome)
})
afterEach(async () => {
  resetRelayOneRemoteCompaction()
  await flushCatalogSnapshots()
  vi.unstubAllEnvs()
  const directory = path.join(testHome, 'storages')
  const files = await fs.readdir(directory).catch(() => [] as string[])
  for (const file of files) if (file.startsWith('relayone-')) await fs.unlink(path.join(directory, file))
  await fs.rmdir(directory).catch(() => undefined)
  await fs.rmdir(testHome).catch(() => undefined)
})

describe('RelayOne adapter protocol integration', () => {
  it('lists only enabled key-visible chat models and hides generation-only media', async () => {
    const stores = fakeStores()
    const fetchFn = catalogFetch()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    expect((await adapter.listModels()).map(model => model.id)).toEqual(['gpt-6-astra', 'claude-opus-5-5', 'deepseek-v4.1-flash-1017'])
    stores.setSettings({ ...defaultRelayOneSettings(), enabledModelIds: [] })
    expect(await adapter.listModels()).toEqual([])
    const resolved = await adapter.resolveModel(RELAYONE_PROVIDER_ID, 'gpt-6-astra')
    expect(resolved.reasoning?.efforts.map(item => item.id)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(resolved.context).toEqual({ contextWindow: 272000 })
  })
  it.each([false, true])('streams and replays one progress sentence alongside a tool call (native message: %s)', async nativeMessage => {
    const update = 'The two checks passed; the contract is consistent.'
    const content = [{ type: 'output_text', text: update }]
    const progress = { type: 'message', role: 'assistant', phase: 'commentary', content }
    const call = { type: 'function_call', id: 'item_a', call_id: 'call_a', name: 'lookup', arguments: '{}' }
    const frames = [
      { type: 'response.output_text.delta', delta: update },
      { type: 'response.output_item.added', item: call },
      { type: 'response.completed', response: { output: nativeMessage ? [progress, call] : [call] } },
    ]
    const bodies: Array<Record<string, unknown>> = []
    const fetchFn = catalogFetch(async (url, init) => {
      expect(url).toBe(RELAYONE_RESPONSES_URL)
      bodies.push(JSON.parse(String(init?.body)))
      const events = bodies.length === 1 ? frames : [{ type: 'response.completed', response: { output: [] } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = options('gpt-6-astra', true)
    const chunks = await collect(adapter.stream(turn))
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([{ type: 'text-delta', index: 0, text: update }])
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.reason.kind).toBe('tool-calls')
    const assistant = { role: 'assistant', source: { kind: 'model', replayState: finish?.replayState },
      content: chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : []),
    }
    const result = { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] }] }
    await collect(adapter.stream({ ...turn, messages: [...turn.messages, assistant, result] } as GenerateOptions))
    expect(bodies[1]?.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      nativeMessage ? progress : { role: 'assistant', content },
      call,
      { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
    ])
  })
  it('uses standard Responses and parses a complete function call', async () => {
    const generation = vi.fn(async (url: string, _init?: RequestInit) => {
      expect(url).toBe(RELAYONE_RESPONSES_URL)
      return responsesToolStream()
    })
    const fetchFn = catalogFetch(generation)
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const chunks = await collect(adapter.stream(options('gpt-6-astra', true)))
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls).toEqual([{ type: 'tool-call', id: 'call_a', name: 'lookup', arguments: '{"x":1}' }])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    const init = generation.mock.calls[0]?.[1]
    const request = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
    expect(request).not.toHaveProperty('originator')
  })
  it('routes related GPT requests by an opaque durable session key, and reports only metered cache reads', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchFn = catalogFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const usage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 3 }
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [], usage } }) + '\n\n')
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = () => new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const normal = { ...options('gpt-6-astra', true), sessionId: 'private-test-session' } as GenerateOptions
    const chunks = await collect(adapter().stream(normal))
    expect(chunks).toContainEqual({ type: 'usage', usage: { cacheReadTokens: 1024, inputTokens: 176, outputTokens: 3 } })
    // Changed history, a fresh adapter, and a retry must not change the conversation identity.
    const turn2 = { ...normal, system: 'a different prefix after compaction' }
    await collect(adapter().stream(turn2))
    await collect(adapter().stream(turn2))
    await collect(adapter().stream({ ...normal, sessionId: 'another-session' } as GenerateOptions))
    await collect(adapter().stream(options('gpt-6-astra')))
    await collect(adapter().stream({ ...normal, purpose: 'title' } as unknown as GenerateOptions))
    stores.setKey('another-opaque-fixture')
    await catalog.refresh(true)
    await collect(adapter().stream(normal))
    const keys = bodies.map(body => body.prompt_cache_key)
    expect(keys[0]).toEqual(expect.stringMatching(/^dsh-[a-f0-9]{32}$/))
    expect(keys.slice(1, 3)).toEqual([keys[0], keys[0]])
    expect(keys[3]).toEqual(expect.any(String))
    expect(keys[3]).not.toEqual(keys[0])
    expect(keys.slice(4, 6)).toEqual([undefined, undefined])
    expect(keys[6]).toEqual(expect.any(String))
    expect(keys[6]).not.toEqual(keys[0])
    const disabled = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn, promptCache: { mode: 'none' } })
    await collect(disabled.stream(normal))
    expect(bodies.at(-1)).not.toHaveProperty('prompt_cache_key')
  })
  it('sends Opus 5.5 effort through Messages without a legacy budget or fallback', async () => {
    const generation = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      if (url !== RELAYONE_MESSAGES_URL || body.thinking?.type !== 'adaptive'
        || 'budget_tokens' in body.thinking || body.output_config?.effort !== 'max' || 'temperature' in body) {
        return new Response(JSON.stringify({ error: {
          message: 'claude-opus-5-5 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort',
        } }), { status: 400 })
      }
      return new Response('data: {"type":"message_stop"}\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation)
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const model = 'claude-opus-5-5'
    const resolved = await adapter.resolveModel(RELAYONE_PROVIDER_ID, model)
    expect(resolved.reasoning?.efforts.map(item => item.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    const chunks = await collect(adapter.stream({ ...options(model), temperature: 0.3, reasoningEffort: 'max' } as GenerateOptions))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(generation).toHaveBeenCalledTimes(1)
  })
  it('resolves decorated catalog ids and sends adaptive Messages with the original wire id', async () => {
    const decoratedModels = {
      object: 'list',
      data: [
        { id: 'claude-opus-5-5[1m] (0.1x)', supported_endpoint_types: ['openai', 'anthropic'] },
        { id: 'claude-opus-5-5 (1.2x)', supported_endpoint_types: ['openai', 'anthropic'] },
        { id: 'deepseek-v4.1-flash (0.35x)', supported_endpoint_types: ['openai'] },
      ],
    }
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    const generation = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return url === RELAYONE_CHAT_URL ? chatResponse() : new Response('data: {"type":"message_stop"}\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, decoratedModels)
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const claudeIds = ['claude-opus-5-5[1m] (0.1x)', 'claude-opus-5-5 (1.2x)']
    for (const model of claudeIds) {
      await expect(adapter.resolveModel(RELAYONE_PROVIDER_ID, model))
        .resolves.toMatchObject({ id: model, context: { contextWindow: 1_000_000 } })
      await collect(adapter.stream({ ...options(model), reasoningEffort: 'high' } as GenerateOptions))
    }
    await expect(adapter.resolveModel(RELAYONE_PROVIDER_ID, 'deepseek-v4.1-flash (0.35x)'))
      .resolves.toMatchObject({
        id: 'deepseek-v4.1-flash (0.35x)',
        context: { contextWindow: 1_000_000 },
        defaultMaxTokens: 393_216,
      })
    await collect(adapter.stream({ ...options('deepseek-v4.1-flash (0.35x)'), reasoningEffort: 'high' } as GenerateOptions))

    expect(seen).toHaveLength(3)
    for (const [index, model] of claudeIds.entries()) {
      expect(seen[index]!.url).toBe(RELAYONE_MESSAGES_URL)
      expect(seen[index]!.body).toMatchObject({
        model,
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'high' },
      })
      expect(seen[index]!.body.thinking).not.toHaveProperty('budget_tokens')
    }
    expect(seen[2]!.url).toBe(RELAYONE_CHAT_URL)
    expect(seen[2]!.body).toMatchObject({ model: 'deepseek-v4.1-flash (0.35x)', reasoning_effort: 'high' })
  })

  it('retries an unknown Claude id once on an explicit adaptive-thinking 400 and remembers success by key and model', async () => {
    const model = 'claude-opus-6-preview'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const thinking = body.thinking as Record<string, unknown> | undefined
      const outputConfig = body.output_config as Record<string, unknown> | undefined
      if (thinking?.type !== 'adaptive' || 'budget_tokens' in thinking || outputConfig?.effort !== 'high') {
        return Response.json({ error: { message: model + ' requires adaptive thinking' } }, { status: 400 })
      }
      return new Response('data: {"type":"message_stop"}\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options(model), reasoningEffort: 'high' } as GenerateOptions

    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(2)
    expect(bodies[0]!).toMatchObject({ model, thinking: { type: 'enabled', budget_tokens: 16_384 } })
    expect(bodies[1]!).toMatchObject({
      model,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
    })
    expect(bodies[1]!.thinking).not.toHaveProperty('budget_tokens')

    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(3)
    expect(bodies[2]!.thinking).toEqual({ type: 'adaptive', display: 'summarized' })

    stores.setKey('sk-other')
    await catalog.refresh(true)
    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(5)
    expect(bodies[3]!.thinking).toEqual({ type: 'enabled', budget_tokens: 16_384 })
    expect(bodies[4]!.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  })

  it('does not share forced adaptive learning across decorated wire ids on one key', async () => {
    const first = 'claude-opus-6-preview (0.1x)'
    const second = 'claude-opus-6-preview (0.2x)'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const thinking = body.thinking as Record<string, unknown> | undefined
      if (thinking?.type === 'adaptive') return new Response('data: {"type":"message_stop"}\n\n')
      return Response.json({ error: { message: String(body.model) + ' requires adaptive thinking' } }, { status: 400 })
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, {
      object: 'list',
      data: [first, second].map(id => ({ id, supported_endpoint_types: ['anthropic'] })),
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await collect(adapter.stream({ ...options(first), reasoningEffort: 'high' } as GenerateOptions))
    await collect(adapter.stream({ ...options(second), reasoningEffort: 'high' } as GenerateOptions))

    expect(generation).toHaveBeenCalledTimes(4)
    expect(bodies[0]!).toMatchObject({ model: first, thinking: { type: 'enabled', budget_tokens: 16_384 } })
    expect(bodies[1]!).toMatchObject({ model: first, thinking: { type: 'adaptive', display: 'summarized' } })
    expect(bodies[2]!).toMatchObject({ model: second, thinking: { type: 'enabled', budget_tokens: 16_384 } })
    expect(bodies[3]!).toMatchObject({ model: second, thinking: { type: 'adaptive', display: 'summarized' } })
  })

  it('does not remember a failed adaptive retry or retry any other Anthropic 400', async () => {
    const model = 'claude-opus-6-preview'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const thinking = body.thinking as Record<string, unknown> | undefined
      if (thinking?.type === 'adaptive') {
        return Response.json({ error: { message: 'invalid adaptive request' } }, { status: 400 })
      }
      return Response.json({ error: { message: model + ' requires adaptive thinking' } }, { status: 400 })
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options(model), reasoningEffort: 'high' } as GenerateOptions

    await expect(collect(adapter.stream(turn))).rejects.toThrow(/invalid adaptive request/)
    expect(generation).toHaveBeenCalledTimes(2)
    await expect(collect(adapter.stream(turn))).rejects.toThrow(/invalid adaptive request/)
    expect(generation).toHaveBeenCalledTimes(4)
    expect(bodies[2]!.thinking).toEqual({ type: 'enabled', budget_tokens: 16_384 })
  })

  it('does not treat another Anthropic 400 as adaptive thinking', async () => {
    const model = 'claude-opus-5-5[1m] (0.1x)'
    const generation = vi.fn(async () => Response.json({ error: { message: 'invalid parameter' } }, { status: 400 }))
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await expect(collect(adapter.stream({ ...options(model), reasoningEffort: 'high' } as GenerateOptions)))
      .rejects.toThrow(/invalid parameter/)
    expect(generation).toHaveBeenCalledTimes(1)
  })

  it('routes a decorated OpenAI family id through Responses and writes its cache key', async () => {
    const model = 'o3 (0.1x)'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(RELAYONE_RESPONSES_URL)
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response('data: ' + JSON.stringify({
        type: 'response.completed',
        response: { output: [], usage: { input_tokens: 2, output_tokens: 1 } },
      }) + '\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['openai'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await collect(adapter.stream({ ...options(model), sessionId: 'decorated-o3' } as GenerateOptions))
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.model).toBe(model)
    expect(bodies[0]!.prompt_cache_key).toEqual(expect.stringMatching(/^dsh-[a-f0-9]{32}$/))
  })

  it('applies explicit adaptive-thinking 400 evidence to a known non-default Claude policy', async () => {
    const model = 'claude-opus-4-6'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const thinking = body.thinking as Record<string, unknown> | undefined
      if (thinking?.type !== 'adaptive' || 'budget_tokens' in thinking) {
        return Response.json({ error: { message: model + ' requires adaptive thinking' } }, { status: 400 })
      }
      return new Response('data: {"type":"message_stop"}\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = options(model)

    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(2)
    expect(bodies[0]).toMatchObject({ model })
    expect(bodies[0]!.thinking).toBeUndefined()
    expect(bodies[1]).toMatchObject({ model, thinking: { type: 'adaptive', display: 'summarized' } })
    expect(bodies[1]!.thinking).not.toHaveProperty('budget_tokens')

    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(3)
    expect(bodies[2]).toMatchObject({ model, thinking: { type: 'adaptive', display: 'summarized' } })
  })

  it('does not apply adaptive retry to the same 400 text outside Anthropic Messages', async () => {
    const model = 'o3 (0.1x)'
    const generation = vi.fn(async () => Response.json(
      { error: { message: model + ' requires adaptive thinking' } },
      { status: 400 },
    ))
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['openai'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await expect(collect(adapter.stream(options(model)))).rejects.toThrow(/requires adaptive thinking/)
    expect(generation).toHaveBeenCalledTimes(1)
  })

  it('does not apply adaptive retry to a non-Claude model on Anthropic Messages', async () => {
    const model = 'gemini-4-carbon'
    const generation = vi.fn(async () => Response.json(
      { error: { message: model + ' requires adaptive thinking' } },
      { status: 400 },
    ))
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await expect(collect(adapter.stream(options(model)))).rejects.toThrow(/requires adaptive thinking/)
    expect(generation).toHaveBeenCalledTimes(1)
  })

  it('does not add another retry when a remembered adaptive shape still gets the same 400', async () => {
    const model = 'claude-opus-6-preview'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const thinking = body.thinking as Record<string, unknown> | undefined
      if (thinking?.type !== 'adaptive') {
        return Response.json({ error: { message: model + ' requires adaptive thinking' } }, { status: 400 })
      }
      return new Response('data: {"type":"message_stop"}\n\n')
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options(model), reasoningEffort: 'high' } as GenerateOptions

    await collect(adapter.stream(turn))
    expect(generation).toHaveBeenCalledTimes(2)
    generation.mockImplementation(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ error: { message: model + ' requires adaptive thinking' } }, { status: 400 })
    })
    await expect(collect(adapter.stream(turn))).rejects.toThrow(/requires adaptive thinking/)
    expect(generation).toHaveBeenCalledTimes(3)
    expect(bodies[2]).toMatchObject({ model, thinking: { type: 'adaptive', display: 'summarized' } })
  })

  it('does not retry an ordinary 400 for an unknown Claude id whose first request uses a budget', async () => {
    const model = 'claude-opus-6-preview'
    const bodies: Array<Record<string, unknown>> = []
    const generation = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ error: { message: 'invalid parameter' } }, { status: 400 })
    })
    const stores = fakeStores()
    const fetchFn = catalogFetch(generation, { object: 'list', data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    await expect(collect(adapter.stream({ ...options(model), reasoningEffort: 'high' } as GenerateOptions)))
      .rejects.toThrow(/invalid parameter/)
    expect(generation).toHaveBeenCalledTimes(1)
    expect(bodies[0]).toMatchObject({ model, thinking: { type: 'enabled', budget_tokens: 16_384 } })
  })

  it('uses native Anthropic headers and Chat for DeepSeek', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn = catalogFetch(async (url, init) => {
      seen.push({ url, init })
      if (url === RELAYONE_MESSAGES_URL) {
        expect(new Headers(init?.headers).get('anthropic-version')).toBe('2023-06-01')
        const frames = [
          { type: 'message_start', message: { usage: { input_tokens: 2 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]
        return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { status: 200 })
      }
      expect(url).toBe(RELAYONE_CHAT_URL)
      return chatResponse('deepseek')
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    await expect(adapter.resolveModel(RELAYONE_PROVIDER_ID, 'deepseek-v4.1-flash-1017'))
      .resolves.toMatchObject({ defaultMaxTokens: 393_216 })
    const forSession = (model: string) => ({ ...options(model), sessionId: 'test-conversation' } as GenerateOptions)
    const claude = await collect(adapter.stream(forSession('claude-opus-5-5')))
    const deepseek = await collect(adapter.stream(forSession('deepseek-v4.1-flash-1017')))
    const claudeBody = JSON.parse(String(seen[0]?.init?.body))
    const chatBody = JSON.parse(String(seen[1]?.init?.body))
    expect(claudeBody.metadata?.user_id).toEqual(expect.any(String))
    expect(claudeBody).not.toHaveProperty('prompt_cache_key')
    expect(chatBody).not.toHaveProperty('prompt_cache_key')
    expect(chatBody).not.toHaveProperty('metadata')
    expect(chatBody.max_completion_tokens).toBe(393_216)
    expect(chatBody).not.toHaveProperty('max_tokens')
    expect(JSON.stringify(claude)).toContain('claude')
    expect(JSON.stringify(deepseek)).toContain('deepseek')
    expect(seen.map(item => item.url)).toEqual([RELAYONE_MESSAGES_URL, RELAYONE_CHAT_URL])
  })
  it('keeps every streaming model protocol uncompressed', async () => {
    const seen: Array<{ url: string; headers: Headers }> = []
    const fetchFn = catalogFetch(async (url, init) => {
      seen.push({ url, headers: new Headers(init?.headers) })
      if (url === RELAYONE_RESPONSES_URL) {
        return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [] } }) + '\n\n')
      }
      if (url === RELAYONE_MESSAGES_URL) return new Response('data: {"type":"message_stop"}\n\n')
      if (url === RELAYONE_CHAT_URL) return chatResponse()
      throw new Error('unexpected fetch ' + url)
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })

    for (const model of ['gpt-6-astra', 'claude-opus-5-5', 'deepseek-v4.1-flash-1017']) {
      await collect(adapter.stream(options(model)))
    }

    expect(seen.map(item => item.url)).toEqual([RELAYONE_RESPONSES_URL, RELAYONE_MESSAGES_URL, RELAYONE_CHAT_URL])
    expect(seen.map(item => item.headers.get('accept-encoding'))).toEqual(['identity', 'identity', 'identity'])
    expect(seen.every(item => item.headers.get('accept') === 'text/event-stream')).toBe(true)
  })

  it('preserves an explicit small output cap and reports length without auto-continuing', async () => {
    const bodies: Record<string, unknown>[] = []
    let generationCalls = 0
    const fetchFn = catalogFetch(async (_url, init) => {
      generationCalls += 1
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return chatResponse('partial', 'length')
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const chunks = await collect(adapter.stream({ ...options('deepseek-v4.1-flash-1017'), maxTokens: 4096 }))
    expect(bodies[0]?.max_completion_tokens).toBe(4096)
    expect(generationCalls).toBe(1)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('falls back once on an explicit Responses refusal and caches by key/model', async () => {
    const generationUrls: string[] = []
    const keys: unknown[] = []
    const fetchFn = catalogFetch(async (url, init) => {
      generationUrls.push(url)
      keys.push(JSON.parse(String(init?.body)).prompt_cache_key)
      if (url === RELAYONE_RESPONSES_URL) return new Response(JSON.stringify({ error: { message: 'unsupported endpoint: responses' } }), { status: 400 })
      return chatResponse('fallback')
    })
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options('gpt-6-astra'), sessionId: 'fallback-test' } as GenerateOptions
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('fallback')
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('fallback')
    expect(keys).toEqual([expect.any(String), keys[0], keys[0]])
    expect(generationUrls).toEqual([RELAYONE_RESPONSES_URL, RELAYONE_CHAT_URL, RELAYONE_CHAT_URL])
  })
  it('does not disguise an ordinary request error as a protocol fallback', async () => {
    const generation = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'invalid tool arguments for sk-test' } }), { status: 400 }))
    const fetchFn = catalogFetch(generation)
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    await expect(collect(adapter.stream(options('gpt-6-astra', true)))).rejects.toThrow(/invalid tool arguments for \[REDACTED\]/)
    expect(generation).toHaveBeenCalledTimes(1)
  })

  it('runs native compaction with the v2 header and replays the scoped checkpoint', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const headers: Headers[] = []
    const compaction = { type: 'compaction', id: 'cp-relay-1', encrypted_content: 'opaque-checkpoint' }
    const fetchFn = catalogFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      headers.push(new Headers(init?.headers))
      const events = bodies.length === 1
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'ok' },
            { type: 'response.completed', response: { output: [] } },
          ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 128 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = {
      ...options('gpt-6-astra'),
      sessionId: 'relay-native-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }],
    } as unknown as GenerateOptions
    const chunks = await collect(adapter.stream(turn))
    expect(chunks.filter(chunk => chunk.type === 'text-delta')).toEqual([{ type: 'text-delta', index: 0, text: 'ok' }])
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(headers[0]!.get('x-codex-beta-features')).toBe('remote_compaction_v2')
    expect(headers[1]!.get('x-codex-beta-features')).toBeNull()
    expect(bodies[1]!.input).toContainEqual(compaction)
    expect(bodies[1]!.input).not.toContainEqual({ type: 'compaction_trigger' })
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.replayState).toMatchObject({
      response: {
        nativeCompaction: {
          model: 'gpt-6-astra',
          scope: relayOneCredentialFingerprint({ apiKey: 'sk-test', authenticatedAt: 1 }),
          item: compaction,
        },
      },
    })
    const assistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'model', replayState: finish?.replayState },
    }
    stores.setSettings({ ...defaultRelayOneSettings(), contextWindowOverrides: { 'gpt-6-astra': 1_000_000 } })
    const second = await collect(adapter.stream({
      ...turn,
      messages: [...turn.messages, assistant, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
    } as GenerateOptions))
    expect(bodies).toHaveLength(3)
    expect(bodies[2]!.input).toEqual([
      compaction,
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ])
    const secondFinish = second.find(chunk => chunk.type === 'finish')
    expect(secondFinish?.replayState).not.toHaveProperty('response.nativeCompaction')
    const secondAssistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      // Older adapters repeated the origin metadata on every later reply.
      source: { kind: 'model', replayState: finish?.replayState },
    }
    await collect(adapter.stream({
      ...turn,
      messages: [...turn.messages, assistant, { role: 'user', content: [{ type: 'text', text: 'next' }] }, secondAssistant, { role: 'user', content: [{ type: 'text', text: 'after' }] }],
    } as GenerateOptions))
    expect(bodies).toHaveLength(4)
    expect(bodies[3]!.input).toEqual([
      compaction,
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'next' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'after' }] },
    ])
  })

  it('forces native compaction for a DSH compaction transaction below the automatic threshold', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-relay-forced', encrypted_content: 'opaque-checkpoint' }
    const fetchFn = catalogFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'summary' },
            { type: 'response.completed', response: { output: [] } },
          ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 1_000_000 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const summaryRequest = {
      ...options('gpt-6-astra'), sessionId: 'relay-forced-session', purpose: 'compaction',
    } as GenerateOptions
    await collect(adapter.stream(summaryRequest))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]!.input).toContainEqual(compaction)

    vi.stubEnv('DSH_RELAYONE_REMOTE_COMPACTION', '0')
    bodies.length = 0
    await collect(adapter.stream(summaryRequest))
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]!.input)).not.toContain('compaction_trigger')
    vi.unstubAllEnvs()
  })

  it('schedules native compaction from the previous server count', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-relay-anchor', encrypted_content: 'opaque-checkpoint' }
    const fetchFn = catalogFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [
            { type: 'response.output_item.done', item: compaction },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [{ type: 'response.completed', response: { output: [], usage: { input_tokens: 2_000, output_tokens: 3 } } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 1_000_000 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = {
      ...options('gpt-6-astra'),
      sessionId: 'relay-anchor-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(48_000) }] }],
    } as unknown as GenerateOptions
    const first = await collect(adapter.stream(turn))
    const finish = first.find(chunk => chunk.type === 'finish') as any
    expect(finish.replayState.response).toMatchObject({
      provider: 'relayone', model: 'gpt-6-astra',
      contextAnchor: { inputTokens: 2_000, payloadTokens: expect.any(Number) },
    })

    stores.setSettings({ ...defaultRelayOneSettings(), contextWindowOverrides: { 'gpt-6-astra': 10_000 } })
    const next = (replayState: unknown): GenerateOptions => ({
      ...turn,
      messages: [
        ...turn.messages,
        { role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'relayone', model: 'gpt-6-astra', replayState } },
        { role: 'user', content: [{ type: 'text', text: 'next task' }] },
      ],
    }) as unknown as GenerateOptions
    bodies.length = 0
    await collect(adapter.stream(next(finish.replayState)))
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.input).not.toContainEqual({ type: 'compaction_trigger' })

    const { contextAnchor: _dropped, ...withoutAnchor } = finish.replayState.response
    bodies.length = 0
    const compacted = await collect(adapter.stream(next({ response: withoutAnchor })))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect((compacted.find(chunk => chunk.type === 'finish') as any).replayState.response.contextAnchor).toBeUndefined()
  })

  it('recompacts accumulated history and advances from checkpoint A to B', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let compactionCount = 0
    const nextCompaction = () => ({ type: 'compaction', id: `cp-${++compactionCount}`, encrypted_content: `opaque-${compactionCount}` })
    const fetchFn = catalogFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      const input = Array.isArray(body.input) ? body.input as Array<Record<string, unknown>> : []
      const events = input.at(-1)?.type === 'compaction_trigger'
        ? [
            { type: 'response.output_item.done', item: nextCompaction() },
            { type: 'response.completed', response: { output: [] } },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'ok' },
            { type: 'response.completed', response: { output: [] } },
          ]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 128 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = {
      ...options('gpt-6-astra'),
      sessionId: 'relay-recompaction-session',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }],
    } as unknown as GenerateOptions
    const first = await collect(adapter.stream(turn))
    const firstFinish = first.find(chunk => chunk.type === 'finish')
    const firstCheckpoint = (firstFinish?.replayState as any)?.response.nativeCompaction.item
    expect(firstCheckpoint).toMatchObject({ id: 'cp-1' })
    const firstAssistant = {
      role: 'assistant', content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'model', replayState: firstFinish?.replayState },
    }
    const grownMessages = [...turn.messages, firstAssistant, { role: 'user', content: [{ type: 'text', text: 'new-'.repeat(400) }] }]
    const second = await collect(adapter.stream({ ...turn, messages: grownMessages } as GenerateOptions))
    expect(bodies).toHaveLength(4)
    expect((bodies[2]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[2]!.input).toContainEqual(firstCheckpoint)
    expect((bodies[3]!.input as unknown[]).at(-1)).not.toEqual({ type: 'compaction_trigger' })
    const secondFinish = second.find(chunk => chunk.type === 'finish')
    const secondCheckpoint = (secondFinish?.replayState as any)?.response.nativeCompaction.item
    expect(secondCheckpoint).toMatchObject({ id: 'cp-2' })
    expect(bodies[3]!.input).toContainEqual(secondCheckpoint)
    expect(bodies[3]!.input).not.toContainEqual(firstCheckpoint)

    const secondAssistant = {
      role: 'assistant', content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'model', replayState: secondFinish?.replayState },
    }
    await collect(adapter.stream({ ...turn, messages: [...grownMessages, secondAssistant] } as GenerateOptions))
    expect(bodies).toHaveLength(5)
    expect((bodies[4]!.input as unknown[]).at(-1)).not.toEqual({ type: 'compaction_trigger' })
    expect(bodies[4]!.input).toContainEqual(secondCheckpoint)

    stores.setSettings({ ...defaultRelayOneSettings(), contextWindowOverrides: { 'gpt-6-astra': 1_000_000 } })
    await collect(adapter.stream({
      ...turn,
      messages: [...grownMessages, secondAssistant, { role: 'user', content: [{ type: 'text', text: 'after' }] }],
    } as GenerateOptions))
    expect(bodies).toHaveLength(6)
    expect(bodies[5]!.input).toContainEqual(secondCheckpoint)
    expect(bodies[5]!.input).toContainEqual({ role: 'user', content: [{ type: 'input_text', text: 'after' }] })
    expect(bodies[5]!.input).not.toContainEqual(firstCheckpoint)
  })

  it('falls back to the full request and releases DSH compaction when the trigger is ignored', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchFn = catalogFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [] } }) + '\n\n')
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 128 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = {
      ...options('gpt-6-astra'),
      sessionId: 'relay-native-refusal',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }],
    } as unknown as GenerateOptions
    await collect(adapter.stream(turn))
    expect(bodies).toHaveLength(2)
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]!.input).not.toContainEqual({ type: 'compaction_trigger' })
    expect(relayOneRemoteCompactionOwns('relay-native-refusal', 'gpt-6-astra')).toBe(false)
    await collect(adapter.stream(turn))
    expect(bodies).toHaveLength(3)
    expect(bodies[2]!.input).not.toContainEqual({ type: 'compaction_trigger' })
  })

  it('drops a rejected stored checkpoint and retries the complete transcript once', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-stale', encrypted_content: 'stale-opaque-state' }
    const fetchFn = catalogFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (bodies.length === 1) {
        return new Response([
          { type: 'response.output_item.done', item: compaction },
          { type: 'response.completed', response: { output: [] } },
        ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
      }
      if (bodies.length === 3) {
        return Response.json({ error: { message: 'invalid_encrypted_content' } }, { status: 400 })
      }
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [] } }) + '\n\n')
    })
    const stores = fakeStores('sk-test', {
      ...defaultRelayOneSettings(),
      contextWindowOverrides: { 'gpt-6-astra': 128 },
    })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = {
      ...options('gpt-6-astra'),
      sessionId: 'relay-stale-checkpoint',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(400) }] }],
    } as unknown as GenerateOptions
    const first = await collect(adapter.stream(turn))
    const firstFinish = first.find(chunk => chunk.type === 'finish')
    const assistant = {
      role: 'assistant', content: [],
      source: { kind: 'model', replayState: firstFinish?.replayState },
    }
    await collect(adapter.stream({
      ...turn,
      messages: [...turn.messages, assistant, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
    } as GenerateOptions))
    expect(bodies).toHaveLength(4)
    expect(bodies[2]!.input).toContainEqual(compaction)
    expect(bodies[3]!.input).not.toContainEqual(compaction)
    expect(JSON.stringify(bodies[3]!.input)).toContain('old-')
    expect(JSON.stringify(bodies[3]!.input)).toContain('next')
    expect(relayOneRemoteCompactionOwns('relay-stale-checkpoint', 'gpt-6-astra')).toBe(false)
  })

  it('does not replay a checkpoint across credentials or models', () => {
    const checkpoint: RelayOneRemoteCompactionCheckpoint = {
      model: 'gpt-6-astra', scope: 'key-a',
      item: { type: 'compaction', encrypted_content: 'opaque' },
    }
    const messages = [{
      role: 'assistant', content: [],
      source: { kind: 'model', replayState: { response: { nativeCompaction: relayOneCompactionReplayMetadata(checkpoint) } } },
    }] as never
    expect(latestRelayOneCompaction(messages, 'gpt-6-astra', 'key-a')?.checkpoint).toEqual(checkpoint)
    expect(latestRelayOneCompaction(messages, 'gpt-6-astra', 'key-b')).toBeNull()
    expect(latestRelayOneCompaction(messages, 'gpt-6-other', 'key-a')).toBeNull()
  })

  it('turns an in-band upstream failure into the retryable server class', async () => {
    const fetchFn = catalogFetch(async () => new Response('data: ' + JSON.stringify({
      type: 'response.failed',
      response: { error: { code: 'upstream_error', message: 'Upstream service temporarily unavailable' } },
    }) + '\n\n'))
    const stores = fakeStores()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    await expect(collect(adapter.stream(options('gpt-6-astra')))).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      message: 'Upstream service temporarily unavailable',
    })
    const policy = adapter.providerRetryPolicy()
    expect(policy.mode === 'normal' ? policy.retryableCodes : []).toContain('SERVER_ERROR')
  })
})

describe('RelayOne catalog manager credential scope', () => {
  it('warm performs no network and refresh notifies only for actual content changes', async () => {
    const stores = fakeStores()
    const changed = vi.fn()
    const fetchFn = catalogFetch()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn, onChanged: changed })
    await catalog.warm()
    expect(fetchFn).not.toHaveBeenCalled()
    await catalog.refresh(true)
    await catalog.refresh(true)
    expect(changed).toHaveBeenCalledTimes(1)
  })
  it('keeps the last good catalog on a malformed 200 and clears the snapshot on a valid empty listing', async () => {
    const stores = fakeStores()
    const fetchFn = catalogFetch()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const snapshotName = catalogSnapshotName('relayone', relayOneCredentialFingerprint({ apiKey: 'sk-test', authenticatedAt: 1 }))
    await expect(fs.access(catalogSnapshotPath(snapshotName))).resolves.toBeUndefined()
    const mock = fetchFn as unknown as ReturnType<typeof vi.fn>
    mock.mockImplementation(async (input: RequestInfo | URL) => String(input).endsWith('/v1/models') ? Response.json({ unexpected: true }) : Response.json(pricing))
    await catalog.refresh(true)
    expect(catalog.snapshot().state).toBe('stale')
    expect(catalog.snapshot().entries.length).toBeGreaterThan(0)
    mock.mockImplementation(async (input: RequestInfo | URL) => String(input).endsWith('/v1/models') ? Response.json({ data: [] }) : Response.json(pricing))
    await catalog.refresh(true)
    expect(catalog.snapshot().entries).toEqual([])
    await expect(fs.access(catalogSnapshotPath(snapshotName))).rejects.toThrow()
  })
  it('clears the previous key catalog before serving a replacement key', async () => {
    const stores = fakeStores('sk-a')
    const fetchFn = catalogFetch()
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    expect(catalog.snapshot().entries.some(entry => entry.id === 'gpt-6-astra')).toBe(true)
    stores.setKey('sk-b')
    await catalog.warm()
    expect(catalog.snapshot().entries).toEqual([])
  })
})
describe('RelayOne selected chat protocols', () => {
  const messagesResponse = (text = 'locked') => new Response([
    { type: 'message_start', message: { usage: { input_tokens: 2 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { status: 200 })
  const responsesText = (text = 'locked') => new Response(
    'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: text }) + '\n\n'
    + 'data: ' + JSON.stringify({ type: 'response.completed', response: { output: [] } }) + '\n\n', { status: 200 })
  const generationReply = (url: string, text = 'locked') => url === RELAYONE_RESPONSES_URL ? responsesText(text)
    : url === RELAYONE_MESSAGES_URL ? messagesResponse(text) : chatResponse(text)

  it.each([
    { protocol: 'openai-responses', url: RELAYONE_RESPONSES_URL },
    { protocol: 'openai-chat', url: RELAYONE_CHAT_URL },
    { protocol: 'anthropic', url: RELAYONE_MESSAGES_URL },
  ] as const)('sends a manual $protocol lock to its own endpoint and wire mapping', async ({ protocol, url: expectedUrl }) => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchFn = catalogFetch(async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return generationReply(url)
    })
    const stores = fakeStores('sk-test', { ...defaultRelayOneSettings(), protocol })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const chunks = await collect(adapter.stream(options('gpt-6-astra')))
    expect(JSON.stringify(chunks)).toContain('locked')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(expectedUrl)
    if (protocol === 'openai-responses') {
      expect(Array.isArray(seen[0]!.body.input)).toBe(true)
      expect(seen[0]!.body).not.toHaveProperty('messages')
    } else {
      expect(Array.isArray(seen[0]!.body.messages)).toBe(true)
    }
    if (protocol === 'anthropic') expect(seen[0]!.body).toMatchObject({ model: 'gpt-6-astra' })
  })

  it.each([
    { protocol: 'openai-responses', path: '/v1/responses' },
    { protocol: 'openai-chat', path: '/v1/chat/completions' },
    { protocol: 'anthropic', path: '/v1/messages' },
  ] as const)('sends $protocol requests to the selected address and follows a later switch', async ({ protocol, path: expectedPath }) => {
    const urls: string[] = []
    const fetchFn = catalogFetch(async url => {
      urls.push(url)
      return url.endsWith('/responses') ? responsesText() : url.endsWith('/messages') ? messagesResponse() : chatResponse('locked')
    })
    const settings = { ...defaultRelayOneSettings(), protocol }
    const stores = fakeStores('sk-test', { ...settings, endpoint: 'mossbridge' })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    await collect(adapter.stream(options('gpt-6-astra')))
    stores.setSettings({ ...settings, endpoint: 'z1rry-cf' })
    await collect(adapter.stream(options('gpt-6-astra')))
    expect(urls).toEqual(['https://mossbridge.top' + expectedPath, 'https://api.z1rry.cyou' + expectedPath])
  })

  async function pooledAccount(apiKey = 'sk-test'): Promise<{ pool: RelayOneAccountPool; accountId: string }> {
    let data: PoolData<RelayOnePoolAccount> | null = null
    const pool = new RelayOneAccountPool({ store: null, backend: {
      load: async () => data === null ? null : structuredClone(data),
      save: async value => { data = structuredClone(value) },
      clear: async () => { data = null },
    } })
    const account = await pool.addAccount({ apiKey, authenticatedAt: 1 }, 'main')
    return { pool, accountId: account.id }
  }

  it('lets the active account override the line lock and uses its auto mode for learned fallback', async () => {
    const { pool, accountId } = await pooledAccount()
    const urls: string[] = []
    let fallbackOnResponses = false
    const fetchFn = catalogFetch(async url => {
      urls.push(url)
      if (fallbackOnResponses && url === RELAYONE_RESPONSES_URL) {
        return new Response(JSON.stringify({ error: { message: 'unsupported endpoint: responses' } }), { status: 400 })
      }
      return generationReply(url, 'account-selected')
    })
    const stores = fakeStores('sk-test', { ...defaultRelayOneSettings(), protocol: 'anthropic', accountProtocols: { [accountId]: 'openai-chat' } })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn, accountPool: pool })
    expect(JSON.stringify(await collect(adapter.stream(options('gpt-6-astra'))))).toContain('account-selected')
    expect(urls).toEqual([RELAYONE_CHAT_URL])

    urls.length = 0
    fallbackOnResponses = true
    stores.setSettings({ ...defaultRelayOneSettings(), protocol: 'anthropic', accountProtocols: { [accountId]: 'auto' } })
    expect(JSON.stringify(await collect(adapter.stream(options('gpt-6-astra'))))).toContain('account-selected')
    expect(urls).toEqual([RELAYONE_RESPONSES_URL, RELAYONE_CHAT_URL])
  })

  it('ignores a cached fallback under a strict lock, redacts refusals and does not write new fallback state', async () => {
    const urls: string[] = []
    let refuseResponses = true
    const fetchFn = catalogFetch(async url => {
      urls.push(url)
      if (url === RELAYONE_RESPONSES_URL) {
        if (refuseResponses) return new Response(JSON.stringify({ error: { message: 'unsupported endpoint: responses for sk-test' } }), { status: 400 })
        return responsesText('fresh-responses')
      }
      if (url === RELAYONE_MESSAGES_URL) {
        return new Response(JSON.stringify({ error: { message: 'unsupported endpoint: messages' } }), { status: 404 })
      }
      return chatResponse('fallback')
    })
    const stores = fakeStores('sk-test')
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    expect(JSON.stringify(await collect(adapter.stream(options('gpt-6-astra'))))).toContain('fallback')
    expect(urls).toEqual([RELAYONE_RESPONSES_URL, RELAYONE_CHAT_URL])

    urls.length = 0
    stores.setSettings({ ...defaultRelayOneSettings(), protocol: 'openai-responses' })
    let failure: (Error & { relayOneStatus?: number; relayOneDetail?: string; code?: string }) | undefined
    try { await collect(adapter.stream(options('gpt-6-astra'))) } catch (error) { failure = error as typeof failure }
    expect(failure).toBeDefined()
    expect(failure?.message).toContain('openai-responses')
    expect(failure?.message).toContain('selected manually')
    expect(failure?.relayOneStatus).toBe(400)
    expect(failure?.relayOneDetail).toContain('unsupported endpoint: responses')
    expect(failure?.code).toBe('PROVIDER_ERROR')
    expect(failure?.message).not.toContain('sk-test')
    expect(failure?.relayOneDetail).not.toContain('sk-test')
    expect(urls).toEqual([RELAYONE_RESPONSES_URL])

    urls.length = 0
    stores.setSettings(defaultRelayOneSettings())
    expect(JSON.stringify(await collect(adapter.stream(options('gpt-6-astra'))))).toContain('fallback')
    expect(urls).toEqual([RELAYONE_CHAT_URL])

    // A fresh adapter has never learned a fallback for this model. A strict refusal must not seed one.
    const fresh = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    urls.length = 0
    stores.setSettings({ ...defaultRelayOneSettings(), protocol: 'anthropic' })
    await expect(collect(fresh.stream(options('gpt-6-astra')))).rejects.toThrow(/anthropic/)
    expect(urls).toEqual([RELAYONE_MESSAGES_URL])
    urls.length = 0
    refuseResponses = false
    stores.setSettings(defaultRelayOneSettings())
    expect(JSON.stringify(await collect(fresh.stream(options('gpt-6-astra'))))).toContain('fresh-responses')
    expect(urls).toEqual([RELAYONE_RESPONSES_URL])
  })

  it.each(['openai-chat', 'anthropic'] as const)('never starts Responses remote compaction when %s is forced', async protocol => {
    const seen: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
    const fetchFn = catalogFetch(async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) })
      return generationReply(url)
    })
    const stores = fakeStores('sk-test', { ...defaultRelayOneSettings(), protocol, contextWindowOverrides: { 'gpt-6-astra': 128 } })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options('gpt-6-astra'), sessionId: 'locked-compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(500) }] }] } as unknown as GenerateOptions
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('locked')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(protocol === 'anthropic' ? RELAYONE_MESSAGES_URL : RELAYONE_CHAT_URL)
    expect(JSON.stringify(seen[0]!.body)).not.toContain('compaction_trigger')
    expect(seen[0]!.headers.get('x-codex-beta-features')).toBeNull()
  })

  it('keeps Responses remote compaction enabled when the actual locked protocol is openai-responses', async () => {
    const urls: string[] = []
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-strict', encrypted_content: 'opaque-checkpoint' }
    const fetchFn = catalogFetch(async (url, init) => {
      urls.push(url)
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const events = bodies.length === 1
        ? [{ type: 'response.output_item.done', item: compaction }, { type: 'response.completed', response: { output: [] } }]
        : [{ type: 'response.output_text.delta', delta: 'compacted' }, { type: 'response.completed', response: { output: [] } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', { ...defaultRelayOneSettings(), protocol: 'openai-responses', contextWindowOverrides: { 'gpt-6-astra': 128 } })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options('gpt-6-astra'), sessionId: 'strict-native-compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(500) }] }] } as unknown as GenerateOptions
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('compacted')
    expect(urls).toEqual([RELAYONE_RESPONSES_URL, RELAYONE_RESPONSES_URL])
    expect((bodies[0]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[1]!.input).toContainEqual(compaction)
  })

  it('re-enables Responses remote compaction after an earlier request used another protocol', async () => {
    const urls: string[] = []
    const bodies: Array<Record<string, unknown>> = []
    const compaction = { type: 'compaction', id: 'cp-switch', encrypted_content: 'opaque-checkpoint' }
    const fetchFn = catalogFetch(async (url, init) => {
      urls.push(url)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (url !== RELAYONE_RESPONSES_URL) return chatResponse('plain')
      const trigger = Array.isArray(body.input) && body.input.at(-1)?.type === 'compaction_trigger'
      const events = trigger
        ? [{ type: 'response.output_item.done', item: compaction }, { type: 'response.completed', response: { output: [] } }]
        : [{ type: 'response.output_text.delta', delta: 'compacted' }, { type: 'response.completed', response: { output: [] } }]
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    const stores = fakeStores('sk-test', { ...defaultRelayOneSettings(), protocol: 'openai-chat', contextWindowOverrides: { 'gpt-6-astra': 128 } })
    const catalog = new RelayOneCatalogManager(stores.store, { fetchFn })
    await catalog.refresh(true)
    const adapter = new RelayOneAdapter(stores.store, stores.settingsStore, catalog, { fetchFn })
    const turn = { ...options('gpt-6-astra'), sessionId: 'relay-protocol-switch', messages: [{ role: 'user', content: [{ type: 'text', text: 'old-'.repeat(500) }] }] } as unknown as GenerateOptions
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('plain')
    stores.setSettings({ ...defaultRelayOneSettings(), protocol: 'openai-responses', contextWindowOverrides: { 'gpt-6-astra': 128 } })
    expect(JSON.stringify(await collect(adapter.stream(turn)))).toContain('compacted')
    expect(urls).toEqual([RELAYONE_CHAT_URL, RELAYONE_RESPONSES_URL, RELAYONE_RESPONSES_URL])
    expect((bodies[1]!.input as unknown[]).at(-1)).toEqual({ type: 'compaction_trigger' })
    expect(bodies[2]!.input).toContainEqual(compaction)
    expect(relayOneRemoteCompactionOwns('relay-protocol-switch', 'gpt-6-astra')).toBe(true)
  })
})
