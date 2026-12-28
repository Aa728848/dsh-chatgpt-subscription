import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../../src/host/common/request-images.ts'
import { GPT_63_ENGINEERING_GUIDANCE, GPT_ENGINEERING_GUIDANCE, GPT_PROGRESS_GUIDANCE } from '../../../src/host/common/gpt-engineering-guidance.ts'
import {
  catalogSnapshotPath,
  flushCatalogSnapshots,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from '../../../src/host/common/catalog-snapshot.ts'
import {
  fallbackRelayOneProtocol,
  isRelayOneProtocolUnsupported,
  mergeRelayOneCatalog,
  parsePersistedRelayOneModelEntries,
  persistedRelayOneModelRecord,
  relayOneModelOptions,
  selectRelayOneProtocol,
} from '../../../src/host/providers/relayone/model-catalog.ts'
import {
  defaultRelayOneSettings,
  mergeRelayOneSettings,
  parseRelayOneSettings,
} from '../../../src/host/providers/relayone/token-store.ts'
import {
  buildRelayOneChatRequest,
  buildRelayOneResponsesRequest,
  closeRelayOneChatStream,
  createRelayOneChatStreamState,
  feedRelayOneChatPayload,
  processRelayOneChatLine,
} from '../../../src/host/providers/relayone/mapper-openai.ts'
import {
  buildRelayOneAnthropicRequest,
  closeRelayOneAnthropicStream,
  createRelayOneAnthropicStreamState,
  feedRelayOneAnthropicPayload,
  processRelayOneAnthropicLine,
} from '../../../src/host/providers/relayone/mapper-anthropic.ts'
import { RELAYONE_PRICING_URL, RELAYONE_RESPONSES_URL, relayOneUrlAt } from '../../../src/host/providers/relayone/types.ts'
import { RELAYONE_PROVIDER_ID } from '../../../src/shared/relayone-contracts.ts'

const listing = {
  object: 'list',
  data: [
    { id: 'gpt-6-astra', owned_by: 'openai', supported_endpoint_types: ['openai'] },
    { id: 'claude-opus-5-5', owned_by: 'anthropic', supported_endpoint_types: ['openai', 'anthropic'] },
    { id: 'deepseek-v4.1-flash-1017', owned_by: 'openai', supported_endpoint_types: ['openai'] },
    { id: 'seedream-5.0', supported_endpoint_types: ['openai', 'image-generation'] },
    { id: 'seedance-2.0-mini', supported_endpoint_types: ['openai'] },
  ],
}
const pricing = {
  data: [
    { model_name: 'gpt-6-astra', vendor_id: -1012, enable_groups: ['【openai】Pro'], supported_endpoint_types: ['openai'] },
    { model_name: 'claude-opus-5-5', vendor_id: -1002, enable_groups: ['【claude】max'], supported_endpoint_types: ['openai', 'anthropic'] },
    { model_name: 'deepseek-v4.1-flash-1017', vendor_id: -1005, enable_groups: ['【国模】特价'], supported_endpoint_types: ['openai'] },
    { model_name: 'seedream-5.0', vendor_id: -1012, enable_groups: ['【图片】'], supported_endpoint_types: ['openai', 'image-generation'] },
    { model_name: 'seedance-2.0-mini', enable_groups: ['【视频分组】'], tags: 'model-type:video', supported_endpoint_types: ['openai'], billing_usage_schema: { seconds: { type: 'number' } } },
    { model_name: 'public-only', vendor_id: -1012, enable_groups: ['not-your-key'], supported_endpoint_types: ['openai'] },
  ],
  vendors: [{ id: -1012, name: 'OpenAI' }, { id: -1002, name: 'Anthropic' }, { id: -1005, name: 'DeepSeek' }],
}
const catalog = () => mergeRelayOneCatalog(listing, pricing)
const entry = (id: string) => {
  const found = catalog().find(model => model.id === id)
  if (found === undefined) throw new Error('missing test model ' + id)
  return found
}
const liveEntry = (id: string, endpoint = 'openai') => {
  const found = mergeRelayOneCatalog({ data: [{ id, supported_endpoint_types: [endpoint] }] })[0]
  if (found === undefined) throw new Error('missing live test model ' + id)
  return found
}
function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: RELAYONE_PROVIDER_ID,
    model: 'gpt-6-astra',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] } as Message],
    ...overrides,
  } as GenerateOptions
}
const effort = (value: string) => value as NonNullable<GenerateOptions['reasoningEffort']>
const finishOf = (chunks: StreamChunk[]) => chunks.find(chunk => chunk.type === 'finish')
const GPT_TOOL_GUIDANCE = GPT_ENGINEERING_GUIDANCE + '\n\n' + GPT_PROGRESS_GUIDANCE

afterEach(() => { vi.unstubAllEnvs() })

