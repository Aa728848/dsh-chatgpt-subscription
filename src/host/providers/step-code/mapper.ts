import { asString, isRecord, nonNegativeNumber } from '../../common/json-utils.ts'
import {
  CHAT_COMPLETIONS_PATH,
  MODEL_DEFAULTS,
  PROVIDER_NAME,
  STEP_CODE_EFFORTS,
  convergeStepCodeEffort,
} from './types.ts'
import type { StepCodeModelEntry } from './model-catalog.ts'
import {
  STEP_CODE_CACHE_READ_FIELD_ORDER,
  STEP_CODE_CACHE_WRITE_NOTE,
  STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH,
  type StepCodeReasoningEffort,
} from '../../../shared/step-code-contracts.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow, isHttpContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  type GenerateOptions,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  MAX_REQUEST_IMAGE_BYTES as SHARED_IMAGE_BUDGET,
  NO_RESOLVED_IMAGES,
  attachmentLabel,
  offloadOldestRequestImages as offloadOldestImagesWithinBudget,
  resolveRequestImages,
  unavailableImageText,
  type AttachmentImageReader,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  assertOpenAiCompatStreamComplete,
  buildOpenAiCompatMessages,
  closeOpenAiCompatStream,
  createOpenAiCompatStreamBase,
  feedOpenAiCompatChunk,
  formatCompatTokenUsage,
  mapOpenAiCompatTools,
  processOpenAiCompatSseLine,
  type OpenAiCompatStreamStateBase,
} from '../_shared/openai-chat-compat-mapper.ts'

export { CHAT_COMPLETIONS_PATH, STEP_CODE_EFFORTS, STEP_CODE_CACHE_WRITE_NOTE }
export { STEP_CODE_CACHE_READ_FIELD_ORDER, STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH }
export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImage, ResolvedRequestImages, StepCodeReasoningEffort }
export type { StepCodeReasoningEffort as StepCodeEffort }

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function numberAtPath(source: Record<string, unknown>, path: string): number | undefined {
  let cursor: unknown = source
  for (const key of path.split('.')) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[key]
  }
  return optionalNumber(cursor)
}

/** Price of one million tokens on every Step model: zero on the subscription catalog. */
export const STEP_CODE_PRICE_PER_MILLION_TOKENS = MODEL_DEFAULTS.cost.input

/** Defensive base64 image budget per request (12 MB) matching sibling OpenAI-shaped routes. */
export const STEP_CODE_MAX_REQUEST_IMAGE_BYTES = 12 * 1024 * 1024

/** Shared conservative image budget re-exported for callers preferring the plugin ceiling. */
export const STEP_CODE_SHARED_IMAGE_BUDGET = SHARED_IMAGE_BUDGET

/** Replace the oldest inline images with placeholders once a request exceeds {@link STEP_CODE_MAX_REQUEST_IMAGE_BYTES}. */
export function offloadOldestStepCodeRequestImages(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): GenerateOptions {
  return offloadOldestImagesWithinBudget(options, STEP_CODE_MAX_REQUEST_IMAGE_BYTES, images)
}

function visionRefusalText(block: Record<string, unknown>, supportsImages: boolean): string {
  if (!supportsImages) {
    const label = attachmentLabel(block)
    const subject = label ? label : 'the attached image'
    return `[image omitted: ${subject} — the selected Step model does not declare image input (enable_vision_input).]`
  }
  return unavailableImageText(block)
}

/** Snap the requested reasoning effort onto the model's declared ladder, or omit when unavailable. */
export function resolveStepCodeReasoningEffort(
  requested: unknown,
  ladder: readonly string[],
): StepCodeReasoningEffort | undefined {
  if (typeof requested !== 'string') return undefined
  const effort = requested.trim()
  if (effort === '') return undefined
  return convergeStepCodeEffort(effort, ladder) ?? undefined
}

/** Optional `prompt_cache_key`, gated off by default because Step prefix caching is automatic. */
export function stepCodePromptCacheKey(
  options: GenerateOptions,
  request: StepCodeRequestOptions,
): string | undefined {
  if (request.cacheRequestParams !== true) return undefined
  return clampStepCodePromptCacheKey(options.sessionId)
}

