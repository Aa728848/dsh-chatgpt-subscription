/**
 * Property-based invariants for RelayOne tool-result image forwarding:
 * parallel tool outputs stay contiguous and ordered, images keep call attribution
 * and encounter order, unknown calls never split tool runs, and non-vision routes
 * never emit image payloads.
 */
import { describe, expect, it } from 'vitest'
import { arb, assertProperty, type Arbitrary } from './fast-pbt.ts'
import type { ContentBlock, GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../src/host/common/request-images.ts'
import { mergeRelayOneCatalog, type RelayOneModelEntry } from '../../src/host/providers/relayone/model-catalog.ts'
import { defaultRelayOneSettings } from '../../src/host/providers/relayone/token-store.ts'
import { buildRelayOneChatRequest, buildRelayOneResponsesRequest } from '../../src/host/providers/relayone/mapper-openai.ts'
import { buildRelayOneAnthropicRequest } from '../../src/host/providers/relayone/mapper-anthropic.ts'
import { RELAYONE_PROVIDER_ID } from '../../src/shared/relayone-contracts.ts'

interface StepSpec {
  known: boolean
  isError: boolean
  hasImage: boolean
  nestedImage: boolean
  unavailable: boolean
  text: string
}

const stepArb: Arbitrary<StepSpec> = arb.record({
  known: arb.boolean(0.8),
  isError: arb.boolean(0.25),
  hasImage: arb.boolean(0.6),
  nestedImage: arb.boolean(0.4),
  unavailable: arb.boolean(0.3),
  text: arb.string({ minLength: 1, maxLength: 8, alphabet: 'abcXYZ' }),
})

const scenarioArb = arb.tuple(arb.array(stepArb, { minLength: 0, maxLength: 7 }), arb.boolean(0.75))

const catalogEntry = (id: string): RelayOneModelEntry => {
  const found = mergeRelayOneCatalog({ data: [{ id, supported_endpoint_types: ['openai'] }] }).find(model => model.id === id)
  if (found === undefined) throw new Error('missing ' + id)
  return found
}
const responsesEntry = catalogEntry('gpt-6-astra')
const chatEntry = catalogEntry('minimax-m4')
const anthropicEntry = catalogEntry('claude-opus-5-5')

function b64(tag: string, index: number): string {
  return Buffer.from(`${tag}-${index}-payload`).toString('base64')
}

function attachmentImage(attachmentId: string): ContentBlock {
  return {
    type: 'image',
    attachment: { attachmentId, mediaType: 'image/png', bytes: 64, width: 8, height: 8, name: attachmentId + '.png' },
  } as unknown as ContentBlock
}

function collect(value: unknown, out: Array<Record<string, unknown>>): void {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, out)
    return
  }
  if (typeof value !== 'object' || value === null) return
  const record = value as Record<string, unknown>
  out.push(record)
  for (const child of Object.values(record)) collect(child, out)
}

function expectContiguousRun(items: Array<Record<string, unknown>>, predicate: (item: Record<string, unknown>) => boolean): void {
  const indices = items.map((item, index) => predicate(item) ? index : -1).filter(index => index >= 0)
  if (indices.length === 0) return
  for (let index = indices[0]!; index <= indices[indices.length - 1]!; index += 1) {
    if (!predicate(items[index]!)) throw new Error('non-tool item wedged inside contiguous tool run at ' + index)
  }
}