describe('RelayOne live catalog and protocol policy', () => {
  it('uses only key-visible ids and merges group/vendor/endpoint facts', () => {
    const models = catalog()
    expect(models.map(model => model.id)).not.toContain('public-only')
    expect(entry('gpt-6-astra')).toMatchObject({ protocol: 'openai-responses', vendor: 'OpenAI', groups: ['【openai】Pro'] })
    expect(entry('claude-opus-5-5').protocol).toBe('anthropic')
    expect(entry('deepseek-v4.1-flash-1017')).toMatchObject({ protocol: 'openai-chat', vendor: 'DeepSeek' })
  })
  it('classifies generation-only media away from the chat picker', () => {
    expect(entry('seedream-5.0')).toMatchObject({ kind: 'image', protocol: null })
    expect(entry('seedance-2.0-mini')).toMatchObject({ kind: 'video', protocol: null, parameterSchema: { seconds: { type: 'number' } } })
  })
  it('honours an explicit Responses endpoint and never invents one for other vendors', () => {
    expect(selectRelayOneProtocol('future', 'Other', ['openai-response'])).toBe('openai-responses')
    expect(selectRelayOneProtocol('gemini-4', 'Google', ['openai'])).toBe('openai-chat')
  })
  it.each([
    { id: 'claude-fable-5-2', endpoint: 'anthropic', contextWindow: 1000000, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-haiku-4-5-20251001', endpoint: 'anthropic', contextWindow: 200000, maxOutputTokens: 64000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', contextWindow: 1048576, maxOutputTokens: 65536, supportsImages: true, reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', contextWindow: 1048576, maxOutputTokens: 65536, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-neon', contextWindow: 1048576, maxOutputTokens: 65536, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-hydrogen-按次', contextWindow: 1048576, maxOutputTokens: 65536, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.8-flash', contextWindow: 1000000, maxOutputTokens: 65536, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'glm-5.3', contextWindow: 1048576, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'glm-5.4', contextWindow: 1048576, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'grok-4.5', contextWindow: 500000, maxOutputTokens: 64000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'grok-4.6', contextWindow: 500000, maxOutputTokens: 64000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'grok-4.7', contextWindow: 500000, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'grok-4.7-build-fast', contextWindow: 500000, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'hy4-preview', contextWindow: 1048576, maxOutputTokens: 16384, supportsImages: false, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'kimi-k3', contextWindow: 1048576, maxOutputTokens: 32768, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'kimi-k3.2-flash', contextWindow: 1048576, maxOutputTokens: 32768, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'kimi-k2.7-code', contextWindow: 262144, maxOutputTokens: 262144, supportsImages: true, reasoningEfforts: ['none', 'low', 'medium', 'high'] },
    { id: 'minimax-m3', contextWindow: 1000000, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'minimax-m4', contextWindow: 1000000, maxOutputTokens: 262144, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'qwen3.7-max', contextWindow: 1000000, maxOutputTokens: 65536, supportsImages: false, reasoningEfforts: ['low', 'high', 'xhigh'] },
    { id: 'qwen3.8-max', contextWindow: 1000000, maxOutputTokens: 131072, supportsImages: true, reasoningEfforts: ['low', 'high', 'xhigh'] },
    { id: 'moonshotai/kimi-k3.1-pro', contextWindow: 1048576, maxOutputTokens: 32768, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'MiniMax-M3.1-Flash', contextWindow: 1000000, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'qwen4-max', contextWindow: 1000000, maxOutputTokens: 262144, supportsImages: true, reasoningEfforts: ['low', 'high', 'xhigh'] },
    { id: 'qwen-3.8-flash', contextWindow: 1000000, maxOutputTokens: 131072, supportsImages: true, reasoningEfforts: ['low', 'high', 'xhigh'] },
    { id: 'free/deepseek-v4.1-flash-1017', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'free/deepseek-v4.1-flash-1214', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'DeepSeek-V4.1-Flash-1214[1m]', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'DeepSeek-V4-Pro', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'deepseek-v4-flash-0731', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'deepseek-v4-pro-0813', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'deepseek-v4.1-flash-pj', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'deepseek-v4.1-flash-abliterated', contextWindow: 1000000, maxOutputTokens: 393216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
    { id: 'glm-5.3-flash', contextWindow: 1048576, maxOutputTokens: 128000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'step-5', contextWindow: 1000000, maxOutputTokens: 64000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'step-5-preview', contextWindow: 1000000, maxOutputTokens: 64000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'swe-2', contextWindow: 128000, maxOutputTokens: 8192, supportsImages: false, reasoningEfforts: ['medium', 'high', 'max'] },
    { id: 'swe-2-flash', contextWindow: 128000, maxOutputTokens: 8192, supportsImages: false, reasoningEfforts: ['medium', 'high', 'max'] },
  ])('publishes the vendor capabilities of $id', ({ id, endpoint, ...expected }) => {
    expect(liveEntry(id, endpoint)).toMatchObject(expected)
  })
  it.each([
    { id: 'gemini-4-neon (0.55x)', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'glm-5.4 (0.25x)', contextWindow: 1_048_576, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
    { id: 'grok-4.7 (0.15x)', contextWindow: 500_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'minimax-m4 (0.18x)', contextWindow: 1_000_000, maxOutputTokens: 262_144, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'qwen3.8-max (0.12x)', contextWindow: 1_000_000, maxOutputTokens: 131_072, supportsImages: true, reasoningEfforts: ['low', 'high', 'xhigh'] },
    { id: 'kimi-k3.2-flash (0.12x)', contextWindow: 1_048_576, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'high', 'max'] },
  ])('resolves the current gateway price decoration on $id', ({ id, ...expected }) => {
    expect(liveEntry(id)).toMatchObject({ id, ...expected })
  })
  it.each([
    { id: 'claude-opus-5-5[1m] (0.1x)', endpoint: 'anthropic', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-5-5 (1.2x)', endpoint: 'anthropic', contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-opus-4-8[1m] (0.1x)', endpoint: 'anthropic', contextWindow: 1_000_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'deepseek-v4.1-flash (0.35x)', contextWindow: 1_000_000, maxOutputTokens: 393_216, supportsImages: false, reasoningEfforts: ['none', 'low', 'high', 'max'] },
  ])('resolves proven gateway decorations on $id without rewriting the wire id', ({ id, endpoint, ...expected }) => {
    const resolved = liveEntry(id, endpoint)
    expect(resolved).toMatchObject({ id, ...expected })
  })

  it.each([
    { id: 'claude-opus-5-5[1m]-fast', contextWindow: 200_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5 [1m]', contextWindow: 200_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5[2m] (0.1x)', contextWindow: 200_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5 (beta)', contextWindow: 200_000, maxOutputTokens: 32_768, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'deepseek-v4.1-flash (0.35x)-fast', contextWindow: 256_000, maxOutputTokens: 32_768, supportsImages: false, reasoningEfforts: ['low', 'medium', 'high'] },
  ])('does not inherit capabilities through an unrecognized suffix: $id', ({ id, ...expected }) => {
    expect(liveEntry(id, id.startsWith('claude-') ? 'anthropic' : 'openai')).toMatchObject({
      id, ...expected,
    })
  })

  it('keeps a same-family model that is not in the live list on the conservative generic row', () => {
    expect(liveEntry('glm-5.5')).toMatchObject({
      contextWindow: 200_000, maxOutputTokens: 16_384, supportsImages: false,
      reasoningEfforts: ['low', 'medium', 'high'],
    })
  })

  it('keeps null and explicit empty model selections distinct', () => {
    const all = relayOneModelOptions(catalog(), defaultRelayOneSettings())
    expect(all.filter(model => model.kind === 'chat').every(model => model.enabled)).toBe(true)
    const none = relayOneModelOptions(catalog(), { ...defaultRelayOneSettings(), enabledModelIds: [] })
    expect(none.filter(model => model.kind === 'chat').every(model => !model.enabled)).toBe(true)
  })
  it('keeps the OpenAI family through a gateway price decoration', () => {
    const model = 'o3 (0.1x)'
    const resolved = liveEntry(model)
    expect(resolved).toMatchObject({ id: model, protocol: 'openai-responses' })
    const body = buildRelayOneChatRequest(
      options({ model, maxTokens: 4096 }),
      NO_RESOLVED_IMAGES,
      resolved,
      defaultRelayOneSettings(),
    )
    expect(body).toMatchObject({ model, max_completion_tokens: 4096 })
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('falls back only on an explicit protocol refusal', () => {
    expect(isRelayOneProtocolUnsupported(400, 'unsupported endpoint: responses')).toBe(true)
    expect(isRelayOneProtocolUnsupported(400, 'model_not_found')).toBe(false)
    expect(isRelayOneProtocolUnsupported(400, 'invalid tool arguments')).toBe(false)
    expect(fallbackRelayOneProtocol(entry('gpt-6-astra'), 'openai-responses')).toBe('openai-chat')
  })
  it('recomputes Claude effort capabilities on old snapshots without changing the wire id', () => {
    const old = { ...persistedRelayOneModelRecord(entry('claude-opus-5-5')), reasoningEfforts: ['low', 'medium', 'high'] }
    expect(parsePersistedRelayOneModelEntries([old])?.[0]).toMatchObject({
      id: 'claude-opus-5-5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
  })
  it('drops image input from old DeepSeek snapshots without changing the wire id', () => {
    const old = { ...persistedRelayOneModelRecord(entry('deepseek-v4.1-flash-1017')), supportsImages: true }
    expect(parsePersistedRelayOneModelEntries([old])?.[0]).toMatchObject({
      id: 'deepseek-v4.1-flash-1017', supportsImages: false,
    })
  })
  it('round-trips the production snapshot writer and parser as a pair', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'relayone-catalog-'))
    vi.stubEnv('DSH_HOME', home)
    const name = 'relayone-test'
    await writeCatalogSnapshot(name, catalog().map(persistedRelayOneModelRecord), 1234)
    await flushCatalogSnapshots()
    const restored = await readCatalogSnapshot(name, parsePersistedRelayOneModelEntries)
    expect(restored?.fetchedAt).toBe(1234)
    expect(restored?.models).toEqual(catalog())
    await fs.unlink(catalogSnapshotPath(name))
    await fs.rmdir(path.join(home, 'storages'))
    await fs.rmdir(home)
  })
})

describe('RelayOne OpenAI request mapping', () => {
  it('builds standard Responses without Codex private fields', () => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneResponsesRequest(options({ system: 'system', tools, reasoningEffort: effort('high') }), NO_RESOLVED_IMAGES, entry('gpt-6-astra'), defaultRelayOneSettings())
    expect(body).toMatchObject({ model: 'gpt-6-astra', stream: true, store: false, reasoning: { effort: 'high', summary: 'auto' } })
    expect(body.instructions).toContain('system\n\n' + GPT_TOOL_GUIDANCE)
    expect(body.instructions).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(body.instructions).not.toContain('user-visible assistant text update')
    expect(JSON.stringify(body)).not.toMatch(/responses-lite|originator|x-codex|additional_tools|reasoning.encrypted_content/)
    expect(body.tools).toEqual([{ type: 'function', name: 'lookup', description: 'lookup', strict: false, parameters: { type: 'object' } }])
  })
  it('uses a price-decorated model capability while preserving the wire id for reasoning summaries', () => {
    const model = 'gpt-6.1-terra (0.15x)'
    const body = buildRelayOneResponsesRequest(
      options({ model, reasoningEffort: effort('medium') }),
      NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings(),
    )
    expect(body).toMatchObject({ model, reasoning: { effort: 'medium', summary: 'auto' } })
  })
  it.each(['gpt-6.2-sol', 'gpt-6.2-astra'])('keeps the stable prefix of %s cacheable across tool steps', model => {
    const [gpt] = mergeRelayOneCatalog({ data: [{ id: model, supported_endpoint_types: ['openai'] }] })
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'boot instructions' }] },
      { role: 'developer', content: [{ type: 'text', text: 'boot developer' }] },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ] as Message[]
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const mapping = (history: Message[]) => buildRelayOneResponsesRequest(
      options({ model, system: 'base', messages: history, tools }), NO_RESOLVED_IMAGES, gpt!, defaultRelayOneSettings(),
    )
    const first = mapping(messages)
    const next = mapping([...messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_a', name: 'lookup', arguments: '{}' }] } as Message,
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] }] } as Message,
      { role: 'developer', content: [{ type: 'text', text: 'current instruction' }] } as Message,
    ])
    expect(first).not.toHaveProperty('instructions')
    expect(first.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: expect.stringContaining('base\n\nboot instructions\n\nboot developer\n\n' + GPT_TOOL_GUIDANCE) }] },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ])
    expect(next.input).toEqual([...(first.input as unknown[]),
      { type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
    ])
    expect(next.instructions).toBe('current instruction')
    expect(JSON.stringify(next.input)).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(JSON.stringify(next.input)).not.toContain('user-visible assistant text update')
  })
  it('replays function calls and keeps orphan outputs as text', () => {
    const assistant = { role: 'assistant', content: [{ type: 'tool-call', id: 'call_a', name: 'lookup', arguments: '{"x":1}' }] } as Message
    const result = { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] }] } as Message
    const orphan = { role: 'user', content: [{ type: 'tool-result', toolCallId: 'missing', content: [{ type: 'text', text: 'orphan' }] }] } as Message
    const body = buildRelayOneResponsesRequest(options({ messages: [assistant, result, orphan] }), NO_RESOLVED_IMAGES, entry('gpt-6-astra'), defaultRelayOneSettings())
    const input = body.input as Record<string, unknown>[]
    expect(input).toContainEqual({ type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"x":1}' })
    expect(input).toContainEqual({ type: 'function_call_output', call_id: 'call_a', output: 'ok' })
    expect(JSON.stringify(input.at(-1))).toContain('unavailable call missing')
  })
  it('leaves the upstream default unset but forwards all seven explicit GPT efforts', () => {
    expect(buildRelayOneResponsesRequest(options(), NO_RESOLVED_IMAGES, entry('gpt-6-astra'), defaultRelayOneSettings())).not.toHaveProperty('reasoning')
    for (const value of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      const body = buildRelayOneResponsesRequest(options({ reasoningEffort: effort(value) }), NO_RESOLVED_IMAGES, entry('gpt-6-astra'), defaultRelayOneSettings())
      expect(body.reasoning).toEqual(value === 'none' ? { effort: value } : { effort: value, summary: 'auto' })
    }
    expect(entry('gpt-6-astra').contextWindow).toBe(272000)
  })
  it('adds shared engineering guidance to GPT Chat requests only with tools', () => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneChatRequest(
      options({ system: 'system', tools }),
      NO_RESOLVED_IMAGES,
      entry('gpt-6-astra'),
      defaultRelayOneSettings(),
    )
    const messages = body.messages as Record<string, unknown>[]
    expect(messages[0]).toEqual({ role: 'system', content: expect.stringContaining('system\n\n' + GPT_TOOL_GUIDANCE) })
    expect(messages[0]?.content).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(messages[0]?.content).not.toContain('Skip routine batches')
    expect(GPT_TOOL_GUIDANCE).toContain('Verify proportionally')
    expect(GPT_TOOL_GUIDANCE).toContain('Say what you just found or finished, and what you\'re doing next.')
    expect(GPT_TOOL_GUIDANCE).not.toContain('Progress communication rule')

    const withoutTools = buildRelayOneResponsesRequest(
      options({ system: 'system' }), NO_RESOLVED_IMAGES, entry('gpt-6-astra'), defaultRelayOneSettings(),
    )
    expect(withoutTools.instructions).toBe('system')

    const otherModel = buildRelayOneChatRequest(
      options({ model: 'deepseek-v4.1-flash-1017', system: 'system', tools }),
      NO_RESOLVED_IMAGES,
      entry('deepseek-v4.1-flash-1017'),
      defaultRelayOneSettings(),
    )
    expect((otherModel.messages as Record<string, unknown>[])[0]).toEqual({ role: 'system', content: 'system' })
  })
  it('selects the GPT-6.3 profile for the confirmed model only', () => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneChatRequest(
      options({ model: 'gpt-6.3-astra', system: 'system', tools }),
      NO_RESOLVED_IMAGES,
      liveEntry('gpt-6.3-astra'),
      defaultRelayOneSettings(),
    )
    const content = (body.messages as Array<{ content?: unknown }>)[0]?.content
    expect(content).toContain('system\n\n' + GPT_63_ENGINEERING_GUIDANCE + '\n\n' + GPT_PROGRESS_GUIDANCE)
    expect(content).toContain('never bypass permissions, approvals, sandbox restrictions, or explicit user instructions')
    expect(content).not.toContain('smallest COMPLETE change')
  })
  it('uses Chat tool declarations and reasoning_effort for non-OpenAI vendors', () => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneChatRequest(options({ model: 'deepseek-v4.1-flash-1017', tools, reasoningEffort: effort('low') }), NO_RESOLVED_IMAGES, entry('deepseek-v4.1-flash-1017'), defaultRelayOneSettings())
    expect(body).toMatchObject({ stream_options: { include_usage: true }, tool_choice: 'auto', parallel_tool_calls: true, reasoning_effort: 'low' })
    expect(JSON.stringify(body.tools)).toContain('"function"')
  })
  it.each(['minimax-m3.1-flash', 'glm-5.3-flash', 'step-5', 'step-5-preview', 'gemini-4-carbon'])('uses max_tokens for %s', model => {
    const body = buildRelayOneChatRequest(options({ model, maxTokens: 4096 }), NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings())
    expect(body.model).toBe(model)
    expect(body.max_tokens).toBe(4096)
    expect(body).not.toHaveProperty('max_completion_tokens')
  })
  it.each(['moonshotai/kimi-k3.1-pro', 'qwen4-max', 'gpt-6-astra', 'deepseek-v4.1-flash-1017', 'free/deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash (0.35x)', 'deepseek-v4.1-flash-1214 (0.12x)'])('keeps max_completion_tokens for %s', model => {
    const body = buildRelayOneChatRequest(options({ model, maxTokens: 4096 }), NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings())
    expect(body.max_completion_tokens).toBe(4096)
    expect(body).not.toHaveProperty('max_tokens')
  })
  it('omits GLM-only unsupported stream and parallel-tool fields', () => {
    const model = 'glm-5.3-flash'
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneChatRequest(options({ model, tools, reasoningEffort: effort('max') }), NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings())
    expect(body).toMatchObject({ tool_choice: 'auto', reasoning_effort: 'max' })
    expect(body).not.toHaveProperty('stream_options')
    expect(body).not.toHaveProperty('parallel_tool_calls')
  })
  it('sends the reported DeepSeek reasoning route its full completion budget', () => {
    const model = 'deepseek-v4.1-flash-1214 (0.12x)'
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = buildRelayOneChatRequest(
      options({ model, maxTokens: 393_216, reasoningEffort: effort('high'), tools }),
      NO_RESOLVED_IMAGES,
      liveEntry(model),
      defaultRelayOneSettings(),
    )
    expect(body).toMatchObject({
      model,
      max_completion_tokens: 393_216,
      reasoning_effort: 'high',
      stream_options: { include_usage: true },
    })
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('maps DeepSeek none to its thinking switch instead of an unknown effort', () => {
    const model = 'free/deepseek-v4.1-flash-1017'
    const body = buildRelayOneChatRequest(options({ model, reasoningEffort: effort('none') }), NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings())
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body).not.toHaveProperty('reasoning_effort')
  })

  it.each(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])(
    'keeps the official V4.1 Flash contract for %s',
    model => {
      expect(liveEntry(model)).toMatchObject({
        contextWindow: 1_000_000,
        maxOutputTokens: 393_216,
        supportsImages: false,
        reasoningEfforts: ['none', 'low', 'high', 'max'],
      })
      const body = buildRelayOneChatRequest(options({ model, maxTokens: 131_072 }), NO_RESOLVED_IMAGES, liveEntry(model), defaultRelayOneSettings())
      expect(body.max_completion_tokens).toBe(131_072)
      expect(body).not.toHaveProperty('max_tokens')
    },
  )
})