/** Clamp a session id to {@link STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH} Unicode code points without splitting surrogate pairs. */
export function clampStepCodePromptCacheKey(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined
  const trimmed = sessionId.trim()
  if (trimmed === '') return undefined
  const codePoints = Array.from(trimmed)
  if (codePoints.length <= STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH) return trimmed
  return codePoints.slice(0, STEP_CODE_PROMPT_CACHE_KEY_MAX_LENGTH).join('')
}

export interface StepCodeRequestOptions {
  supportsImages?: boolean
  /** Endpoint-declared output cap; omitted on the wire when absent so context window is never mistaken for `max_tokens`. */
  maxOutputTokens?: number
  /** Efforts declared by the model (`reasoning_effort_support_list`). */
  reasoningEfforts?: readonly string[]
  /** Whether to opt in to sending `prompt_cache_key` (off by default). */
  cacheRequestParams?: boolean
}

export const DEFAULT_STEP_CODE_REQUEST_OPTIONS: StepCodeRequestOptions = {
  supportsImages: false,
  cacheRequestParams: false,
}

/** Copy wire knobs from a catalog entry with optional per-request overrides. */
export function stepCodeRequestOptionsFor(
  entry: StepCodeModelEntry | undefined,
  overrides: { cacheRequestParams?: boolean; maxOutputTokens?: number } = {},
): StepCodeRequestOptions {
  const base: StepCodeRequestOptions = entry === undefined
    ? { supportsImages: false, reasoningEfforts: [] }
    : {
        supportsImages: entry.supportsImages,
        ...(entry.maxOutputTokens === undefined ? {} : { maxOutputTokens: entry.maxOutputTokens }),
        reasoningEfforts: entry.reasoningEfforts,
      }
  return {
    ...base,
    ...(overrides.maxOutputTokens === undefined ? {} : { maxOutputTokens: overrides.maxOutputTokens }),
    ...(overrides.cacheRequestParams === undefined ? {} : { cacheRequestParams: overrides.cacheRequestParams }),
  }
}

/** Build one `{base}/v1/chat/completions` request body. */
export function buildChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  request: StepCodeRequestOptions = DEFAULT_STEP_CODE_REQUEST_OPTIONS,
): Record<string, unknown> {
  const supportsImages = request.supportsImages === true
  const messages = buildOpenAiCompatMessages(options, images, {
    supportsImages,
    imageFallbackText: visionRefusalText,
    toolResultImages: 'when-supported',
    fallbackEmptyToolCallId: true,
  })
  const effort = resolveStepCodeReasoningEffort(options.reasoningEffort, request.reasoningEfforts ?? [])
  const cacheKey = stepCodePromptCacheKey(options, request)
  const maxTokens = options.maxTokens ?? request.maxOutputTokens

  return {
    model: options.model,
    messages,
    stream: true,
    // Terminal usage frame is the only place Step reports cache read counters.
    stream_options: { include_usage: true },
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.tools && options.tools.length > 0
      ? {
          tools: mapOpenAiCompatTools(options.tools, stripMetaSchema),
          tool_choice: 'auto',
        }
      : {}),
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(cacheKey === undefined ? {} : { prompt_cache_key: cacheKey }),
  }
}

export interface StepCodeParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** Cache reads for one usage frame, walking {@link STEP_CODE_CACHE_READ_FIELD_ORDER}. */
export function readCacheReadTokens(usage: Record<string, unknown>): number {
  for (const path of STEP_CODE_CACHE_READ_FIELD_ORDER) {
    const value = numberAtPath(usage, path)
    if (value !== undefined) return value
  }
  return 0
}

