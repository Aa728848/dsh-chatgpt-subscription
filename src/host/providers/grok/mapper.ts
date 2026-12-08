import { asString, isRecord, nonNegativeNumber } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import { LlmError, type GenerateOptions, type Message, type StreamChunk, type TokenUsage } from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  NO_RESOLVED_IMAGES,
  offloadOldestRequestImages,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  assertOpenAiCompatStreamComplete,
  buildOpenAiCompatMessages,
  classifyJsonOpenAiFailure,
  closeOpenAiCompatStream,
  createOpenAiCompatStreamBase,
  feedOpenAiCompatChunk,
  formatCompatTokenUsage,
  mapOpenAiCompatTools,
  processOpenAiCompatSseLine,
  type OpenAiCompatStreamStateBase,
} from '../_shared/openai-chat-compat-mapper.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import { defaultGrokSettings, type GrokSettings } from './token-store.ts'
import { GROK_MODEL_CATALOG, resolveGrokModel, type GrokModelEntry } from './model-catalog.ts'
import type { GrokCacheUsage } from './cache-stats.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const GROK_MAX_REQUEST_IMAGE_BYTES = 48 * 1024 * 1024

export function offloadOldestGrokRequestImages(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): GenerateOptions {
  return offloadOldestRequestImages(options, GROK_MAX_REQUEST_IMAGE_BYTES, images)
}

function replayAssistantReasoning(message: Message, model: string): string | null {
  const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  if (response?.provider !== PROVIDER_ID || response.model !== model) return null
  const parts: string[] = []
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'reasoning') continue
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.length === 0 ? null : parts.join('')
}

export function buildGrokChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: GrokSettings = defaultGrokSettings(),
  entries: readonly GrokModelEntry[] = GROK_MODEL_CATALOG,
): Record<string, unknown> {
  const entry = resolveGrokModel(entries, options.model)
  const messages = buildOpenAiCompatMessages(options, images, {
    supportsImages: entry.supportsImages,
    includeLeadingDeveloper: true,
    imageDetail: 'auto',
    toolResultImages: 'when-supported',
    keepEmptyUserText: true,
    includeInlineToolResults: true,
    alwaysArrayUserContent: true,
    replayReasoning: (message) => replayAssistantReasoning(message, options.model),
  })
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim()
    : settings.defaultReasoningEffort
  const effort = requested !== null && entry.reasoningEfforts.includes(requested as typeof entry.reasoningEfforts[number])
    ? requested
    : null
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(effort === null ? {} : { reasoning_effort: effort }),
    ...(options.tools !== undefined && options.tools.length > 0
      ? {
          tools: mapOpenAiCompatTools(options.tools, stripMetaSchema),
          ...(entry.supportsTools ? { tool_choice: 'auto', parallel_tool_calls: true } : {}),
        }
      : {}),
  }
}

export interface GrokParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export function parseGrokUsage(raw: unknown): GrokParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const promptDetails = isRecord(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {}
  const promptTokens = nonNegativeNumber(raw.prompt_tokens, nonNegativeNumber(raw.input_tokens, 0))
  const cacheReadTokens = nonNegativeNumber(promptDetails.cached_tokens, nonNegativeNumber(raw.cached_prompt_text_tokens, 0))
  const cacheWriteTokens = nonNegativeNumber(promptDetails.cache_write_tokens, 0)
  const completion = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : isRecord(raw.output_tokens_details) ? raw.output_tokens_details : {}
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: nonNegativeNumber(raw.completion_tokens, nonNegativeNumber(raw.output_tokens, 0)),
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: nonNegativeNumber(completion.reasoning_tokens, nonNegativeNumber(raw.reasoning_tokens, 0)),
  }
}

export interface GrokStreamState extends OpenAiCompatStreamStateBase {
  sessionId?: string
  model: string
  usage: GrokParsedUsage
}

const emptyUsage = (): GrokParsedUsage => ({
  promptTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
})

export function createGrokStreamState(input: { sessionId?: string; model: string }): GrokStreamState {
  return {
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    model: input.model,
    ...createOpenAiCompatStreamBase(),
    usage: emptyUsage(),
  }
}

export function feedGrokChatChunk(state: GrokStreamState, payload: unknown): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) {
    const message = asString(payload.error.message) ?? 'unknown upstream error'
    throw new LlmError(PROVIDER_NAME + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  return feedOpenAiCompatChunk(state, payload, {
    onUsage: (rawUsage, currentState) => {
      const usage = parseGrokUsage(rawUsage)
      if (usage !== undefined) {
        currentState.sawUsage = true
        currentState.usage = usage
      }
    },
    closeCurrentOnEveryToolDelta: true,
    emitEmptyToolDelta: true,
    ignoreLiteralNullFinish: true,
  })
}

function replayState(state: GrokStreamState): { response: unknown; blocks: unknown[] } | undefined {
  if (!state.blocks.some((block) => block.type === 'reasoning')) return undefined
  return {
    response: { provider: PROVIDER_ID, model: state.model, form: 'full' },
    blocks: state.blocks.map((block) => (block.type === 'reasoning' ? {} : null)),
  }
}

export function streamGrokTokenUsage(state: GrokStreamState): TokenUsage {
  const { inputTokens, outputTokens, cacheReadTokens, reasoningTokens } = state.usage
  return formatCompatTokenUsage({ inputTokens, outputTokens, cacheReadTokens, reasoningTokens })
}

export function closeGrokStream(state: GrokStreamState): StreamChunk[] {
  return closeOpenAiCompatStream(state, {
    tokenUsage: streamGrokTokenUsage,
    includeFunctionCall: true,
    replayState,
  })
}

export function processGrokStreamLine(line: string, state: GrokStreamState): StreamChunk[] {
  return processOpenAiCompatSseLine(line, state, closeGrokStream, feedGrokChatChunk)
}

export function assertGrokStreamComplete(state: GrokStreamState): void {
  assertOpenAiCompatStreamComplete(state, PROVIDER_NAME + ' stream ended before its terminal event', 'TRANSPORT')
}

export function readGrokCacheUsage(state: GrokStreamState): GrokCacheUsage | undefined {
  if (!state.sawUsage) return undefined
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = state.usage
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }
}

export function classifyGrokFailure(status: number, detail: string): LlmError {
  return classifyJsonOpenAiFailure(PROVIDER_NAME, status, detail, { fallbackOnEmptyDetail: true })
}
