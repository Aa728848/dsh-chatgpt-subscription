import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import type { ResolvedRequestImage, ResolvedRequestImages } from '../../../src/host/common/request-images.ts'
import { mergeRelayOneCatalog } from '../../../src/host/providers/relayone/model-catalog.ts'
import { defaultRelayOneSettings } from '../../../src/host/providers/relayone/token-store.ts'
import { buildRelayOneAnthropicRequest } from '../../../src/host/providers/relayone/mapper-anthropic.ts'
import { buildRelayOneChatRequest, buildRelayOneResponsesRequest } from '../../../src/host/providers/relayone/mapper-openai.ts'

const IMAGE_BYTES = 'aW1hZ2UtYQ=='
const OTHER_BYTES = 'aW1hZ2UtYg=='
const IMAGE_URL = 'data:image/png;base64,' + IMAGE_BYTES
const OTHER_URL = 'data:image/jpeg;base64,' + OTHER_BYTES
const images: ResolvedRequestImages = new Map<string, ResolvedRequestImage>([
  ['att-a', { kind: 'inline', mediaType: 'image/png', data: IMAGE_BYTES }],
  ['att-b', { kind: 'inline', mediaType: 'image/jpeg', data: OTHER_BYTES }],
])
const settings = defaultRelayOneSettings()
type Build = (messages: Message[], accepted: boolean) => Record<string, unknown>

function modelFor(id: string, supportsImages: boolean) {
  const [entry] = mergeRelayOneCatalog({ data: [{ id, supported_endpoint_types: ['openai', 'anthropic'] }] })
  if (entry === undefined) throw new Error('missing RelayOne fixture model ' + id)
  return { ...entry, supportsImages }
}
const options = (messages: Message[], model = 'gpt-6-astra') => ({ provider: 'relayone', model, messages }) as GenerateOptions
const calls = (...ids: string[]): Message => ({ role: 'assistant', content: ids.map(id => ({ type: 'tool-call', id, name: 'lookup', arguments: '{}' })) }) as unknown as Message
const result = (callId: string, content: unknown[], isError = false): Message => ({ role: 'user', content: [{ type: 'tool-result', toolCallId: callId, content, ...(isError ? { isError: true } : {}) }] }) as unknown as Message
const attached = (attachmentId: string, name: string) => ({ type: 'image', attachment: { attachmentId, name } })
const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter((part): part is Record<string, unknown> => typeof part === 'object' && part !== null) : []
const imageUrls = (value: unknown) => records(value).flatMap(part => part.type === 'image_url' ? [part.image_url] : [])
const textIn = (value: unknown): string => typeof value === 'string' ? value : records(value).map(part => typeof part.text === 'string' ? part.text : '').join('\n')