describe('RelayOne Chat streaming tools', () => {
  it('keeps parallel calls separate and reports disjoint cache usage', () => {
    const state = createRelayOneChatStreamState()
    feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'a', function: { name: 'one', arguments: '{"x":' } },
      { index: 1, id: 'b', function: { name: 'two', arguments: '{"y":' } },
    ] }, finish_reason: null }] })
    feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, function: { arguments: '1}' } }, { index: 1, function: { arguments: '2}' } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8, cache_write_tokens: 2 } } })
    const chunks = processRelayOneChatLine('data: [DONE]', state)
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls.map(call => call.arguments)).toEqual(['{"x":1}', '{"y":2}'])
    expect(chunks).toContainEqual({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 8, cacheWriteTokens: 2 } })
    expect(finishOf(chunks)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('omits an absent tool name so the stream chunk stays lossless JSON', () => {
    const state = createRelayOneChatStreamState()
    const first = feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'step-call', function: { arguments: '{"x":' } },
    ] }, finish_reason: null }] })
    const opening = first.find(chunk => chunk.type === 'tool-call-delta')
    if (opening === undefined) throw new Error('missing opening tool delta')
    expect(opening).toMatchObject({ type: 'tool-call-delta', index: 0, argumentsDelta: '{"x":' })
    expect(opening).not.toHaveProperty('name')
    expect(() => new AssistantStreamAccumulator().push({ time: 1, chunk: opening })).not.toThrow()

    const second = feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, function: { name: 'lookup', arguments: '1}' } },
    ] }, finish_reason: 'tool_calls' }] })
    expect(second.find(chunk => chunk.type === 'tool-call-delta')).toMatchObject({ name: 'lookup' })
    const id = opening?.type === 'tool-call-delta' ? opening.id : undefined
    expect(id).toBeDefined()
    expect(closeRelayOneChatStream(state)).toContainEqual({ type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'lookup', arguments: '{"x":1}' } })
  })

  it('refuses malformed tool JSON instead of executing a guessed call', () => {
    const state = createRelayOneChatStreamState()
    feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'bad', function: { name: 'bad', arguments: '{broken' } }] }, finish_reason: 'tool_calls' }] })
    expect(() => closeRelayOneChatStream(state)).toThrowError(/invalid JSON arguments/)
  })

  it('keeps text in one block when a delta carries an empty tool-call array', () => {
    const state = createRelayOneChatStreamState()
    const first = feedRelayOneChatPayload(state, { choices: [{ delta: { content: 'Man, what can', tool_calls: [] }, finish_reason: null }] })
    const second = feedRelayOneChatPayload(state, { choices: [{ delta: { content: ' I say?', tool_calls: [] }, finish_reason: null }] })
    const closing = processRelayOneChatLine('data: [DONE]', state)

    expect(first.filter(chunk => chunk.type === 'block-start')).toHaveLength(1)
    expect(second.filter(chunk => chunk.type === 'block-end')).toHaveLength(0)
    expect(closing).toContainEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'Man, what can I say?' } })
  })

  it('retains an established tool name and id across empty later updates', () => {
    const state = createRelayOneChatStreamState()
    const first = feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'write_0', function: { name: 'write', arguments: '{"file_path":"/tmp/hello.txt"' } },
    ] }, finish_reason: null }] })
    const opening = first.find(chunk => chunk.type === 'tool-call-delta')
    if (opening?.type !== 'tool-call-delta') throw new Error('missing opening tool delta')

    feedRelayOneChatPayload(state, { choices: [{ delta: { tool_calls: [
      { index: 0, id: '', function: { name: '', arguments: ',"content":"hi"}' } },
    ] }, finish_reason: 'tool_calls' }] })
    const closing = closeRelayOneChatStream(state)

    expect(closing).toContainEqual({ type: 'block-end', index: 0, block: {
      type: 'tool-call', id: opening.id, name: 'write', arguments: '{"file_path":"/tmp/hello.txt","content":"hi"}',
    } })
  })
})

