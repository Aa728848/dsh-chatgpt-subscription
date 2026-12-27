import { describe, expect, it } from 'vitest'
import { GPT_63_ENGINEERING_GUIDANCE, GPT_PROGRESS_GUIDANCE } from '../../../src/host/common/gpt-engineering-guidance.ts'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { toToolCallId as ToolCallId } from '../../../src/host/common/brand-compat.ts'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { normalizeGenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { buildResponsesPayload } from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'

function developerText(payload: { input: Array<Record<string, unknown>> }): string {
  const message = payload.input.find(item => item.type === 'message' && item.role === 'developer')
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content.map(part => String((part as Record<string, unknown>).text ?? '')).join('')
}

function declaredTools(payload: { tools?: unknown; input: Array<Record<string, unknown>> }): Array<Record<string, unknown>> {
  if (Array.isArray(payload.tools)) return payload.tools as Array<Record<string, unknown>>
  const item = payload.input.find(entry => entry.type === 'additional_tools')
  const namespaces = item?.tools
  if (!Array.isArray(namespaces)) return []
  const namespace = namespaces[0] as Record<string, unknown> | undefined
  return Array.isArray(namespace?.tools) ? namespace.tools as Array<Record<string, unknown>> : []
}

describe('Responses payload mapping', () => {
  it('does not duplicate instructions supplied by the host in either leading channel', async () => {
    const payload = await buildResponsesPayload({
      provider: 'codex-chatgpt', model: 'gpt-6.3-astra', system: GPT_63_ENGINEERING_GUIDANCE,
      tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
      messages: [{ id: 's', role: 'system', content: [{ type: 'text', text: GPT_PROGRESS_GUIDANCE }] }],
    } as unknown as GenerateOptions, unusedAttachments())
    const text = developerText(payload)
    expect(text.split(GPT_PROGRESS_GUIDANCE)).toHaveLength(2)
    expect(text.split(GPT_63_ENGINEERING_GUIDANCE)).toHaveLength(2)
  })

  it.each(['gpt-5.6-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'])('maps system, images, tool calls and tool results for %s without provider URLs', async (model) => {
    const options = {
      provider: 'codex-chatgpt', model, system: 'Be precise.',
      reasoningEffort: 'high',
      tools: [{ name: 'read_file', description: 'Read one file', parameters: { type: 'object' } }],
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [
          { type: 'text', text: 'Inspect this' },
          { type: 'image', attachment: { attachmentId: 'img1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ] },
        { id: 'm2', role: 'assistant', source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol' }, content: [
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
        ] },
        { id: 'm3', role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: 'done' }] },
        ] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, {
      readImage: async (ref) => ({ ref, data: new Uint8Array([1, 2, 3]) }),
    })
    expect(developerText(payload)).toContain('Be precise.')
    expect(developerText(payload)).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints')
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'Inspect this' },
        { type: 'input_image', image_url: 'data:image/png;base64,AQID' },
      ],
    })
    expect(payload.input).toContainEqual({ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' })
    expect(payload.input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: 'done' })
    // The provider default is the catalog's own `default_reasoning_summary: none`,
    // which the wire expresses by omitting the field (see the contract tests).
    expect(payload).toMatchObject({ stream: true, store: false, tool_choice: 'auto', reasoning: { effort: 'high' } })
  })

  it('forwards images nested in consecutive tool results after the tool outputs', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-6-sol',
      messages: [
        { id: 'm1', role: 'assistant', source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6-sol' }, content: [
          { type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' },
          { type: 'tool-call', id: 'call_2', name: 'read_image', arguments: '{}' },
        ] },
        { id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [
            { type: 'text', text: 'first' },
            { type: 'image', attachment: { attachmentId: 'img_1', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
          ] },
        ] },
        { id: 'm3', role: 'user', source: { kind: 'tool', callId: 'call_2' }, content: [
          { type: 'tool-result', toolCallId: 'call_2', content: [
            { type: 'tool-result', toolCallId: 'nested', content: [
              { type: 'image', attachment: { attachmentId: 'img_2', name: 'b.jpg', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 } },
            ] },
          ] },
        ] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, {
      readImage: async (ref) => ({ ref, data: new Uint8Array([1, 2, 3]) }),
    })
    expect(payload.input.filter((item) => item.type === 'function_call_output').map((item) => item.output)).toEqual([
      'first\n[image: a.png]',
      '[image: b.jpg]',
    ])
    const imageItems = payload.input.filter((item) => item.role === 'user'
      && Array.isArray(item.content)
      && item.content.some((part) => (part as { type?: string }).type === 'input_image'))
    expect(imageItems).toHaveLength(1)
    expect(imageItems[0]!.content).toEqual([
      { type: 'input_image', image_url: 'data:image/png;base64,AQID' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,AQID' },
    ])
  })

  it('keeps an unreadable tool-result image visible as text', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-6-sol',
      messages: [
        { id: 'm1', role: 'assistant', source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6-sol' }, content: [
          { type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' },
        ] },
        { id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [
            { type: 'image', attachment: { attachmentId: 'missing', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
          ] },
        ] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, {
      readImage: async () => { throw new Error('missing attachment') },
    })
    const imageItems = payload.input.filter((item) => item.role === 'user'
      && Array.isArray(item.content)
      && item.content.some((part) => (part as { type?: string }).type === 'input_text'
        && String((part as { text?: unknown }).text).includes('[image unavailable:')))
    expect(imageItems).toHaveLength(1)
    expect(imageItems[0]!.content).toEqual([{
      type: 'input_text',
      text: '[image unavailable: a.png could not be read; ask the user to attach it again if the image is needed]',
    }])
  })

  it('adds tool-result images even for a Codex model the shipped table marked text-only', async () => {
    let reads = 0
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.3-codex-spark',
      messages: [
        { id: 'm1', role: 'assistant', source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.3-codex-spark' }, content: [
          { type: 'tool-call', id: 'call_1', name: 'read_image', arguments: '{}' },
        ] },
        { id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_1' }, content: [
          { type: 'tool-result', toolCallId: 'call_1', content: [
            { type: 'image', attachment: { attachmentId: 'img_1', name: 'a.png', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
          ] },
        ] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, {
      readImage: async (ref) => { reads += 1; return { ref, data: new Uint8Array([1, 2, 3]) } },
    })
    expect(reads).toBe(1)
    expect(payload.input.some((item) => Array.isArray(item.content)
      && item.content.some((part) => (part as { type?: string }).type === 'input_image'))).toBe(true)
  })

  it('maps the tool-role result message 0.1.7 delivers to the same function_call_output item', async () => {
    // The harness now sends the result as its own `role: 'tool'` message; the
    // adapter normalizes it, and this route still has to answer the call.
    const options = normalizeGenerateOptions({
      provider: 'codex-chatgpt',
      model: 'gpt-5.6-sol',
      messages: [
        createAssistantMessage({
          content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'read_file', arguments: '{"path":"a"}' }],
          source: { provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
        }),
        createToolResultMessage({
          callId: ToolCallId('call_1'),
          content: [{ type: 'text', text: 'done' }],
          isError: false,
        }),
      ],
    })

    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload.input).toEqual([
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'done' },
    ])
  })

  it('injects shared engineering guidance when tools are present, omits when absent', async () => {
    const withoutTools = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', system: 'System prompt only.', messages: [] } as unknown as GenerateOptions
    const payloadWithoutTools = await buildResponsesPayload(withoutTools, unusedAttachments())
    expect(developerText(payloadWithoutTools)).toBe('System prompt only.')

    const withTools = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', system: 'System prompt.',
      tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
      messages: [],
    } as unknown as GenerateOptions
    const payloadWithTools = await buildResponsesPayload(withTools, unusedAttachments())
    expect(developerText(payloadWithTools)).toContain('System prompt.')
    expect(developerText(payloadWithTools)).toContain('smallest COMPLETE change that addresses the root cause')
    expect(developerText(payloadWithTools)).toContain('Verify proportionally')
    expect(developerText(payloadWithTools)).toContain('do not rerun an equivalent check that already passed')
    expect(developerText(payloadWithTools)).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along.')
    expect(developerText(payloadWithTools)).toContain('Say what you just found or finished, and what you\'re doing next.')
    expect(developerText(payloadWithTools)).not.toContain('Progress communication rule')
  })

  it('uses the GPT-6.3 profile only when the confirmed model carries tools', async () => {
    const request = (model: string) => ({
      provider: 'codex-chatgpt', model, system: 'System prompt.',
      tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }],
      messages: [],
    } as unknown as GenerateOptions)
    const gpt63 = developerText(await buildResponsesPayload(request('gpt-6.3-astra'), unusedAttachments()))
    expect(gpt63).toContain('Follow repository conventions.')
    expect(gpt63).toContain('Verify real behavior or artifacts, not tool success messages')
    expect(gpt63).toContain('never bypass permissions, approvals, sandbox restrictions, or explicit user instructions')
    expect(gpt63).toContain('Ask before substituting a result')
    expect(gpt63).not.toContain('smallest COMPLETE change')
    const previous = developerText(await buildResponsesPayload(request('gpt-6.2-astra'), unusedAttachments()))
    expect(previous).toContain('smallest COMPLETE change')
    expect(previous).not.toContain('Follow repository conventions.')
  })
  it.each([
    ['low', 'low'], ['medium', 'medium'], ['high', 'high'],
    ['xhigh', 'xhigh'], ['max', 'max'],
    ['none', 'low'], ['minimal', 'low'],
  ])('maps GPT-6 reasoning %s to %s without unsupported sampling controls', async (requested, expected) => {
    for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']) {
      const options = {
        provider: 'codex-chatgpt', model, reasoningEffort: requested,
        temperature: 0.7, top_p: 0.9, top_logprobs: 5, messages: [],
      } as unknown as GenerateOptions
      const payload = await buildResponsesPayload(options, unusedAttachments())
      expect(payload).toMatchObject({ model, reasoning: { effort: expected } })
      expect(payload).not.toHaveProperty('temperature')
      expect(payload).not.toHaveProperty('top_p')
      expect(payload).not.toHaveProperty('top_logprobs')
    }
  })

  it.each(['gpt-5.6-sol', 'gpt-5.5'])('leaves %s reasoning efforts untouched by the GPT-6 clamp', async (model) => {
    const options = {
      provider: 'codex-chatgpt', model, reasoningEffort: 'none', messages: [],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload).toMatchObject({ model, reasoning: { effort: 'none' } })
  })

  it('maps the configured output verbosity to the Responses text control', async () => {
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments(), {}, 'high')
    expect(payload.text).toEqual({ verbosity: 'high' })
  })

  it('sets service_tier to priority when fast mode is enabled', async () => {
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments(), {}, null, true)
    expect(payload.service_tier).toBe('priority')
  })

  it('omits service_tier when fast mode is disabled', async () => {
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments(), {}, null, false)
    expect(payload).not.toHaveProperty('service_tier')
  })

  it('sends the provider catalog default verbosity when none is configured', async () => {
    // "Follow the provider" must be what the provider's own client sends. Every
    // model in the official catalog declares `default_verbosity: "low"`, so
    // omitting the field would silently get the server's implicit medium
    // instead — answers more verbose and more expensive than the official
    // client's, for a user who never opened this setting.
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload.text).toEqual({ verbosity: 'low' })
  })

  it('omits verbosity for a model whose support the catalog cannot establish', async () => {
    // The official catalog gates the field per model, so a model this table has
    // no record for gets no invented verbosity.
    const options = { provider: 'codex-chatgpt', model: 'gpt-99-unheard-of', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload).not.toHaveProperty('text')
  })

  it('maps the configured reasoning summary to the Responses payload', async () => {
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.6-sol', reasoningEffort: 'high', messages: [] } as unknown as GenerateOptions
    const payloadConcise = await buildResponsesPayload(options, unusedAttachments(), {}, null, false, 'concise')
    // The Lite context rides along: a Lite request asks for the whole
    // conversation as reasoning context, and the block carries both.
    expect(payloadConcise.reasoning).toEqual({ effort: 'high', summary: 'concise', context: 'all_turns' })

    // "None" asks for no summary, and the wire says that by OMITTING the field:
    // `summary: "none"` would spend tokens on a summary the caller discards.
    const payloadNone = await buildResponsesPayload(options, unusedAttachments(), {}, null, false, 'none')
    expect(payloadNone.reasoning).toEqual({ effort: 'high', context: 'all_turns' })

    const payloadDetailed = await buildResponsesPayload(options, unusedAttachments(), {}, null, false, 'detailed')
    expect(payloadDetailed.reasoning).toEqual({ effort: 'high', summary: 'detailed', context: 'all_turns' })

    // Explicit null follows the provider, independently of the plugin's automatic default.
    const payloadDefault = await buildResponsesPayload(options, unusedAttachments(), {}, null, false, null)
    expect(payloadDefault.reasoning).toEqual({ effort: 'high', context: 'all_turns' })
  })

  it('omits summary on reasoning models that do not support reasoning summaries', async () => {
    const options = { provider: 'codex-chatgpt', model: 'gpt-5.3-codex-spark', reasoningEffort: 'high', messages: [] } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments(), {}, null, false, 'concise')
    expect(payload.reasoning).toEqual({ effort: 'high' })
  })

  it('restores a tool call omitted by empty replay state before sending its result', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol', replayState: { outputItems: [] } },
          content: [{ type: 'tool-call', id: 'call_replayed', name: 'shell', arguments: '{"command":"pwd"}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_replayed' },
          content: [{ type: 'tool-result', toolCallId: 'call_replayed', content: [{ type: 'text', text: '/workspace' }] }],
        },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload.input).toEqual([
      { type: 'function_call', call_id: 'call_replayed', name: 'shell', arguments: '{"command":"pwd"}' },
      { type: 'function_call_output', call_id: 'call_replayed', output: '/workspace' },
    ])
  })

  it('normalizes overlong replayed call ids and preserves matching outputs without collisions', async () => {
    const sharedPrefix = 'call_' + 'a'.repeat(77)
    const longCallIds = [`${sharedPrefix}x`, `${sharedPrefix}y`]
    const messages = longCallIds.flatMap((callId, index) => [
      {
        id: `assistant-${index}`, role: 'assistant',
        source: {
          kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol',
          replayState: {
            response: {
              outputItems: [{ type: 'function_call', call_id: callId, name: 'read_file', arguments: '{}' }],
            },
          },
        },
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }],
      },
      {
        id: `result-${index}`, role: 'user', source: { kind: 'tool', callId },
        content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: `result-${index}` }] }],
      },
    ])
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages,
    } as unknown as GenerateOptions

    const payload = await buildResponsesPayload(options, unusedAttachments())
    const calls = payload.input.filter((item) => item.type === 'function_call')
    const outputs = payload.input.filter((item) => item.type === 'function_call_output')
    const normalizedIds = calls.map((item) => String(item.call_id))

    expect(normalizedIds).toHaveLength(2)
    expect(new Set(normalizedIds).size).toBe(2)
    expect(normalizedIds.every((callId) => callId.length <= 64)).toBe(true)
    expect(normalizedIds.every((callId) => /^dsh_[a-f0-9]{60}$/.test(callId))).toBe(true)
    expect(outputs.map((item) => item.call_id)).toEqual(normalizedIds)
  })

  it('normalizes an overlong tool call restored from empty replay state', async () => {
    const longCallId = 'call_' + 'z'.repeat(78)
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol', replayState: { outputItems: [] } },
          content: [{ type: 'tool-call', id: longCallId, name: 'shell', arguments: '{"command":"pwd"}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: longCallId },
          content: [{ type: 'tool-result', toolCallId: longCallId, content: [{ type: 'text', text: '/workspace' }] }],
        },
      ],
    } as unknown as GenerateOptions

    const payload = await buildResponsesPayload(options, unusedAttachments())
    const call = payload.input.find((item) => item.type === 'function_call')
    const output = payload.input.find((item) => item.type === 'function_call_output')

    expect(call?.call_id).toMatch(/^dsh_[a-f0-9]{60}$/)
    expect(String(call?.call_id)).toHaveLength(64)
    expect(output?.call_id).toBe(call?.call_id)
  })

  it('warns the model when a user message has only a local raw image markdown link', async () => {
    const text = '请看这张图\n![图片](/describe-image/raw/sha256:fb8625f2d563722a61b6bc791d665d758bd083bbd0b96f7a4693a3d2a1159eda)'
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())

    expect(developerText(payload)).toContain('markdown image link to a local/raw session URL')
    expect(developerText(payload)).toContain('Do not claim to see the image')
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [{ type: 'input_text', text }],
    })
  })

  it('converts local raw markdown image links into provider image inputs when bytes are reachable', async () => {
    const url = '/describe-image/raw/sha256:fb8625f2d563722a61b6bc791d665d758bd083bbd0b96f7a4693a3d2a1159eda'
    const text = `请看这张图\n![图片](${url})\n描述一下`
    const fetched: string[] = []
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, imageAttachments(), {
      baseUrl: 'http://127.0.0.1:3080',
      fetchFn: async (input): Promise<Response> => {
        fetched.push(String(input))
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
      },
    })

    expect(fetched).toEqual(['http://127.0.0.1:3080/describe-image/raw/sha256:fb8625f2d563722a61b6bc791d665d758bd083bbd0b96f7a4693a3d2a1159eda'])
    expect(developerText(payload) ?? '').not.toContain('Do not claim to see the image')
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: '请看这张图\n' },
        { type: 'input_image', image_url: 'data:image/png;base64,AQID' },
        { type: 'input_text', text: '\n描述一下' },
      ],
    })
  })

  it('leaves local raw markdown image links as text outside the gpt multimodal route', async () => {
    const text = '![图片](/describe-image/raw/sha256:fb8625f2d563722a61b6bc791d665d758bd083bbd0b96f7a4693a3d2a1159eda)'
    const options = {
      provider: 'other-provider', model: 'text-only', messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, imageAttachments(), {
      baseUrl: 'http://127.0.0.1:3080',
      fetchFn: async (): Promise<Response> => { throw new Error('should not fetch for non-gpt routes') },
    })

    expect(developerText(payload)).toContain('markdown image link to a local/raw session URL')
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [{ type: 'input_text', text }],
    })
  })

  it('omits reasoning summary and image expansion for Codex Spark', async () => {
    const text = '![图片](/describe-image/raw/sha256:fb8625f2d563722a61b6bc791d665d758bd083bbd0b96f7a4693a3d2a1159eda)'
    const options = {
      provider: 'codex-chatgpt',
      model: 'gpt-5.3-codex-spark',
      reasoningEffort: 'high',
      messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, imageAttachments(), {
      baseUrl: 'http://127.0.0.1:3080',
      fetchFn: async (): Promise<Response> => { throw new Error('should not fetch for spark') },
    })

    expect(payload.reasoning).toEqual({ effort: 'high' })
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [{ type: 'input_text', text }],
    })
  })

  it('does not duplicate replayed calls and degrades a genuinely orphaned result to text', async () => {
    const replayedCall = { type: 'function_call', call_id: 'call_known', name: 'read_file', arguments: '{"path":"a"}' }
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol', replayState: { outputItems: [replayedCall] } },
          content: [{ type: 'tool-call', id: 'call_known', name: 'read_file', arguments: '{"path":"a"}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_known' },
          content: [{ type: 'tool-result', toolCallId: 'call_known', content: [{ type: 'text', text: 'known' }] }],
        },
        {
          id: 'm3', role: 'user', source: { kind: 'tool', callId: 'call_orphan' },
          content: [{ type: 'tool-result', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'orphaned' }], isError: true }],
        },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload.input.filter((item) => item.type === 'function_call' && item.call_id === 'call_known')).toHaveLength(1)
    expect(payload.input).toContainEqual({ type: 'function_call_output', call_id: 'call_known', output: 'known' })
    expect(payload.input).not.toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_orphan' }))
    expect(payload.input).toContainEqual({
      role: 'user',
      content: [{ type: 'input_text', text: 'Tool result for unavailable call call_orphan (error):\norphaned' }],
    })
  })

  it('correctly unpacks replayState wrapped in a ReplayEnvelope response object', async () => {
    const replayedCall = { type: 'function_call', call_id: 'call_wrapped', name: 'read_file', arguments: '{"path":"b"}' }
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol', replayState: { response: { outputItems: [replayedCall] } } },
          content: [{ type: 'tool-call', id: 'call_wrapped', name: 'read_file', arguments: '{"path":"b"}' }],
        },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    expect(payload.input.filter((item) => item.type === 'function_call' && item.call_id === 'call_wrapped')).toHaveLength(1)
  })

  it('keeps native sandbox controls in replayed tool arguments verbatim', async () => {
    // The provider owns these fields: the backend understands
    // `sandbox_permissions` and `justification`, so replaying a tool call
    // must hand them back byte for byte. Anything that rewrites the arguments
    // here silently changes what the tool is allowed to do on the next turn.
    const argumentsJson = '{"command":"git status","description":"Show status","sandbox_permissions":"workspace-write","justification":"needs the repository"}'
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: {
            kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol',
            replayState: { response: { outputItems: [{ type: 'function_call', call_id: 'call_pwsh', name: 'pwsh', arguments: argumentsJson }] } },
          },
          content: [{ type: 'tool-call', id: 'call_pwsh', name: 'pwsh', arguments: argumentsJson }],
        },
      ],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const calls = payload.input.filter((item) => item.type === 'function_call')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.arguments).toBe(argumentsJson)
    expect(JSON.parse(String(calls[0]?.arguments))).toMatchObject({
      sandbox_permissions: 'workspace-write',
      justification: 'needs the repository',
    })
  })

  it('preserves native tool declarations before any sandbox denial', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check status' }] },
      ],
      tools: [pwshTool()],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const tools = declaredTools(payload)
    expect(tools?.[0]?.description).toBe(options.tools?.[0]?.description)
    expect(tools?.[0]?.parameters).toEqual(options.tools?.[0]?.parameters)
    expect(developerText(payload)).toContain('Command tool compatibility rule (pwsh)')
    expect(developerText(payload)).not.toContain('Omit sandbox_permissions')
    expect(developerText(payload)).not.toContain('[auto-mode hard deny]')
  })

  it.each([
    ['bash', 'For bash, use native POSIX paths'],
    ['sh', 'avoid Bash-only arrays'],
  ])('adds Linux command guidance for %s without mutating its schema', async (name, instructionText) => {
    const tool = commandTool(name)
    const originalParameters = structuredClone(tool.parameters)
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [], tools: [tool],
    } as unknown as GenerateOptions

    const payload = await buildResponsesPayload(options, unusedAttachments())
    const mapped = declaredTools(payload)[0]!
    expect(mapped.description).toBe(tool.description)
    expect(mapped.parameters).toEqual(originalParameters)
    expect(developerText(payload)).toContain(`Command tool compatibility rule (${name})`)
    expect(developerText(payload)).toContain(instructionText)
    expect(developerText(payload)).not.toContain('native Windows paths')
    expect(tool.parameters).toEqual(originalParameters)
  })
  it('preserves native controls after a matching sandbox denial', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
          content: [{ type: 'tool-call', id: 'call_denied', name: 'pwsh', arguments: '{"command":"git status","description":"Show status"}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_denied' },
          content: [{
            type: 'tool-result', toolCallId: 'call_denied', isError: true,
            content: [{ type: 'text', text: '[sandbox: file access denied under read-only mode]' }],
          }],
        },
      ],
      tools: [pwshTool()],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const tools = declaredTools(payload)
    const parameters = tools?.[0]?.parameters as Record<string, unknown>
    const properties = parameters.properties as Record<string, unknown>
    expect(properties).toHaveProperty('sandbox_permissions')
    expect(properties).toHaveProperty('justification')
    expect(parameters).toEqual(options.tools?.[0]?.parameters)
    expect(developerText(payload)).not.toContain('retry the exact denied call for: pwsh')
  })

  it.each([
    '[auto-mode hard deny] dynamic deletion targeting the user home is not permitted',
    'sandbox escalation to "workspace-write" is not strictly wider than this call\'s current "workspace-write" mode',
  ])('leaves native validation in charge after a policy error: %s', async (error) => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
          content: [{ type: 'tool-call', id: 'call_policy', name: 'pwsh', arguments: '{"command":"Remove-Item ...","description":"Clean files"}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_policy' },
          content: [{
            type: 'tool-result', toolCallId: 'call_policy', isError: true,
            content: [{ type: 'text', text: error }],
          }],
        },
      ],
      tools: [pwshTool()],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const tools = declaredTools(payload)
    const parameters = tools?.[0]?.parameters as Record<string, unknown>
    const properties = parameters.properties as Record<string, unknown>
    expect(properties).toHaveProperty('sandbox_permissions')
    expect(properties).toHaveProperty('justification')
    expect(parameters).toEqual(options.tools?.[0]?.parameters)
    expect(developerText(payload)).not.toContain('this is not a sandbox-escalation retry')
  })

  it('adds Windows PowerShell guidance to run_code without mutating the DSH tool schema', async () => {
    const tool = runCodeTool()
    const originalParameters = structuredClone(tool.parameters)
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [], tools: [tool],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const mappedTool = declaredTools(payload)[0]
    expect(mappedTool.description).toBe(tool.description)
    expect(mappedTool.parameters).toEqual(originalParameters)
    expect(developerText(payload)).toContain('run_code compatibility rule')
    expect(developerText(payload)).toContain('here-strings')
    expect(tool.parameters).toEqual(originalParameters)
  })

  it.each([
    'Legacy octal escape is not permitted in strict mode',
    "Unexpected token ':' Expected '}'",
    'Invalid or unexpected token near C:\\Users\\eddy',
    'Unterminated template literal after $env:TEMP',
  ])('adds a corrective hint for run_code parser errors: %s', async (error) => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
          content: [{ type: 'tool-call', id: 'call_run_code', name: 'run_code', arguments: '{"code":"..."}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_run_code' },
          content: [{
            type: 'tool-result', toolCallId: 'call_run_code', isError: true,
            content: [{ type: 'text', text: error }],
          }],
        },
      ],
      tools: [runCodeTool()],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())
    const result = payload.input.find((item) => item.type === 'function_call_output')

    expect(result?.output).toContain(error)
    expect(result?.output).toContain('Compatibility hint: run_code failed while parsing')
    expect(result?.output).toContain('String.raw does not prevent ${...} interpolation')
  })

  it('does not append the run_code hint to unrelated execution errors', async () => {
    const options = {
      provider: 'codex-chatgpt', model: 'gpt-5.6-sol', messages: [
        {
          id: 'm1', role: 'assistant',
          source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
          content: [{ type: 'tool-call', id: 'call_run_code', name: 'run_code', arguments: '{"code":"..."}' }],
        },
        {
          id: 'm2', role: 'user', source: { kind: 'tool', callId: 'call_run_code' },
          content: [{
            type: 'tool-result', toolCallId: 'call_run_code', isError: true,
            content: [{ type: 'text', text: 'Nested pwsh command exited with code 1' }],
          }],
        },
      ],
      tools: [runCodeTool()],
    } as unknown as GenerateOptions
    const payload = await buildResponsesPayload(options, unusedAttachments())

    expect(payload.input).toContainEqual({
      type: 'function_call_output',
      call_id: 'call_run_code',
      output: 'Nested pwsh command exited with code 1',
    })
  })
})

function unusedAttachments() {
  return { readImage: async () => { throw new Error('unused') } }
}

function imageAttachments() {
  return {
    imageLimits: {
      maxImageBytes: 10_000,
      maxImagesPerMessage: 10,
      maxMessageImageBytes: 100_000,
      maxImagePixels: 10_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
    },
    readImage: async () => { throw new Error('unused') },
  }
}

function pwshTool() {
  return commandTool('pwsh', 'Run PowerShell.')
}

function commandTool(name: string, description = `Run ${name}.`) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        description: { type: 'string' },
        workdir: { type: 'string' },
        timeoutMs: { type: 'number' },
        run_in_background: { type: 'boolean' },
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
        justification: { type: 'string' },
      },
      required: ['command', 'description', 'sandbox_permissions', 'justification'],
    },
  }
}

function runCodeTool() {
  return {
    name: 'run_code',
    description: 'Execute a TypeScript program.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Body of an async TypeScript function.' },
        description: { type: 'string' },
      },
      required: ['code', 'description'],
    },
  }
}
