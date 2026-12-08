import { createHash } from 'node:crypto'
import { asString, isRecord, nonNegativeNumber, stripNul } from '../../common/json-utils.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import { LlmError, type GenerateOptions, type StreamChunk, type TokenUsage } from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { chatReasoningReplayText, REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import { t } from '../../common/i18n/index.ts'
import {
  NO_RESOLVED_IMAGES,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  appendCompatTextDelta,
  assertOpenAiCompatStreamComplete,
  buildOpenAiCompatMessages,
  classifyJsonOpenAiFailure,
  closeOpenAiCompatStream,
  createOpenAiCompatStreamBase,
  extractCompatContentText,
  feedOpenAiCompatChunk,
  formatCompatTokenUsage,
  mapOpenAiCompatTools,
  processOpenAiCompatSseLine,
  type OpenAiCompatStreamStateBase,
} from '../_shared/openai-chat-compat-mapper.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }

const CONCURRENCY_LIMIT_CODE = 'TM.00001041'
const CHAT_ID_RE = /^[0-9a-f]{32}$/

function isConcurrencyLimit(detail: string): boolean {
  return detail.includes(CONCURRENCY_LIMIT_CODE) || detail.includes('并发会话数已达上限')
}

function concurrencyLimitError(): LlmError {
  return new LlmError(t('sc.concurrencyLimit', { provider: PROVIDER_NAME }), 'RATE_LIMIT', { providerRetryAfterMs: 15_000 })
}

export function codeartsSessionId(chatId: string): string {
  return createHash('sha256').update('codearts-session:' + chatId).digest('hex').slice(0, 32)
}

export function deriveCodeartsChatId(options: GenerateOptions): string {
  // Seed examples are identical across conversations; anchoring on one would share chat_id/cache keys.
  const firstUser = options.messages.find(
    (message) => message.role === 'user'
      && (message.source as { kind?: string } | undefined)?.kind !== REASONING_SEED_SOURCE_KIND,
  )
  const anchor = firstUser === undefined ? '' : extractCompatContentText(firstUser.content)
  const tools = options.tools !== undefined && options.tools.length > 0 ? '\u0000tools' : ''
  const session = typeof options.sessionId === 'string' && options.sessionId.trim() !== '' ? options.sessionId.trim() : ''
  if (anchor === '' && session !== '' && CHAT_ID_RE.test(session)) return session
  const scope = session === '' ? '' : '\u0000session:' + session
  return createHash('sha256').update('user\u0000' + anchor + tools + scope).digest('hex').slice(0, 32)
}

export interface CodeartsRequestBuild {
  body: Record<string, unknown>
  chatId: string
  sessionId: string
  /** Present when the prompt alone cannot fit; the adapter must fail without sending. */
  error?: string
}

export function buildCodeartsChatRequest(
  options: GenerateOptions,
  model: { id: string; contextWindow: number; maxOutputTokens: number; supportsImages: boolean },
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): CodeartsRequestBuild {
  const messages = buildOpenAiCompatMessages(options, images, {
    supportsImages: model.supportsImages,
    includeLeadingDeveloper: true,
    toolResultImages: 'none',
    keepEmptyUserText: true,
    includeInlineToolResults: true,
    globalToolCallCounter: true,
    // Replays seed concise-thinking examples and exact same-provider/same-model reasoning only.
    replayReasoning: (message) => chatReasoningReplayText(message, PROVIDER_ID, model.id),
  })
  const requestedEffort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined
  const body: Record<string, unknown> = {
    model: model.id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(requestedEffort === undefined ? {} : { reasoning_effort: requestedEffort }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.tools !== undefined && options.tools.length > 0
      ? {
          tools: mapOpenAiCompatTools(options.tools, stripMetaSchema),
          tool_choice: 'auto',
          parallel_tool_calls: true,
        }
      : {}),
  }
  const chatId = deriveCodeartsChatId(options)
  body.chat_id = chatId
  body.prompt_cache_key = chatId
  body.tool_stream = true
  if (options.maxTokens !== undefined) body.max_tokens = Math.min(options.maxTokens, model.maxOutputTokens)
  return { body, chatId, sessionId: codeartsSessionId(chatId) }
}