function checkScenario(steps: StepSpec[], supportsImages: boolean): void {
  const knownCallIds: string[] = []
  const toolBlocks: Array<Record<string, unknown>> = []
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    const callId = 'call_' + index
    if (step.known) {
      knownCallIds.push(callId)
      toolBlocks.push({ type: 'tool-call', id: callId, name: 'read_image', arguments: '{}' })
    }
  }
  const assistant = {
    role: 'assistant',
    content: toolBlocks.length > 0 ? toolBlocks : [{ type: 'text', text: 'plan' }],
  } as unknown as Message
  const messages: Message[] = [assistant]
  const imageMap = new Map<string, { kind: 'inline'; mediaType: string; data: string } | { kind: 'unavailable' }>()

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    const content: ContentBlock[] = [{ type: 'text', text: `out-${index}-${step.text}` }]
    if (step.hasImage) {
      const attachmentId = `att-${index}`
      content.push(attachmentImage(attachmentId))
      if (step.unavailable) {
        if (index % 2 === 1) imageMap.set(attachmentId, { kind: 'unavailable' })
      } else imageMap.set(attachmentId, { kind: 'inline', mediaType: 'image/png', data: b64('top', index) })
    }
    if (step.nestedImage) {
      content.push({
        type: 'tool-result',
        toolCallId: 'nested_' + index,
        content: [{ type: 'image', data: 'data:image/png;base64,' + b64('nested', index) } as unknown as ContentBlock],
      } as unknown as ContentBlock)
    }
    const callId = 'call_' + index
    messages.push({
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: callId, content, ...(step.isError ? { isError: true } : {}) }],
      source: { kind: 'tool', callId },
    } as unknown as Message)
  }

  const snapshot = JSON.stringify(messages)
  const images = imageMap as ResolvedRequestImages
  const settings = defaultRelayOneSettings()
  const model = 'model-under-test'
  const opts = { provider: RELAYONE_PROVIDER_ID, model, messages } as unknown as GenerateOptions
  const responsesBody = buildRelayOneResponsesRequest(opts, images, { ...responsesEntry, id: model, supportsImages }, settings, 'scope-none')
  const chatBody = buildRelayOneChatRequest(opts, images, { ...chatEntry, id: model, supportsImages }, settings)
  const anthropicBody = buildRelayOneAnthropicRequest(opts, images, { ...anthropicEntry, id: model, supportsImages }, settings)
  if (JSON.stringify(messages) !== snapshot) throw new Error('mapper mutated input messages')

  const responseInput = responsesBody.input as Array<Record<string, unknown>>
  const chatMessages = chatBody.messages as Array<Record<string, unknown>>
  const anthropicMessages = anthropicBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>

  expectContiguousRun(responseInput, item => item.type === 'function_call_output')
  expectContiguousRun(chatMessages, item => item.role === 'tool')
  const responseCallIds = responseInput.filter(item => item.type === 'function_call_output').map(item => String(item.call_id))
  const chatCallIds = chatMessages.filter(item => item.role === 'tool').map(item => String(item.tool_call_id))
  if (JSON.stringify(responseCallIds) !== JSON.stringify(knownCallIds)) throw new Error('Responses tool call order mismatch: ' + JSON.stringify(responseCallIds))
  if (JSON.stringify(chatCallIds) !== JSON.stringify(knownCallIds)) throw new Error('Chat tool call order mismatch: ' + JSON.stringify(chatCallIds))
  for (const item of chatMessages.filter(item => item.role === 'tool')) {
    if (typeof item.content !== 'string') throw new Error('Chat tool message content must stay string')
  }

  const anthropicResults: Array<Record<string, unknown>> = []
  for (const turn of anthropicMessages) {
    if (turn.role !== 'user') continue
    const firstNonResult = turn.content.findIndex(block => block.type !== 'tool_result')
    const lastResult = turn.content.map(block => block.type === 'tool_result').lastIndexOf(true)
    if (firstNonResult !== -1 && lastResult > firstNonResult) throw new Error('tool_result placed after ordinary user content')
    for (const block of turn.content) if (block.type === 'tool_result') anthropicResults.push(block)
  }
  const anthropicCallIds = anthropicResults.map(block => String(block.tool_use_id))
  if (JSON.stringify(anthropicCallIds) !== JSON.stringify(knownCallIds)) throw new Error('Anthropic tool_result order mismatch: ' + JSON.stringify(anthropicCallIds))

  if (!supportsImages) {
    const allNodes: Array<Record<string, unknown>> = []
    for (const body of [responsesBody, chatBody, anthropicBody]) collect(body, allNodes)
    for (const node of allNodes) {
      if (node.type === 'image' || node.type === 'input_image' || node.type === 'image_url') throw new Error('image payload leaked on non-vision model')
    }
    for (const block of anthropicResults) {
      if (typeof block.content !== 'string') throw new Error('Anthropic non-vision tool_result content must be string')
    }
    return
  }

  const expectedGlobalB64: string[] = []
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    if (step.hasImage && !step.unavailable) expectedGlobalB64.push(b64('top', index))
    if (step.nestedImage) expectedGlobalB64.push(b64('nested', index))
  }
  const actualResponsesB64 = responseInput
    .flatMap(item => Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [])
    .filter(part => part.type === 'input_image')
    .map(part => String(part.image_url).replace(/^data:image\/png;base64,/, ''))
  const actualChatB64 = chatMessages
    .flatMap(item => Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [])
    .filter(part => part.type === 'image_url')
    .map(part => String((part.image_url as Record<string, unknown>).url).replace(/^data:image\/png;base64,/, ''))
  if (JSON.stringify(actualResponsesB64) !== JSON.stringify(expectedGlobalB64)) throw new Error('Responses image payload sequence mismatch')
  if (JSON.stringify(actualChatB64) !== JSON.stringify(expectedGlobalB64)) throw new Error('Chat image payload sequence mismatch')

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!
    if (!step.known) continue
    const callId = 'call_' + index
    const result = anthropicResults.find(block => block.tool_use_id === callId)!
    if (step.isError && result.is_error !== true) throw new Error('is_error flag lost')
    const expectedCallB64: string[] = []
    let expectedNotes = 0
    if (step.hasImage) {
      if (step.unavailable) expectedNotes += 1
      else expectedCallB64.push(b64('top', index))
    }
    if (step.nestedImage) expectedCallB64.push(b64('nested', index))

    if (expectedCallB64.length === 0) {
      if (typeof result.content !== 'string') throw new Error('unavailable-only/text-only tool_result content must stay string')
      if (expectedNotes === 0 && result.content !== `out-${index}-${step.text}`) throw new Error('text-only tool_result content changed')
      if (expectedNotes > 0 && !result.content.includes('could not be read')) throw new Error('missing unavailable explanation in string content')
      continue
    }
    if (!Array.isArray(result.content)) throw new Error('expected block-array tool_result content')
    const blocks = result.content as Array<Record<string, unknown>>
    if (blocks[0]?.type !== 'text' || typeof blocks[0].text !== 'string' || blocks[0].text === '') throw new Error('tool_result lacks leading non-empty text')
    const actualCallB64 = blocks.filter(block => block.type === 'image').map(block => String((block.source as Record<string, unknown>).data))
    const actualNotes = blocks.filter(block => block.type === 'text' && String(block.text).includes('could not be read')).length
    if (JSON.stringify(actualCallB64) !== JSON.stringify(expectedCallB64)) throw new Error('per-call image attribution mismatch for ' + callId)
    if (actualNotes !== expectedNotes) throw new Error('unavailable image note count mismatch for ' + callId)
  }
}

describe('PBT: RelayOne tool-result image forwarding invariants', () => {
  it('preserves tool output order, image attribution, and non-vision isolation across arbitrary tool batches', () => {
    assertProperty(scenarioArb, ([steps, supportsImages]) => checkScenario(steps, supportsImages), {
      numRuns: 160,
      seed: 0x236a11ce,
    })
  })
})