describe('RelayOne Anthropic tools and replay', () => {
  const claudeRequest = (model: string, overrides: Partial<GenerateOptions> = {}, defaultEffort: 'high' | null = null) => {
    const [modelEntry] = mergeRelayOneCatalog({ data: [{ id: model, supported_endpoint_types: ['anthropic'] }] })
    return buildRelayOneAnthropicRequest(options({ model, ...overrides }), NO_RESOLVED_IMAGES, modelEntry!, {
      ...defaultRelayOneSettings(), defaultReasoningEffort: defaultEffort,
    })
  }

  it.each(['claude-opus-5-5', 'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-opus-5-5[1m] (0.1x)', 'claude-opus-5-5 (1.2x)'])('sends documented adaptive effort and native tools for %s', model => {
    const tools = [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>
    const body = claudeRequest(model, { tools, reasoningEffort: effort('xhigh'), maxTokens: 4096, temperature: 0.3 }, 'high')
    expect(body).toMatchObject({ model, max_tokens: 4096, tool_choice: { type: 'auto' }, output_config: { effort: 'xhigh' } })
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.thinking).not.toHaveProperty('budget_tokens')
    expect(body).not.toHaveProperty('temperature')
    expect(JSON.stringify(body.tools)).toContain('"input_schema"')
  })

  it.each([undefined, 'none', 'minimal'])('keeps Opus 5.5 at the upstream default for effort %s', requested => {
    const body = claudeRequest('claude-opus-5-5', {
      temperature: 0.3, ...(requested === undefined ? {} : { reasoningEffort: effort(requested) }),
    })
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body).not.toHaveProperty('output_config')
    expect(body).not.toHaveProperty('temperature')
  })

  it('applies the line default and only disables thinking where documented', () => {
    expect(claudeRequest('claude-opus-5-5', {}, 'high').output_config).toEqual({ effort: 'high' })
    const body = claudeRequest('claude-haiku-5-5', { reasoningEffort: effort('none'), temperature: 0.2 }, 'high')
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body).not.toHaveProperty('output_config')
    expect(body).not.toHaveProperty('temperature')
  })

  it('keeps fixed budgets on legacy Claude and uses the narrower 4.6 effort ladder', () => {
    const legacy = claudeRequest('claude-sonnet-4-5-20250929', { reasoningEffort: effort('medium'), maxTokens: 4096 })
    expect(legacy).toMatchObject({ max_tokens: 12288, thinking: { type: 'enabled', budget_tokens: 8192 } })
    expect(legacy).not.toHaveProperty('output_config')
    const adaptive = claudeRequest('claude-sonnet-4-6', { reasoningEffort: effort('max') })
    expect(adaptive).toMatchObject({ output_config: { effort: 'max' }, thinking: { type: 'adaptive' } })
    const unsupported = claudeRequest('claude-sonnet-4-6', { reasoningEffort: effort('xhigh'), temperature: 0.25 })
    expect(unsupported.temperature).toBe(0.25)
    expect(unsupported).not.toHaveProperty('thinking')
    expect(unsupported).not.toHaveProperty('output_config')
    const offByDefault = claudeRequest('claude-opus-4-8', { temperature: 0.25 })
    expect(offByDefault).not.toHaveProperty('thinking')
    expect(offByDefault).not.toHaveProperty('temperature')
  })
  it('replays signed adaptive thinking unchanged with tool_use and tool_result', () => {
    const state = createRelayOneAnthropicStreamState()
    const lines = [
      { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking.' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signature-fixture' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_a', name: 'lookup', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]
    const chunks = lines.flatMap(event => processRelayOneAnthropicLine('data: ' + JSON.stringify(event), state))
    expect(chunks).toContainEqual({ type: 'reasoning-delta', index: 0, text: 'Checking.' })
    expect(chunks).toContainEqual({ type: 'usage', usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 3 } })
    const finish = finishOf(chunks)
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    const replayState = finish?.type === 'finish' ? finish.replayState : undefined
    const assistant = { role: 'assistant', content: [{ type: 'tool-call', id: 'call_a', name: 'lookup', arguments: '{"x":1}' }], source: { kind: 'model', replayState } } as Message
    const result = { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] }] } as Message
    const next = buildRelayOneAnthropicRequest(options({ model: 'claude-opus-5-5', messages: [assistant, result] }), NO_RESOLVED_IMAGES, entry('claude-opus-5-5'), defaultRelayOneSettings())
    expect(next.messages).toEqual([
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'Checking.', signature: 'signature-fixture' },
        { type: 'tool_use', id: 'call_a', name: 'lookup', input: { x: 1 } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'ok' }] },
    ])
  })
})