/** Normalize one `usage` object into disjoint DSH token counters. */
export function parseStepCodeUsage(raw: unknown): StepCodeParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const promptTokens = nonNegativeNumber(raw.prompt_tokens, 0)
  const cacheRead = readCacheReadTokens(raw)
  const cacheWrite = optionalNumber(details?.cache_write_tokens) ?? 0
  const outputDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheRead - cacheWrite),
    outputTokens: nonNegativeNumber(raw.completion_tokens, 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: nonNegativeNumber(outputDetails?.reasoning_tokens, 0),
  }
}

export interface StepCodeStreamState extends OpenAiCompatStreamStateBase {
  hasContent: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export function createStreamState(): StepCodeStreamState {
  return {
    ...createOpenAiCompatStreamBase(),
    hasContent: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  }
}

function recordStepUsage(rawUsage: unknown, state: StepCodeStreamState): void {
  const usage = parseStepCodeUsage(rawUsage)
  if (usage === undefined) return
  state.sawUsage = true
  state.inputTokens = usage.inputTokens
  state.cacheReadTokens = usage.cacheReadTokens
  state.cacheWriteTokens = usage.cacheWriteTokens
  state.outputTokens = usage.outputTokens
  state.reasoningTokens = usage.reasoningTokens
}

/** Feed one SSE line from `{base}/v1/chat/completions`. */
export function processStreamLine(line: string, state: StepCodeStreamState): StreamChunk[] {
  return processOpenAiCompatSseLine(line, state, closeStream, (currentState, payload) => {
    if (!isRecord(payload)) return []
    const errorPayload = isRecord(payload.error) ? payload.error : undefined
    if (errorPayload !== undefined) {
      throw new LlmError(
        `${PROVIDER_NAME} stream error: ${asString(errorPayload.message) ?? 'unknown error'}`,
        isContextOverflow(errorPayload) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
      )
    }
    return feedOpenAiCompatChunk(currentState, payload, {
      onUsage: recordStepUsage,
      splitToolCallOnDifferentId: true,
    })
  })
}

export function streamTokenUsage(state: StepCodeStreamState): TokenUsage {
  return formatCompatTokenUsage(state)
}

/** Flush every open block, then emit `usage` and terminal `finish` (idempotent). */
export function closeStream(state: StepCodeStreamState): StreamChunk[] {
  return closeOpenAiCompatStream(state, {
    tokenUsage: streamTokenUsage,
    includeFunctionCall: true,
  })
}

/** Reject a stream that closed without either `finish_reason` or `[DONE]`. */
export function assertStreamComplete(state: StepCodeStreamState): void {
  assertOpenAiCompatStreamComplete(state, `${PROVIDER_NAME} stream ended before its terminal event`, 'PROVIDER_ERROR')
}

const MAX_FAILURE_DETAIL_LENGTH = 600

/** Classify one non-2xx response into the shared harness error vocabulary. */
export function classifyStepCodeFailure(status: number, detail: string): LlmError {
  const trimmed = detail.trim().slice(0, MAX_FAILURE_DETAIL_LENGTH)
  const suffix = trimmed === '' ? '' : `: ${trimmed}`

  if (status === 401 || status === 403) {
    return new LlmError(
      `${PROVIDER_NAME} rejected the credential (${status}). Sign the account in again.${suffix}`,
      'AUTH',
      { status },
    )
  }
  if (status === 429) {
    return new LlmError(`${PROVIDER_NAME} rate limit or plan limit (${status}).${suffix}`, 'RATE_LIMIT', { status })
  }
  if (isHttpContextOverflow(status, detail)) {
    return new LlmError(
      `${PROVIDER_NAME} says the conversation no longer fits the model window.${suffix}`,
      CONTEXT_OVERFLOW_CODE,
      { status },
    )
  }
  if (status === 404) {
    return new LlmError(
      `${PROVIDER_NAME} does not know this model or route (${status}).${suffix}`,
      'NOT_FOUND',
      { status },
    )
  }
  if (status >= 500) {
    return new LlmError(`${PROVIDER_NAME} upstream error (${status}).${suffix}`, 'SERVER', { status })
  }
  return new LlmError(`${PROVIDER_NAME} request failed (${status}).${suffix}`, 'PROVIDER_ERROR', { status })
}
