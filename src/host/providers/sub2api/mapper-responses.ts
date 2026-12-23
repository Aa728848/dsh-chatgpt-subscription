import type { GenerateOptions, Message } from '../../common/llm-compat.ts'
import { gatewayGptId, gatewayReasoning } from '../_shared/gateway-responses.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { audioInputParts, createAudioWireState, NO_RESOLVED_AUDIO, type AudioWireState, type ResolvedRequestAudios } from '../../common/audio-request.ts'
import { appendGptEngineeringGuidance } from '../../common/gpt-engineering-guidance.ts'
import {
  relayOneArgsText,
  relayOneImageParts,
  relayOneInstructionText,
  relayOneLeadingInstructionEndIndex,
  relayOneReplayOutputItems,
  relayOneSystemText,
  relayOneTextOf,
  relayOneToolResult,
  relayOneToolResultImages,
} from '../relayone/mapper-shared.ts'
import { isSub2ApiPromptCacheKeyModel, sub2ApiEffectiveReasoningEffort, type Sub2ApiModelEntry } from './model-catalog.ts'
import { PERSISTENT_REASONING_EFFORT } from '../../../shared/persistent-mode.ts'
import type { Sub2ApiSettings } from './token-store.ts'
import { latestSub2ApiCompaction } from './remote-compaction.ts'

const SUB2API_GPT_TOOL_BATCH_GUIDANCE = 'After a batch of related tool results gives you a meaningful finding or completes a stage, send one short, user-visible assistant text update before the next batch of tool calls, then continue working in the same turn. Say what the results established, not just what you intend to do. Put the update in assistant text, not hidden reasoning or a tool argument. Skip routine batches with nothing new to report, and do not repeat an update already delivered through progress_update. Leave the full recap for the final answer.'

function gptGuidance(base: string, options: GenerateOptions, entry: Sub2ApiModelEntry): string {
  if (!/^gpt-/i.test(entry.id) || !options.tools?.length) return base
  return appendGptEngineeringGuidance(base, options.tools) + '\n\n' + SUB2API_GPT_TOOL_BATCH_GUIDANCE
}

function gptSystemText(options: GenerateOptions, entry: Sub2ApiModelEntry): string {
  return gptGuidance(relayOneSystemText(options), options, entry)
}

function usesCacheableDeveloperPrefix(id: string): boolean {
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(gatewayGptId(id))
  const major = Number(version?.[1])
  return major > 6 || (major === 6 && Number(version?.[2] ?? 0) >= 2)
}

function responsesInstructions(options: GenerateOptions, entry: Sub2ApiModelEntry): { base: string; current: string; leadingEnd: number; developerInInstructions: boolean } {
  const leadingEnd = relayOneLeadingInstructionEndIndex(options.messages)
  if (!usesCacheableDeveloperPrefix(entry.id)) {
    return { base: '', current: gptSystemText(options, entry), leadingEnd, developerInInstructions: false }
  }
  const base = [options.system?.trim() ?? '']
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = relayOneInstructionText(options.messages[index]!)
    if (text !== '') base.push(text)
  }
  const current: string[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'developer') continue
    const text = relayOneInstructionText(message)
    if (text !== '') current.push(text)
  }
  return {
    base: gptGuidance(base.filter(Boolean).join('\n\n'), options, entry),
    current: current.join('\n\n'),
    leadingEnd,
    developerInInstructions: true,
  }
}

function responseContent(message: Message, images: ResolvedRequestImages, accepted: boolean, audio: AudioWireState): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = []
  const textType = message.role === 'assistant' ? 'output_text' : 'input_text'
  const text = message.content.filter(block => block.type === 'text' || (block.type === 'reasoning' && message.role !== 'assistant'))
    .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '').join('')
  if (text !== '') parts.push({ type: textType, text })
  for (const image of relayOneImageParts(message.content, images, accepted)) {
    if ('unavailable' in image) parts.push({ type: 'input_text', text: image.unavailable })
    else parts.push({ type: 'input_image', image_url: 'data:' + image.mediaType + ';base64,' + image.data })
  }
  if (message.role === 'user') {
    for (const block of message.content) {
      if (block.type === 'audio') parts.push(...audioInputParts(block as unknown as Record<string, unknown>, audio))
    }
  }
  return parts
}

