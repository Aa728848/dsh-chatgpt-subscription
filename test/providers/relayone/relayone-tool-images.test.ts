import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import type { ContentBlock } from '../../../src/host/common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../../src/host/common/request-images.ts'
import { flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import { mergeRelayOneCatalog, type RelayOneModelEntry } from '../../../src/host/providers/relayone/model-catalog.ts'
import { defaultRelayOneSettings, type RelayOneCredentialStore, type RelayOneSettingsStore } from '../../../src/host/providers/relayone/token-store.ts'
import { buildRelayOneChatRequest, buildRelayOneResponsesRequest } from '../../../src/host/providers/relayone/mapper-openai.ts'
import { buildRelayOneAnthropicRequest } from '../../../src/host/providers/relayone/mapper-anthropic.ts'
import { RelayOneAdapter, type RelayOneAdapterOptions } from '../../../src/host/providers/relayone/adapter.ts'
import { RelayOneCatalogManager } from '../../../src/host/providers/relayone/catalog-manager.ts'
import { resetRelayOneRemoteCompaction } from '../../../src/host/providers/relayone/remote-compaction.ts'
import { RELAYONE_CHAT_URL, RELAYONE_MESSAGES_URL, RELAYONE_RESPONSES_URL } from '../../../src/host/providers/relayone/types.ts'
import { RELAYONE_PROVIDER_ID } from '../../../src/shared/relayone-contracts.ts'

const listing = {
  object: 'list',
  data: [
    { id: 'gpt-6-astra', supported_endpoint_types: ['openai'] },
    { id: 'minimax-m4', supported_endpoint_types: ['openai'] },
    { id: 'gemini-helium', supported_endpoint_types: ['openai'] },
    { id: 'claude-opus-5-5', supported_endpoint_types: ['openai', 'anthropic'] },
    { id: 'deepseek-v4.1-flash-1017', supported_endpoint_types: ['openai'] },
  ],
}

const modelEntry = (id: string, overrides: Partial<RelayOneModelEntry> = {}): RelayOneModelEntry => {
  const found = mergeRelayOneCatalog(listing, { data: [], vendors: [] }).find(model => model.id === id)
  if (found === undefined) throw new Error('missing test model ' + id)
  return { ...found, ...overrides }
}

function makeOptions(model: string, messages: Message[]): GenerateOptions {
  return { provider: RELAYONE_PROVIDER_ID, model, messages } as unknown as GenerateOptions
}

function imageBlock(attachmentId: string, name = attachmentId + '.png'): ContentBlock {
  return {
    type: 'image',
    attachment: { attachmentId, mediaType: 'image/png', bytes: 128, width: 16, height: 16, name },
  } as unknown as ContentBlock
}

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

function toolResultMessage(toolCallId: string, content: ContentBlock[], isError = false): Message {
  return {
    role: 'user',
    content: [{ type: 'tool-result', toolCallId, content, ...(isError ? { isError: true } : {}) }],
    source: { kind: 'tool', callId: toolCallId },
  } as unknown as Message
}

function assistantCalls(...ids: string[]): Message {
  return {
    role: 'assistant',
    content: ids.map(id => ({ type: 'tool-call', id, name: 'read_image', arguments: '{"file_path":"x.png"}' })),
  } as unknown as Message
}

function resolvedImages(entries: Record<string, string>): ResolvedRequestImages {
  return new Map(Object.entries(entries).map(([id, data]) => [id, { kind: 'inline' as const, mediaType: 'image/png', data }]))
}

function collectAll(value: unknown, visit: (record: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) collectAll(item, visit)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  visit(record)
  for (const child of Object.values(record)) collectAll(child, visit)
}

const base64A = Buffer.from('pixels-a').toString('base64')
const base64B = Buffer.from('pixels-b').toString('base64')
const base64Old = Buffer.from('pixels-old').toString('base64')
const base64New = Buffer.from('pixels-new').toString('base64')

describe('RelayOne tool-result image mapping', () => {
  it('sends a Responses tool-result image as input_image after function_call_output', () => {
    const messages = [
      assistantCalls('call_a'),
      toolResultMessage('call_a', [textBlock('read ok'), imageBlock('att-a', 'a.png')]),
    ]
    const body = buildRelayOneResponsesRequest(
      makeOptions('gpt-6-astra', messages), resolvedImages({ 'att-a': base64A }), modelEntry('gpt-6-astra'), defaultRelayOneSettings(),
    )
    expect(body.input).toEqual([
      { type: 'function_call', call_id: 'call_a', name: 'read_image', arguments: '{"file_path":"x.png"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'read ok\n[image: a.png]' },
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + base64A }] },
    ])
  })

  it('aggregates nested and parallel Responses images once after all tool outputs', () => {
    const nestedImage = {
      type: 'tool-result', toolCallId: 'inner',
      content: [imageBlock('att-b', 'b.png')],
    } as unknown as ContentBlock
    const messages = [
      assistantCalls('call_a', 'call_b'),
      toolResultMessage('call_a', [textBlock('A'), imageBlock('att-a')]),
      toolResultMessage('call_b', [textBlock('B'), nestedImage]),
      { role: 'user', content: [textBlock('what is in the pictures?')] } as Message,
    ]
    const body = buildRelayOneResponsesRequest(
      makeOptions('gpt-6-astra', messages), resolvedImages({ 'att-a': base64A, 'att-b': base64B }), modelEntry('gpt-6-astra'), defaultRelayOneSettings(),
    )
    const input = body.input as Array<Record<string, unknown>>
    expect(input.map(item => item.type ?? item.role)).toEqual(['function_call', 'function_call', 'function_call_output', 'function_call_output', 'user', 'user'])
    expect(input[4]).toEqual({
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'data:image/png;base64,' + base64A },
        { type: 'input_image', image_url: 'data:image/png;base64,' + base64B },
      ],
    })
    expect(input[5]).toEqual({ role: 'user', content: [{ type: 'input_text', text: 'what is in the pictures?' }] })
  })

  it('keeps A/unknown-X/B tool outputs contiguous and defers notes while preserving image order', () => {
    const messages = [
      assistantCalls('call_a', 'call_b'),
      toolResultMessage('call_a', [imageBlock('att-a')]),
      toolResultMessage('call_x', [textBlock('orphan text'), imageBlock('att-x', 'x.png')]),
      toolResultMessage('call_b', [imageBlock('att-b')]),
    ]
    const images = resolvedImages({ 'att-a': base64A, 'att-x': 'eA==', 'att-b': base64B })

    const responses = buildRelayOneResponsesRequest(
      makeOptions('gpt-6-astra', messages), images, modelEntry('gpt-6-astra'), defaultRelayOneSettings(),
    ).input as Array<Record<string, unknown>>
    const responseOutputIds = responses.filter(item => item.type === 'function_call_output').map(item => item.call_id)
    expect(responseOutputIds).toEqual(['call_a', 'call_b'])
    const firstOutput = responses.findIndex(item => item.type === 'function_call_output')
    const lastOutput = responses.length - 1 - [...responses].reverse().findIndex(item => item.type === 'function_call_output')
    for (const item of responses.slice(firstOutput, lastOutput + 1)) expect(item.type).toBe('function_call_output')
    const responseFollowUp = responses[lastOutput + 1]!
    expect(responseFollowUp.role).toBe('user')
    const responseParts = responseFollowUp.content as Array<Record<string, unknown>>
    expect(responseParts[0]).toMatchObject({ type: 'input_text' })
    expect(String(responseParts[0]!.text)).toContain('Tool result for unavailable call call_x')
    expect(responseParts.filter(part => part.type === 'input_image').map(part => part.image_url)).toEqual([
      'data:image/png;base64,' + base64A, 'data:image/png;base64,eA==', 'data:image/png;base64,' + base64B,
    ])

    const chat = buildRelayOneChatRequest(
      makeOptions('minimax-m4', messages), images, modelEntry('minimax-m4'), defaultRelayOneSettings(),
    ).messages as Array<Record<string, unknown>>
    const toolIndices = chat.map((item, index) => item.role === 'tool' ? index : -1).filter(index => index >= 0)
    expect(chat[toolIndices[0]!]).toMatchObject({ role: 'tool', tool_call_id: 'call_a' })
    expect(chat[toolIndices[1]!]).toMatchObject({ role: 'tool', tool_call_id: 'call_b' })
    for (let index = toolIndices[0]!; index <= toolIndices[1]!; index += 1) expect(chat[index]!.role).toBe('tool')
    const chatFollowUp = chat[toolIndices[1]! + 1]!
    expect(chatFollowUp.role).toBe('user')
    const chatParts = chatFollowUp.content as Array<Record<string, unknown>>
    expect(chatParts[0]).toMatchObject({ type: 'text' })
    expect(String(chatParts[0]!.text)).toContain('Tool result for unavailable call call_x')
    expect(chatParts.filter(part => part.type === 'image_url').map(part => (part.image_url as Record<string, unknown>).url)).toEqual([
      'data:image/png;base64,' + base64A, 'data:image/png;base64,eA==', 'data:image/png;base64,' + base64B,
    ])
  })

  it('sends Chat tool images after parallel role:tool messages without images inside tool content', () => {
    const messages = [
      assistantCalls('call_a', 'call_b'),
      toolResultMessage('call_a', [textBlock('first'), imageBlock('att-a')]),
      toolResultMessage('call_b', [imageBlock('att-b')]),
    ]
    const body = buildRelayOneChatRequest(
      makeOptions('gemini-helium', messages), resolvedImages({ 'att-a': base64A, 'att-b': base64B }), modelEntry('gemini-helium'), defaultRelayOneSettings(),
    )
    expect(body.messages).toEqual([
      { role: 'assistant', content: '', tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_image', arguments: '{"file_path":"x.png"}' } },
        { id: 'call_b', type: 'function', function: { name: 'read_image', arguments: '{"file_path":"x.png"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_a', content: 'first\n[image: att-a.png]' },
      { role: 'tool', tool_call_id: 'call_b', content: '[image: att-b.png]' },
      { role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64A } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64B } },
      ] },
    ])
  })

  it('flushes pending Chat tool images before mid-conversation system reminders', () => {
    const messages = [
      assistantCalls('call_a'),
      toolResultMessage('call_a', [imageBlock('att-a')]),
      { role: 'system', content: [textBlock('new rule')] } as Message,
    ]
    const body = buildRelayOneChatRequest(
      makeOptions('minimax-m4', messages), resolvedImages({ 'att-a': base64A }), modelEntry('minimax-m4'), defaultRelayOneSettings(),
    )
    const messagesOut = body.messages as Array<Record<string, unknown>>
    expect(messagesOut.at(-2)).toMatchObject({ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64A } }] })
    expect(messagesOut.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('new rule') })
  })

  it('omits pre-compaction tool images on Responses and flushes retained trailing images', () => {
    const compactionAssistant = {
      role: 'assistant',
      content: [textBlock('checkpoint')],
      source: {
        kind: 'model',
        replayState: {
          response: {
            nativeCompaction: {
              model: 'gpt-6-astra',
              scope: 'scope-1',
              item: { type: 'compaction', id: 'cp-1', encrypted_content: 'opaque' },
            },
          },
        },
      },
    } as unknown as Message
    const messages = [
      assistantCalls('call_old'),
      toolResultMessage('call_old', [imageBlock('att-old')]),
      compactionAssistant,
      assistantCalls('call_new'),
      toolResultMessage('call_new', [imageBlock('att-new')]),
    ]
    const body = buildRelayOneResponsesRequest(
      makeOptions('gpt-6-astra', messages), resolvedImages({ 'att-old': base64Old, 'att-new': base64New }), modelEntry('gpt-6-astra'), defaultRelayOneSettings(), 'scope-1',
    )
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(base64Old)
    expect(serialized).not.toContain('call_old')
    expect(serialized).toContain(base64New)
    const input = body.input as Array<Record<string, unknown>>
    expect(input.at(-1)).toEqual({ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + base64New }] })
    expect(input.at(-2)).toMatchObject({ type: 'function_call_output', call_id: 'call_new' })
  })

  it('embeds Anthropic images inside their matching tool_result blocks after non-empty text', () => {
    const messages = [
      assistantCalls('call_a', 'call_b'),
      toolResultMessage('call_a', [textBlock('A ok'), imageBlock('att-a')], true),
      toolResultMessage('call_b', [imageBlock('att-b')]),
    ]
    const body = buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', messages), resolvedImages({ 'att-a': base64A, 'att-b': base64B }), modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )
    const out = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    expect(out).toHaveLength(2)
    expect(out[0]!.role).toBe('assistant')
    expect(out[1]!.role).toBe('user')
    expect(out[1]!.content).toHaveLength(2)
    const [first, second] = out[1]!.content as [Record<string, unknown>, Record<string, unknown>]
    expect(first.tool_use_id).toBe('call_a')
    expect(first.is_error).toBe(true)
    const firstContent = first.content as Array<Record<string, unknown>>
    expect(firstContent[0]!.type).toBe('text')
    expect(String(firstContent[0]!.text)).toContain('A ok')
    expect(firstContent[0]!.text).not.toBe('')
    expect(firstContent.slice(1)).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64A } }])
    expect(second.tool_use_id).toBe('call_b')
    const secondContent = second.content as Array<Record<string, unknown>>
    expect(secondContent[0]).toEqual({ type: 'text', text: '[image: att-b.png]' })
    expect(secondContent[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64B } })
  })

  it('keeps top-level user images (case B) working alongside tool images (case A) without duplication', () => {
    const messages = [
      assistantCalls('call_a'),
      toolResultMessage('call_a', [imageBlock('att-a', 'tool.png')]),
      { role: 'user', content: [textBlock('also this'), imageBlock('att-b', 'top.png')] } as Message,
    ]
    const images = resolvedImages({ 'att-a': base64A, 'att-b': base64B })
    const responses = JSON.stringify(buildRelayOneResponsesRequest(
      makeOptions('gpt-6-astra', messages), images, modelEntry('gpt-6-astra'), defaultRelayOneSettings(),
    ))
    const chat = JSON.stringify(buildRelayOneChatRequest(
      makeOptions('minimax-m4', messages), images, modelEntry('minimax-m4'), defaultRelayOneSettings(),
    ))
    const anthropic = buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', messages), images, modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )
    expect(responses.split('data:image/png;base64,')).toHaveLength(3)
    expect(responses.indexOf(base64A)).toBeLessThan(responses.indexOf(base64B))
    expect(chat.split('data:image/png;base64,')).toHaveLength(3)
    expect(chat.indexOf(base64A)).toBeLessThan(chat.indexOf(base64B))
    let anthropicImages = 0
    collectAll(anthropic, record => { if (record.type === 'image') anthropicImages += 1 })
    expect(anthropicImages).toBe(2)
  })

  it('keeps Anthropic text-only tool_result content as a string', () => {
    const body = buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', [assistantCalls('call_a'), toolResultMessage('call_a', [textBlock('ok')])]),
      resolvedImages({}), modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )
    expect(body.messages).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_a', name: 'read_image', input: { file_path: 'x.png' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'ok' }] },
    ])
  })

  it('keeps Anthropic tool_result blocks ahead of unknown-call text notes in a merged user turn', () => {
    const body = buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', [
        assistantCalls('call_a'),
        toolResultMessage('call_unknown', [textBlock('orphan')]),
        toolResultMessage('call_a', [imageBlock('att-a')]),
      ]),
      resolvedImages({ 'att-a': base64A }), modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )
    const out = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    expect(out).toHaveLength(2)
    expect(out[1]!.content[0]!.type).toBe('tool_result')
    expect(out[1]!.content[0]!.tool_use_id).toBe('call_a')
    expect(out[1]!.content.slice(1).some(block => block.type === 'text' && String(block.text).includes('Tool result for unavailable call call_unknown'))).toBe(true)
  })

  const builders = [
    { name: 'responses', build: buildRelayOneResponsesRequest, model: 'gpt-6-astra' },
    { name: 'chat', build: buildRelayOneChatRequest, model: 'minimax-m4' },
    { name: 'anthropic', build: (o: GenerateOptions, i: ResolvedRequestImages, e: RelayOneModelEntry, s: ReturnType<typeof defaultRelayOneSettings>) => buildRelayOneAnthropicRequest(o, i, e, s), model: 'claude-opus-5-5' },
  ]

  it.each(builders)('does not emit image payloads for non-image models on $name', ({ build, model }) => {
    const body = build(
      makeOptions(model, [assistantCalls('call_a'), toolResultMessage('call_a', [textBlock('meta'), imageBlock('att-a')])]),
      resolvedImages({ 'att-a': base64A }), modelEntry(model, { supportsImages: false }), defaultRelayOneSettings(),
    )
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(base64A)
    expect(serialized).not.toContain('data:image/png;base64')
    let imagePayloads = 0
    collectAll(body, record => {
      if (record.type === 'image' || record.type === 'input_image' || record.type === 'image_url') imagePayloads += 1
    })
    expect(imagePayloads).toBe(0)
    expect(serialized).toContain('[image: att-a.png]')
  })

  it.each(builders)('degrades unavailable and unsupported images to visible text on $name without dropping readable siblings', ({ build, model }) => {
    const svg = { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' } as unknown as ContentBlock
    const body = build(
      makeOptions(model, [assistantCalls('call_a'), toolResultMessage('call_a', [imageBlock('att-missing', 'missing.png'), svg, imageBlock('att-a', 'good.png')])]),
      resolvedImages({ 'att-a': base64A }), modelEntry(model, { supportsImages: true }), defaultRelayOneSettings(),
    )
    const serialized = JSON.stringify(body)
    expect(serialized).toContain(base64A)
    expect(serialized).not.toContain('PHN2Zz48L3N2Zz4=')
    expect(serialized).not.toContain('image/svg+xml')
    expect(serialized).toContain('missing.png could not be read')
  })

  it('keeps Anthropic unavailable-only tool results as string content with an explanation', () => {
    const body = buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', [assistantCalls('call_a'), toolResultMessage('call_a', [imageBlock('att-missing', 'gone.png')])]),
      resolvedImages({}), modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )
    const out = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const toolResult = out[1]!.content[0]!
    expect(typeof toolResult.content).toBe('string')
    expect(String(toolResult.content)).toContain('gone.png could not be read')
  })

  it('reads inline data-URL and raw base64 image blocks with their own media type', () => {
    const jpegB64 = Buffer.from('jpeg-bytes').toString('base64')
    const blocks = [
      { type: 'image', data: 'data:image/jpeg;base64,' + jpegB64 } as unknown as ContentBlock,
      { type: 'image', mimeType: 'image/webp', data: base64B } as unknown as ContentBlock,
    ]
    const body = buildRelayOneChatRequest(
      makeOptions('minimax-m4', [assistantCalls('call_a'), toolResultMessage('call_a', blocks)]),
      new Map(), modelEntry('minimax-m4'), defaultRelayOneSettings(),
    )
    expect(JSON.stringify(body.messages)).toContain('data:image/jpeg;base64,' + jpegB64)
    expect(JSON.stringify(body.messages)).toContain('data:image/webp;base64,' + base64B)
  })

  it('terminates on cyclic and deeply nested tool-result content', () => {
    const cyclic: { type: 'tool-result'; toolCallId: string; content: unknown[] } = { type: 'tool-result', toolCallId: 'loop', content: [] }
    cyclic.content.push(cyclic, imageBlock('att-a'))
    const deep: ContentBlock[] = [imageBlock('att-a')]
    let cursor: unknown[] = deep
    for (let i = 0; i < 200; i += 1) {
      const next: unknown[] = [{ type: 'tool-result', toolCallId: 'd' + i, content: cursor }]
      cursor = next
    }
    const content = [cyclic, ...cursor] as unknown as ContentBlock[]
    for (const build of [buildRelayOneChatRequest, buildRelayOneResponsesRequest]) {
      const body = build(
        makeOptions('gpt-6-astra', [assistantCalls('call_a'), toolResultMessage('call_a', content)]),
        resolvedImages({ 'att-a': base64A }), modelEntry('gpt-6-astra'), defaultRelayOneSettings(),
      )
      expect(JSON.stringify(body)).toBeTruthy()
    }
    expect(() => buildRelayOneAnthropicRequest(
      makeOptions('claude-opus-5-5', [assistantCalls('call_a'), toolResultMessage('call_a', content)]),
      resolvedImages({ 'att-a': base64A }), modelEntry('claude-opus-5-5'), defaultRelayOneSettings(),
    )).not.toThrow()
  })
})

