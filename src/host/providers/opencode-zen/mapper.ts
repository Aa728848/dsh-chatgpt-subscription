import { LlmError, type ContentBlock, type GenerateOptions, type StreamChunk, type TokenUsage } from '../../common/llm-compat.ts'
import { safeJsonParse } from '../../common/json-utils.ts'
import { appendImageRejectionGuidance } from '../../common/image-input-guidance.ts'
import { offloadOldestRequestImages, type ResolvedRequestImages } from '../../common/request-images.ts'
import { isOpenCodeZenReasoningEffort } from '../../../shared/opencode-zen-contracts.ts'
import {
  assertSharedOpenCodeStreamComplete,
  buildSharedOpenCodeChatRequest,
  closeSharedOpenCodeStream,
  createBaseOpenCodeStreamState,
  feedSharedOpenCodeChatPayload,
  isRecord,
  numberValue,
  openCodeImageParts,
  processSharedOpenCodeStreamLine,
  stringValue,
  type OpenCodeBaseChatStreamState,
  type OpenCodeChatConfig,
} from '../_shared/opencode-chat-mapper.ts'
import { OPENCODE_ZEN_MAX_REQUEST_IMAGE_BYTES } from './types.ts'
import type { OpenCodeZenModelEntry } from './model-catalog.ts'
import type { OpenCodeZenSettings } from './token-store.ts'

export { isRecord, stringValue, numberValue }

/**
 * Zen reports failures in its own envelope ({"type":"error","error":{"type","message"}}),
 * which is not the OpenAI one; keeping the whole body would put a JSON blob in the card.
 */
export function openCodeZenErrorDetail(raw: string): string {
  const body = safeJsonParse(raw)
  if (isRecord(body) && isRecord(body.error)) {
    const message = stringValue(body.error.message)
    const type = stringValue(body.error.type)
    if (message !== undefined && message !== '') return type === undefined ? message : type + ': ' + message
  }
  return raw.slice(0, 600)
}

import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'

export function classifyOpenCodeZenFailure(status: number, detail: string): LlmError {
  const text = openCodeZenErrorDetail(detail)
  if (isHttpContextOverflow(status, text)) return new LlmError('OpenCode Zen context limit exceeded: ' + text, CONTEXT_OVERFLOW_CODE)
  if (status === 401 || status === 403) return new LlmError('OpenCode Zen rejected the credential: ' + text, 'INVALID_CREDENTIAL')
  if (status === 429) return new LlmError('OpenCode Zen is rate limiting this account: ' + text, 'RATE_LIMIT')
  if (status === 404) return new LlmError('OpenCode Zen has no such model or endpoint: ' + text, 'NOT_FOUND')
  if (status >= 500) return new LlmError('OpenCode Zen upstream failed: ' + text, 'SERVER')
  return new LlmError(appendImageRejectionGuidance('OpenCode Zen refused the request: ' + text, status, text), 'PROVIDER_ERROR')
}

export function imageParts(
  content: readonly ContentBlock[],
  images: ResolvedRequestImages,
  accepted: boolean,
): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  return openCodeImageParts(content, images, accepted, 'OpenCode Zen')
}

export type OpenCodeZenStreamState = OpenCodeBaseChatStreamState

const ZEN_CHAT_CONFIG: OpenCodeChatConfig<OpenCodeZenStreamState> = {
  providerId: 'opencode-zen',
  brandLabel: 'OpenCode Zen',
  isValidReasoningEffort: isOpenCodeZenReasoningEffort,
  formatInBandError: payload => openCodeZenErrorDetail(JSON.stringify(payload)),
  parseUsage: (raw: unknown): TokenUsage | null => {
    if (!isRecord(raw)) return null
    const prompt = numberValue(raw.prompt_tokens) ?? 0
    const output = numberValue(raw.completion_tokens) ?? 0
    const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
    const cached = numberValue(details.cached_tokens)
    const reasoning = numberValue(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : undefined)
    return {
      inputTokens: Math.max(0, prompt - (cached ?? 0)),
      outputTokens: output,
      ...(cached === undefined ? {} : { cacheReadTokens: cached }),
      ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, output) }),
    }
  },
}

export function offloadOldestOpenCodeZenRequestImages(options: GenerateOptions, images: ResolvedRequestImages): GenerateOptions {
  return offloadOldestRequestImages(options, OPENCODE_ZEN_MAX_REQUEST_IMAGE_BYTES, images)
}
export function buildOpenCodeZenChatRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeZenModelEntry, settings: OpenCodeZenSettings): Record<string, unknown> {
  return buildSharedOpenCodeChatRequest(options, images, entry, settings.defaultReasoningEffort, ZEN_CHAT_CONFIG)
}
export function createOpenCodeZenStreamState(): OpenCodeZenStreamState { return createBaseOpenCodeStreamState() }
export function feedOpenCodeZenChatPayload(state: OpenCodeZenStreamState, payload: unknown): StreamChunk[] { return feedSharedOpenCodeChatPayload(state, payload, ZEN_CHAT_CONFIG) }
export function closeOpenCodeZenStream(state: OpenCodeZenStreamState): StreamChunk[] { return closeSharedOpenCodeStream(state, ZEN_CHAT_CONFIG) }
export function processOpenCodeZenStreamLine(line: string, state: OpenCodeZenStreamState): StreamChunk[] { return processSharedOpenCodeStreamLine(line, state, ZEN_CHAT_CONFIG) }
export function assertOpenCodeZenStreamComplete(state: OpenCodeZenStreamState): void { assertSharedOpenCodeStreamComplete(state, 'OpenCode Zen') }

export function readOpenCodeZenCacheUsage(state: OpenCodeZenStreamState): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number } | undefined {
  if (state.usage === null) return undefined
  return {
    inputTokens: state.usage.inputTokens,
    outputTokens: state.usage.outputTokens,
    cacheReadTokens: state.usage.cacheReadTokens ?? 0,
    cacheWriteTokens: state.usage.cacheWriteTokens ?? 0,
    reasoningTokens: state.usage.reasoningTokens ?? 0,
  }
}