describe('RelayOne tool-result images', () => {
  it('projects resolved mixed-content images inside a known Responses call, including nested results', () => {
    const content = [
      { type: 'text', text: 'before image' }, attached('att-a', 'diagram.png'),
      { type: 'tool-result', toolCallId: 'call_img', content: [{ type: 'text', text: 'nested result text' }, attached('att-a', 'diagram.png')] },
      { type: 'text', text: 'after image' },
    ]
    const body = buildRelayOneResponsesRequest(options([calls('call_img'), result('call_img', content)]), images, modelFor('gpt-6-astra', true), settings)
    const output = (body.input as Record<string, unknown>[]).find(item => item.type === 'function_call_output')
    expect(output).toMatchObject({ call_id: 'call_img' })
    const parts = records(output?.output)
    expect(parts.filter(part => part.type === 'input_image').map(part => part.image_url)).toEqual([IMAGE_URL, IMAGE_URL])
    expect(parts.map(part => part.type === 'input_image' ? part.image_url : part.text)).toEqual([
      'before image', IMAGE_URL, 'nested result text', IMAGE_URL, 'after image',
    ])
  })
  it('keeps known Chat tools adjacent around an unknown image result and flushes images at the end', () => {
    const parallel = [
      calls('call_a', 'call_b'),
      result('call_a', [{ type: 'text', text: 'result a' }, attached('att-a', 'a.png')]),
      result('call_unknown', [{ type: 'text', text: 'unknown result' }, attached('att-b', 'b.png')]),
      result('call_b', [{ type: 'text', text: 'result b' }, attached('att-a', 'a.png')]),
    ]
    const build = (messages: Message[]) => buildRelayOneChatRequest(options(messages), images, modelFor('gpt-6-astra', true), settings).messages as Record<string, unknown>[]
    const wire = build([...parallel, { role: 'user', content: [{ type: 'text', text: 'general follow-up' }] } as unknown as Message])
    const tools = wire.filter(message => message.role === 'tool')
    expect(tools.map(message => message.tool_call_id)).toEqual(['call_a', 'call_b'])
    const a = wire.indexOf(tools[0]!), b = wire.indexOf(tools[1]!)
    const followUp = wire.findIndex(message => message.role === 'user' && message.content === 'general follow-up')
    expect(b).toBe(a + 1)
    expect(followUp).toBeGreaterThan(b)
    const after = wire.slice(b + 1, followUp)
    expect(after.flatMap(message => imageUrls(message.content))).toHaveLength(3)
    const carrier = after.find(message => textIn(message.content).includes('unavailable call call_unknown'))
    expect(carrier).toMatchObject({ role: 'user', content: expect.arrayContaining([
      expect.objectContaining({ type: 'image_url', image_url: { url: OTHER_URL } }),
    ]) })
    expect(textIn(carrier?.content)).toContain('unknown result')
    const flush = build(parallel)
    const end = flush.findIndex(message => message.role === 'tool' && message.tool_call_id === 'call_b')
    const tail = flush.slice(end + 1).flatMap(message => imageUrls(message.content))
    expect(tail).toEqual(expect.arrayContaining([{ url: IMAGE_URL }, { url: OTHER_URL }]))
    expect(tail).toHaveLength(3)
    expect(imageUrls(flush.at(-1)?.content).length).toBeGreaterThan(0)
  })
  it('projects an Anthropic tool_result image and preserves mixed text and is_error', () => {
    const messages = [calls('call_img'), result('call_img', [
      { type: 'text', text: 'failed before image' }, attached('att-a', 'diagram.png'), { type: 'text', text: 'failed after image' },
    ], true)]
    const body = buildRelayOneAnthropicRequest(options(messages, 'claude-opus-5-5'), images, modelFor('claude-opus-5-5', true), settings)
    const toolResult = records(body.messages).flatMap(message => records(message.content)).find(block => block.type === 'tool_result')
    expect(toolResult).toMatchObject({ tool_use_id: 'call_img', is_error: true })
    expect(toolResult?.content).toEqual([
      { type: 'text', text: 'failed before image' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMAGE_BYTES } },
      { type: 'text', text: 'failed after image' },
    ])
  })
  it('keeps a usable image while describing a missing attachment in the same Responses result', () => {
    const messages = [calls('call_mix'), result('call_mix', [attached('att-missing', 'lost.png'), attached('att-a', 'diagram.png'), { type: 'text', text: 'kept tool text' }])]
    const body = buildRelayOneResponsesRequest(options(messages), images, modelFor('gpt-6-astra', true), settings)
    const parts = records((body.input as Record<string, unknown>[]).find(item => item.type === 'function_call_output')?.output)
    expect(parts.map(part => part.type === 'input_image' ? part.image_url : part.text)).toEqual([
      expect.stringContaining('lost.png could not be read'), IMAGE_URL, 'kept tool text',
    ])
    expect(JSON.stringify(parts)).not.toMatch(/\[image: [^\]]+\]/)
  })
  const cases: Array<[string, Build, 'input' | 'messages', string]> = [
    ['Responses', (messages, accepted) => buildRelayOneResponsesRequest(options(messages), images, modelFor('gpt-6-astra', accepted), settings), 'input', 'input_image'],
    ['Chat', (messages, accepted) => buildRelayOneChatRequest(options(messages), images, modelFor('gpt-6-astra', accepted), settings), 'messages', 'image_url'],
    ['Anthropic', (messages, accepted) => buildRelayOneAnthropicRequest(options(messages, 'claude-opus-5-5'), images, modelFor('claude-opus-5-5', accepted), settings), 'messages', 'image'],
  ]
  it.each(cases)('gates %s tool-result images by vision and contextualizes unknown calls', (_name, build, wireKey, imageType) => {
    const messages = [
      calls('call_img'),
      result('call_img', [{ type: 'text', text: 'keep this text' }, attached('att-a', 'diagram.png')]),
      result('call_missing', [{ type: 'text', text: 'orphan text' }, attached('att-a', 'diagram.png')]),
    ]
    const json = JSON.stringify(build(messages, false))
    expect(json).not.toContain(IMAGE_BYTES)
    expect(json).not.toContain('data:image/')
    expect(json).not.toContain('"type":"' + imageType + '"')
    expect((json.match(/omitted/g) ?? []).length).toBeGreaterThanOrEqual(2)
    expect(json).toContain('keep this text')
    expect(json).toContain('orphan text')
    const carrier = records(build([result('call_missing', [{ type: 'text', text: 'orphan text' }, attached('att-a', 'diagram.png')])], true)[wireKey])
      .find(message => textIn(message.content).includes('unavailable call call_missing'))
    expect(carrier).toMatchObject({ role: 'user' })
    expect(textIn(carrier?.content)).toContain('orphan text')
    expect(JSON.stringify(carrier)).toContain('"type":"' + imageType + '"')
    expect(JSON.stringify(carrier)).toContain(IMAGE_BYTES)
    expect(JSON.stringify(carrier)).not.toContain('tool_result')
  })
  it.each(cases)('preserves plain %s tool-result text', (_name, build) => {
    const messages = [calls('call_plain'), result('call_plain', [{ type: 'text', text: 'plain ok' }])]
    expect(JSON.stringify(build(messages, true))).toMatch(/"(content|output)":"plain ok"/)
  })
  const boundResults = (wire: Record<string, unknown>, protocol: string, id: string): Record<string, unknown>[] => {
    const blocks = protocol === 'Responses' ? records(wire.input)
      : records(wire.messages).flatMap(message => protocol === 'Chat' ? [message] : records(message.content))
    return blocks.filter(block => protocol === 'Responses' ? block.type === 'function_call_output' && block.call_id === id
      : protocol === 'Chat' ? block.role === 'tool' && block.tool_call_id === id
        : block.type === 'tool_result' && block.tool_use_id === id)
  }
  const payloadCounts = (wire: Record<string, unknown>) => {
    const json = JSON.stringify(wire)
    return [json.split(IMAGE_BYTES).length - 1, json.split(OTHER_BYTES).length - 1]
  }
  it.each(cases)('answers a duplicate %s call once and keeps its retry image and text in context', (protocol, build) => {
    const messages = [
      calls('call_dup'),
      result('call_dup', [{ type: 'text', text: 'first result' }, attached('att-a', 'first.png')]),
      result('call_dup', [{ type: 'text', text: 'retry result' }, attached('att-b', 'retry.png')]),
    ]
    const wire = build(messages, true)
    expect(boundResults(wire, protocol, 'call_dup')).toHaveLength(1)
    expect(JSON.stringify(wire)).toContain('retry result')
    expect(payloadCounts(wire)).toEqual([1, 1])
  })
  it.each(cases)('keeps a late nested %s result as context after a new assistant turn', (protocol, build) => {
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'new assistant turn' }] } as unknown as Message
    const messages = [
      calls('call_late'),
      result('call_late', [{ type: 'text', text: 'first result' }, attached('att-a', 'first.png')]),
      assistant,
      { role: 'user', content: [{ type: 'text', text: 'ordinary follow-up' }] } as unknown as Message,
      result('call_late', [{ type: 'text', text: 'late retry result' }, attached('att-b', 'late.png')]),
    ]
    const wire = build(messages, true)
    expect(boundResults(wire, protocol, 'call_late')).toHaveLength(1)
    expect(JSON.stringify(wire)).toContain('ordinary follow-up')
    expect(JSON.stringify(wire)).toContain('late retry result')
    expect(payloadCounts(wire)).toEqual([1, 1])
  })
  it('keeps Anthropic tool_result blocks ahead of interrupted plain and developer text', () => {
    const ordinary = { role: 'user', content: [{ type: 'text', text: 'ordinary interjection' }] } as unknown as Message
    const developer = { role: 'developer', content: [{ type: 'text', text: 'developer note' }] } as unknown as Message
    const messages = [
      calls('call_a', 'call_b'),
      result('call_a', [{ type: 'text', text: 'result a' }, attached('att-a', 'a.png')]),
      result('call_unknown', [{ type: 'text', text: 'unknown result' }, attached('att-b', 'b.png')]),
      ordinary,
      developer,
      result('call_b', [{ type: 'text', text: 'result b' }, attached('att-b', 'b.png')]),
    ]
    const wire = buildRelayOneAnthropicRequest(options(messages, 'claude-opus-5-5'), images, modelFor('claude-opus-5-5', true), settings)
    const reply = records(wire.messages).find(message => message.role === 'user')
    const content = records(reply?.content)
    expect(content.slice(0, 2).map(block => [block.type, block.tool_use_id])).toEqual([
      ['tool_result', 'call_a'], ['tool_result', 'call_b'],
    ])
    const firstContext = content.findIndex(block => block.type !== 'tool_result')
    expect(firstContext).toBe(2)
    expect(textIn(content.slice(firstContext))).toContain('unknown result')
    expect(textIn(content.slice(firstContext))).toContain('ordinary interjection')
    expect(textIn(content.slice(firstContext))).toContain('developer note')
    const imageCount = content.reduce((total, block) => total
      + (block.type === 'image' ? 1 : 0)
      + (block.type === 'tool_result' ? records(block.content).filter(part => part.type === 'image').length : 0), 0)
    expect(imageCount).toBe(3)
    expect(payloadCounts(wire)).toEqual([1, 2])
  })
})