describe('RelayOne endpoint preference', () => {
  it('keeps the default address for legacy or unknown values and preserves the choice across merges', () => {
    expect(defaultRelayOneSettings().endpoint).toBe('z1rry')
    for (const endpoint of [undefined, null, 'https://evil.example', 'made-up', 1]) {
      expect(parseRelayOneSettings({ endpoint }).endpoint).toBe('z1rry')
    }
    const switched = mergeRelayOneSettings(defaultRelayOneSettings(), { endpoint: 'mossbridge' })
    expect(switched.endpoint).toBe('mossbridge')
    expect(mergeRelayOneSettings(switched, { protocol: 'openai-chat' }).endpoint).toBe('mossbridge')
  })

  it('changes only the origin of a request URL', () => {
    expect(relayOneUrlAt(RELAYONE_RESPONSES_URL)).toBe('https://z1rry.cyou/v1/responses')
    expect(relayOneUrlAt(RELAYONE_RESPONSES_URL, 'mossbridge')).toBe('https://mossbridge.top/v1/responses')
    expect(relayOneUrlAt(RELAYONE_PRICING_URL, 'z1rry-cf')).toBe('https://api.z1rry.cyou/api/pricing')
  })
})

describe('RelayOne protocol preferences', () => {
  it('defaults and safely parses legacy or malformed protocol settings', () => {
    expect(defaultRelayOneSettings()).toMatchObject({ protocol: 'auto', accountProtocols: {} })
    expect(parseRelayOneSettings({})).toMatchObject({ protocol: 'auto', accountProtocols: {} })
    expect(parseRelayOneSettings({ protocol: 'made-up', accountProtocols: { acc_a: 'made-up', acc_b: 7, acc_c: 'anthropic' } }))
      .toMatchObject({ protocol: 'auto', accountProtocols: { acc_c: 'anthropic' } })
    expect(parseRelayOneSettings({ protocol: 'openai-chat', accountProtocols: ['openai-chat'] }))
      .toMatchObject({ protocol: 'openai-chat', accountProtocols: {} })
  })

  it('merges line mode and account overrides item by item without dropping other settings', () => {
    const initial = defaultRelayOneSettings()
    expect(initial.protocol).toBe('auto')
    const current = { ...initial, enabledModelIds: ['gpt-6-astra'], contextWindowOverrides: { 'gpt-6-astra': 1234 }, accountProtocols: { acc_a: 'openai-chat' as const, acc_b: 'anthropic' as const } }
    const switched = mergeRelayOneSettings(current, { protocol: 'openai-responses' })
    expect(switched).toMatchObject({
      protocol: 'openai-responses', enabledModelIds: ['gpt-6-astra'], contextWindowOverrides: { 'gpt-6-astra': 1234 },
      accountProtocols: { acc_a: 'openai-chat', acc_b: 'anthropic' },
    })
    const mergedAccounts = mergeRelayOneSettings(switched, { accountProtocols: { acc_a: 'auto', acc_b: 'inherit', acc_c: 'openai-responses' } })
    expect(mergedAccounts.protocol).toBe('openai-responses')
    expect(mergedAccounts.accountProtocols).toEqual({ acc_a: 'auto', acc_b: 'inherit', acc_c: 'openai-responses' })
    expect(mergeRelayOneSettings(mergedAccounts, { accountProtocolRemovals: ['acc_a'] }).accountProtocols).toEqual({ acc_b: 'inherit', acc_c: 'openai-responses' })
    expect(mergeRelayOneSettings(mergedAccounts, { protocol: 'auto' }).protocol).toBe('auto')
  })
})