export interface CodeartsParsedUsage {
  promptTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}

export function parseCodeartsUsage(raw: unknown): CodeartsParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const promptTokens = nonNegativeNumber(raw.prompt_tokens, 0)
  const cacheReadTokens = nonNegativeNumber(details.cached_tokens, 0)
  const completionDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  return {
    promptTokens,
    cacheReadTokens,
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: nonNegativeNumber(raw.completion_tokens, 0),
    reasoningTokens: nonNegativeNumber(completionDetails ? completionDetails.reasoning_tokens : raw.reasoning_tokens, 0),
  }
}

export interface CodeartsStreamState extends OpenAiCompatStreamStateBase {
  model: string
  usage: CodeartsParsedUsage
  lastLegacyText: string
}

const emptyUsage = (): CodeartsParsedUsage => ({
  promptTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  reasoningTokens: 0,
})

export function createCodeartsStreamState(model: string): CodeartsStreamState {
  return {
    model,
    ...createOpenAiCompatStreamBase(),
    usage: emptyUsage(),
    lastLegacyText: '',
  }
}

export function feedCodeartsPayload(state: CodeartsStreamState, payload: unknown): StreamChunk[] {
  if (state.finished || !isRecord(payload)) return []
  if (isRecord(payload.error)) {
    const message = asString(payload.error.message) ?? 'unknown upstream error'
    if (isConcurrencyLimit(message)) throw concurrencyLimitError()
    throw new LlmError(PROVIDER_NAME + ' stream error: ' + message, isContextOverflow(payload.error) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  const errorCode = asString(payload.error_code)
  if (errorCode !== undefined && errorCode !== '' && errorCode !== '0') {
    const detail = errorCode + ': ' + (asString(payload.error_msg) ?? 'upstream error')
    if (isConcurrencyLimit(detail)) throw concurrencyLimitError()
    throw new LlmError(PROVIDER_NAME + ': ' + detail, isContextOverflow(detail) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR')
  }
  if (Array.isArray(payload.choices)) {
    return feedOpenAiCompatChunk(state, payload, {
      onUsage: (rawUsage, currentState) => {
        const usage = parseCodeartsUsage(rawUsage)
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
  const out: StreamChunk[] = []
  const delta = isRecord(payload.delta) ? asString(payload.delta.content) : undefined
  if (delta !== undefined && delta !== '') out.push(...appendCompatTextDelta(state, 'text', stripNul(delta)))
  const cumulative = asString(payload.text)
  if (cumulative !== undefined && cumulative !== '[DONE]') {
    if (cumulative.length > state.lastLegacyText.length && cumulative.startsWith(state.lastLegacyText)) {
      out.push(...appendCompatTextDelta(state, 'text', stripNul(cumulative.slice(state.lastLegacyText.length))))
    }
    state.lastLegacyText = cumulative
  }
  return out
}

export function codeartsTokenUsage(state: CodeartsStreamState): TokenUsage {
  return formatCompatTokenUsage(state.usage)
}

export function closeCodeartsStream(state: CodeartsStreamState): StreamChunk[] {
  return closeOpenAiCompatStream(state, {
    tokenUsage: codeartsTokenUsage,
    includeFunctionCall: true,
  })
}

export function processCodeartsStreamLine(line: string, state: CodeartsStreamState): StreamChunk[] {
  return processOpenAiCompatSseLine(line, state, closeCodeartsStream, feedCodeartsPayload)
}

export function assertCodeartsStreamComplete(state: CodeartsStreamState): void {
  assertOpenAiCompatStreamComplete(state, PROVIDER_NAME + ' stream ended before its terminal event', 'TRANSPORT')
}

export function classifyCodeartsFailure(status: number, detail: string): LlmError {
  if (isConcurrencyLimit(detail)) return concurrencyLimitError()
  return classifyJsonOpenAiFailure(PROVIDER_NAME, status, detail, { map402ToQuotaExceeded: true })
}