function sse(events: unknown[]): Response {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', { status: 200 })
}

function streamFor(url: string): Response {
  if (url === RELAYONE_RESPONSES_URL) {
    return sse([{ type: 'response.output_text.delta', delta: 'ok' }, { type: 'response.completed', response: { output: [] } }])
  }
  if (url === RELAYONE_CHAT_URL) {
    return sse([
      { choices: [{ delta: { content: 'ok' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ])
  }
  return sse([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ])
}

async function collectStream(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const chunk of stream) void chunk
}

describe('RelayOne outbound JSON for tool-result images', () => {
  let testHome = ''

  beforeEach(async () => {
    testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'relayone-tool-images-'))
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

  async function runOutbound(model: string) {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith('/v1/models')) return new Response(JSON.stringify(listing), { status: 200 })
      if (url.endsWith('/api/pricing')) return new Response(JSON.stringify({ data: [], vendors: [] }), { status: 200 })
      sent.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return streamFor(url)
    }) as unknown as typeof fetch
    const settings = {
      ...defaultRelayOneSettings(),
      enabledModelIds: ['gpt-6-astra', 'minimax-m4', 'claude-opus-5-5', 'deepseek-v4.1-flash-1017'],
    }
    const store = { read: async () => ({ apiKey: 'sk-test', authenticatedAt: 1 }), write: async () => undefined, delete: async () => undefined } as unknown as RelayOneCredentialStore
    const settingsStore = { read: async () => settings, updateSettings: async () => settings } as unknown as RelayOneSettingsStore
    const catalog = new RelayOneCatalogManager(store, { fetchFn })
    await catalog.refresh(true)
    const pngBytes = Buffer.from('real-png-payload-236')
    const readImage = vi.fn(async (ref: { attachmentId: string }) => {
      if (ref.attachmentId === 'att-missing') throw new Error('attachment object missing')
      return { ref, data: new Uint8Array(pngBytes) }
    })
    const adapter = new RelayOneAdapter(store, settingsStore, catalog, {
      fetchFn,
      attachments: { readImage } as unknown as RelayOneAdapterOptions['attachments'],
    })
    const rawMessages = [
      { role: 'user', content: [{ type: 'text', text: 'read these images' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{"file_path":"a.png"}' },
          { type: 'tool-call', id: 'call_2', name: 'read_image', arguments: '{"file_path":"missing.png"}' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        source: { kind: 'tool', callId: 'call_1' },
        content: [{ type: 'text', text: '.dsh/attachments/a.png\n' }, {
          type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.length, width: 16, height: 16, name: 'a.png' },
        }],
        isError: false,
      },
      {
        role: 'tool',
        toolCallId: 'call_2',
        source: { kind: 'tool', callId: 'call_2' },
        content: [{
          type: 'image', attachment: { attachmentId: 'att-missing', mediaType: 'image/png', bytes: 69, width: 16, height: 16, name: 'missing.png' },
        }],
        isError: false,
      },
    ]
    const options = { provider: RELAYONE_PROVIDER_ID, model, messages: rawMessages } as unknown as Parameters<typeof adapter.stream>[0]
    await collectStream(adapter.stream(options))
    expect(sent).toHaveLength(1)
    return { ...sent[0]!, pngBase64: pngBytes.toString('base64'), readImage }
  }

  it('sends real outbound Responses JSON with input_image and unavailable fallback', async () => {
    const { url, body, pngBase64 } = await runOutbound('gpt-6-astra')
    expect(url).toBe(RELAYONE_RESPONSES_URL)
    const input = body.input as Array<Record<string, unknown>>
    const outputs = input.filter(item => item.type === 'function_call_output')
    expect(outputs.map(item => item.call_id)).toEqual(['call_1', 'call_2'])
    const images: string[] = []
    let unreadableNotes = 0
    collectAll(input, record => {
      if (record.type === 'input_image') images.push(String(record.image_url))
      if (record.type === 'input_text' && String(record.text).includes('could not be read')) unreadableNotes += 1
    })
    expect(images).toEqual(['data:image/png;base64,' + pngBase64])
    expect(unreadableNotes).toBe(1)
  })

  it('sends real outbound Chat JSON with image_url after contiguous tool messages', async () => {
    const { url, body, pngBase64 } = await runOutbound('minimax-m4')
    expect(url).toBe(RELAYONE_CHAT_URL)
    const messages = body.messages as Array<Record<string, unknown>>
    const toolIds = messages.filter(item => item.role === 'tool').map(item => item.tool_call_id)
    expect(toolIds).toEqual(['call_1', 'call_2'])
    for (const item of messages.filter(item => item.role === 'tool')) expect(typeof item.content).toBe('string')
    const urls: string[] = []
    let unreadableNotes = 0
    collectAll(messages, record => {
      if (record.type === 'image_url') urls.push(String((record.image_url as Record<string, unknown>).url))
      if (record.type === 'text' && String(record.text).includes('could not be read')) unreadableNotes += 1
    })
    expect(urls).toEqual(['data:image/png;base64,' + pngBase64])
    expect(unreadableNotes).toBe(1)
  })

  it('sends real outbound Anthropic JSON with image inside tool_result and string fallback for unreadable', async () => {
    const { url, body, pngBase64 } = await runOutbound('claude-opus-5-5')
    expect(url).toBe(RELAYONE_MESSAGES_URL)
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const userTurnsWithResults = messages.filter(item => item.role === 'user' && item.content.some(block => block.type === 'tool_result'))
    expect(userTurnsWithResults).toHaveLength(1)
    const results = userTurnsWithResults[0]!.content.filter(block => block.type === 'tool_result')
    expect(results.map(block => block.tool_use_id)).toEqual(['call_1', 'call_2'])
    const firstBlocks = results[0]!.content as Array<Record<string, unknown>>
    expect(Array.isArray(firstBlocks)).toBe(true)
    expect(firstBlocks.some(block => block.type === 'image' && (block.source as Record<string, unknown>).data === pngBase64)).toBe(true)
    expect(typeof results[1]!.content).toBe('string')
    expect(String(results[1]!.content)).toContain('missing.png could not be read')
  })

  it('sends no image payload in outbound JSON for non-image models', async () => {
    const { body, pngBase64 } = await runOutbound('deepseek-v4.1-flash-1017')
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(pngBase64)
    expect(serialized).not.toContain('data:image/png;base64')
    expect(serialized).toContain('[image: a.png]')
  })
})