/** Native Responses request with an optional encrypted checkpoint from this key. */
export function buildSub2ApiResponsesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Sub2ApiModelEntry,
  settings: Sub2ApiSettings,
  compactionScope?: string,
  sessionKey?: string,
  audio: ResolvedRequestAudios = NO_RESOLVED_AUDIO,
): Record<string, unknown> {
  const input: Record<string, unknown>[] = []
  const audioState = createAudioWireState(entry.supportsAudio === true, audio)
  const knownCalls = new Set<string>()
  const nativeCompaction = compactionScope === undefined
    ? null : latestSub2ApiCompaction(options.messages, entry.id, compactionScope)
  // Function outputs carry text only; append one user turn of tool images after each run.
  const pendingToolImages: Record<string, unknown>[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    input.push({ role: 'user', content: pendingToolImages.splice(0) })
  }
  const { base, current, leadingEnd, developerInInstructions } = responsesInstructions(options, entry)
  if (base !== '') input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: base }] })
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (nativeCompaction !== null && index < nativeCompaction.index && message.role !== 'developer') continue
    if (message.role === 'developer' && developerInInstructions) continue
    if (message.role === 'system' || message.role === 'developer') {
      flushToolImages()
      const text = relayOneInstructionText(message)
      if (text !== '') input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
      continue
    }
    const toolResult = relayOneToolResult(message)
    if (toolResult === undefined) flushToolImages()
    if (toolResult !== undefined) {
      const callId = String(toolResult.toolCallId)
      const output = relayOneTextOf(toolResult.content)
      if (knownCalls.has(callId)) input.push({ type: 'function_call_output', call_id: callId, output })
      else input.push({ role: 'user', content: [{ type: 'input_text', text: 'Tool result for unavailable call ' + callId + ':\n' + output }] })
      for (const image of relayOneToolResultImages(toolResult.content, images)) {
        if ('unavailable' in image) pendingToolImages.push({ type: 'input_text', text: image.unavailable })
        else pendingToolImages.push({ type: 'input_image', image_url: 'data:' + image.mediaType + ';base64,' + image.data })
      }
      continue
    }
    const replay = message.role === 'assistant'
      ? relayOneReplayOutputItems(message, { provider: 'sub2api', model: options.model })?.filter(item => item.type !== 'compaction'
        || (nativeCompaction !== null && index === nativeCompaction.index)) ?? null
      : null
    const content = responseContent(message, images, message.role !== 'assistant', audioState)
    const hasReplayText = replay?.some(item => item.type === 'message' && Array.isArray(item.content) && item.content.some(part => {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) return false
      const value = part as Record<string, unknown>
      const text = value.type === 'output_text' ? value.text : value.type === 'refusal' ? value.refusal : undefined
      return typeof text === 'string' && text.trim() !== ''
    }))
    if (replay !== null) {
      const firstCall = replay.findIndex(item => item.type === 'function_call')
      if (!hasReplayText && content.length > 0) {
        replay.splice(firstCall === -1 ? replay.length : firstCall, 0, { role: 'assistant', content })
      }
      input.push(...replay)
      for (const item of replay) if (item.type === 'function_call' && typeof item.call_id === 'string') knownCalls.add(item.call_id)
    } else if (content.length > 0) input.push({ role: message.role, content })
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        const callId = String(block.id)
        if (knownCalls.has(callId)) continue
        knownCalls.add(callId)
        input.push({ type: 'function_call', call_id: callId, name: block.name, arguments: relayOneArgsText(block.arguments) })
      }
    }
  }
  flushToolImages()
  const tools = (options.tools ?? []).map(tool => ({
    type: 'function', name: tool.name, description: tool.description, strict: false,
    parameters: stripMetaSchema(tool.parameters),
  }))
  const requestedEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim() : sub2ApiEffectiveReasoningEffort(entry, settings)
  const explicitEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
  const effort = requestedEffort === PERSISTENT_REASONING_EFFORT ? undefined
    : requestedEffort !== null && requestedEffort !== undefined && requestedEffort !== 'none'
      && (explicitEffort || entry.reasoningEfforts.includes(requestedEffort)) ? requestedEffort : undefined
  return {
    model: options.model,
    stream: true,
    ...(current === '' ? {} : { instructions: current }),
    input,
    ...(tools.length > 0 ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens }),
    ...gatewayReasoning(options, effort),
    ...(sessionKey === undefined || !isSub2ApiPromptCacheKeyModel(entry.id) ? {} : { prompt_cache_key: sessionKey }),
    store: false,
  }
}