describe('relayone Claude 5.6 capability and stream policy', () => {
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
    it(id + ' resolves vendor 1M/128K contract and non-disableable adaptive thinking on anthropic routes', () => {
      const row = liveEntry(id, 'anthropic')
      expect(row).toMatchObject({
        contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      })
      expect(liveEntry(id + '[1m] (0.1x)', 'anthropic')).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 128_000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] })

      const body = buildRelayOneAnthropicRequest(
        { provider: 'relayone', model: id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], temperature: 0.5 } as never,
        NO_RESOLVED_IMAGES,
        row as unknown as Parameters<typeof buildRelayOneAnthropicRequest>[2],
        defaultRelayOneSettings(),
      )
      expect(body.thinking).toMatchObject({ type: 'adaptive' })
      expect(body.output_config).toBeUndefined()
      expect(body.temperature).toBeUndefined()
    })
  }

  it('does not extend 5.6 rules to unregistered -fast or point suffixes', () => {
    for (const id of ['claude-opus-5-6-fast', 'claude-sonnet-5-7']) {
      expect(liveEntry(id, 'anthropic')).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 32_768 })
    }
  })

  it('maps schema_enforcement_failed to error instead of tool-calls or stop', () => {
    const state = createRelayOneAnthropicStreamState()
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
      { type: 'message_delta', delta: { stop_reason: 'schema_enforcement_failed' } },
      { type: 'message_stop' },
    ]
    const chunks = events.flatMap(ev => feedRelayOneAnthropicPayload(state, ev))
    const closed = chunks.some(c => c.type === 'finish') ? chunks : [...chunks, ...closeRelayOneAnthropicStream(state)]
    const fin = closed.find(c => c.type === 'finish') as Extract<StreamChunk, { type: 'finish' }> | undefined
    expect(fin?.reason).toMatchObject({ kind: 'error', failure: { code: 'PROVIDER_ERROR' } })
  })
})
