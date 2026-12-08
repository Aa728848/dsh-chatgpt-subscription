import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as CompatContentBlock, GenerateOptions, Message } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { ReasoningKeyDialect } from '../../common/reasoning-dialect.ts'
import {
  GATEWAY_NO_ANSWER_PHRASE,
  buildGatewayChatBody,
  classifyCommonGatewayErrorCode,
  flattenReasoningText,
  formatToolRemovalNotice,
  mapFinishReason,
  mapUsage,
  normalizeObjectOneOfToolParameters,
  parseServerSentEvents,
  quotedToolList,
  readGatewayReasoning,
  serializeGatewayMessages,
  toolChangeNames,
  translateGatewayStream,
  type GatewayWireBody,
  type GatewayWireMessage,
} from '../_shared/gateway-chat-mapper.ts'
import { isRecord } from './client.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export { mapFinishReason, mapUsage, parseServerSentEvents }

const openDesignReasoningDialect = new ReasoningKeyDialect()

/** The sentence a no-content finish carries, shared with the sibling lines. */
export const NO_ANSWER_PHRASE = GATEWAY_NO_ANSWER_PHRASE

/** One OpenAI wire message. */
export type OpenDesignWireMessage = GatewayWireMessage

/** One request body, as sent to the gateway. */
export type OpenDesignWireBody = GatewayWireBody

/**
 * Reasoning the same line and model produced in an earlier turn, or an empty
 * string. A model switch must not replay the previous model's trace as its own.
 */
function replayableReasoning(
  message: Message,
  content: readonly CompatContentBlock[],
  model: string | undefined,
): string {
  if (model === undefined) return ''
  const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  if (response?.provider !== PROVIDER_ID || response.model !== model) return ''
  return flattenReasoningText(content)
}

/** Announce newly added tools in history so top-level `tools` stays stable for prefix cache. */
function additionNotice(names: readonly string[]): string {
  const list = quotedToolList(names)
  return names.length === 1
    ? '[' + list + ' is now available. Call it when it helps with the task.]'
    : '[' + list + ' are now available. Call them when they help with the task.]'
}

function formatInstruction(message: Message, text: string): string[] {
  const notices: string[] = []
  if (text.length > 0) notices.push(text)
  const additions = toolChangeNames(message.content, 'tool-addition')
  if (additions.length > 0) notices.push(additionNotice(additions))
  const removals = toolChangeNames(message.content, 'tool-removal')
  if (removals.length > 0) notices.push(formatToolRemovalNotice(removals))
  return notices
}

/** Convert the harness conversation to wire messages. */
export function serializeMessages(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  reasoningField: string = openDesignReasoningDialect.outboundKey(),
  model?: string,
): OpenDesignWireMessage[] {
  return serializeGatewayMessages(messages, images, {
    reasoningField,
    model,
    replayableReasoning,
    formatInstruction,
    orphanToolResultMessage: (callId) =>
      `OpenDesign request is invalid: the tool result for call id "${callId}" has no pending tool call to answer, `
      + 'so the message list would carry a tool message that no assistant tool_calls message introduced. Nothing was sent.',
  })
}

/** Whether one model id is a DeepSeek model after stripping vendor prefixes (`/` or `:`). */
export function isDeepSeekModel(model: string): boolean {
  const id = String(model ?? '').trim().toLowerCase()
  const bare = id.slice(Math.max(id.lastIndexOf('/'), id.lastIndexOf(':')) + 1)
  return bare.startsWith('deepseek')
}

/** Whether one model id names a family that refuses the legacy output-budget field. Transcribed
 * from the official OpenDesign baseline (nexu-io/open-design,
 * `apps/daemon/src/integrations/openai-chat-token-params.ts`): only the newer chat-completions
 * families reject `max_tokens`. */
export function usesMaxCompletionTokens(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  return /^gpt-5(?:[.-]|$)/.test(normalized)
    || /^o1(?:[.-]|$)/.test(normalized)
    || /^o3(?:[.-]|$)/.test(normalized)
    || /^o4(?:[.-]|$)/.test(normalized)
}

/** Whether one gateway refusal asks to swap `max_tokens` for `max_completion_tokens`. */
export function isUnsupportedMaxTokensError(detail: string): boolean {
  const normalized = detail.toLowerCase()
  return normalized.includes('unsupported parameter')
    && normalized.includes('max_tokens')
    && normalized.includes('max_completion_tokens')
}

/** Return a copy with `max_tokens` moved to `max_completion_tokens`, or the same body if unset. */
export function withCompletionTokens(body: OpenDesignWireBody): OpenDesignWireBody {
  if (body.max_tokens === undefined) return body
  const { max_tokens: maxTokens, ...rest } = body
  return { ...rest, max_completion_tokens: maxTokens }
}

/** Build the wire request for one harness call. */
export function buildOpenDesignBody(
  options: GenerateOptions,
  connection: { maxTokens: number },
  images: ResolvedRequestImages,
): OpenDesignWireBody {
  return buildGatewayChatBody(options, connection, images, {
    serialize: (messages, resolvedImages, model) => {
      // Gateway streams reasoning as `reasoning`, but DeepSeek only replays `reasoning_content`.
      const reasoningField = isDeepSeekModel(model) ? 'reasoning_content' : openDesignReasoningDialect.outboundKey()
      return serializeMessages(messages, resolvedImages, reasoningField, model)
    },
    usesCompletionTokens: usesMaxCompletionTokens,
    isThinkingDisabled: (model, effort) => effort.toLowerCase() === 'none' && isDeepSeekModel(model),
    mapToolParameters: normalizeObjectOneOfToolParameters,
  })
}

/** Read one delta's reasoning text while updating OpenDesign's dialect observer. */
export function reasoningOf(delta: Record<string, unknown>): string | undefined {
  return readGatewayReasoning(delta, openDesignReasoningDialect)
}

/** The gateway's error string, whichever envelope it arrived in. */
export function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (isRecord(error)) {
    if (typeof error.message === 'string') return error.message
    if (typeof error.code === 'string') return error.code
  }
  return String(error ?? '')
}

/** Whether the payload is a bare error object rather than a completion chunk. */
export function isErrorPayload(payload: unknown): payload is { error: unknown } {
  return isRecord(payload) && payload.error !== undefined && payload.choices === undefined
}

const MODEL_ENTITLEMENT_DENIAL =
  /tier_[a-z_]*not_entitled|not\s+entitled\s+to\s+use\s+this\s+model|membership\s+tier|upgrade_required|plan\s+does\s+not\s+include/i

/** Whether one refusal is the membership tier withholding a model rather than a rejected key. */
export function isModelEntitlementDenial(message: string, status?: number): boolean {
  if (status !== undefined && status !== 403 && status !== 402 && status !== 400) return false
  return MODEL_ENTITLEMENT_DENIAL.test(String(message ?? ''))
}

/** Whether one refusal rejects the credential itself (403 is ambiguous because entitlement denials also use it). */
export function isAuthenticationError(message: string, status?: number): boolean {
  if (status === 401) return true
  return /missing_api_key|invalid_api_key|unauthenticated|unauthorized|invalid\s*(?:api\s*key|token)|api key not found|(?:revoked|expired)_key|key\s+(?:was\s+)?(?:revoked|expired)|token\s+expired/i.test(message)
}

/** Map a gateway error payload to a stable harness code (dollar-credit quota, not window names). */
export function streamErrorCode(message: string, status?: number): string {
  const detail = String(message ?? '')
  const spent = /(?:insufficient|out of|exhaust\w*|deplet\w*|spent|used up|run out)[\s\S]{0,60}?(?:credit|balance|quota)|(?:credit|balance|quota)[\s\S]{0,60}?(?:insufficient|exhaust\w*|deplet\w*|spent|used up|run(?:ning)? out)/i.test(detail)
  if (status === 402 || spent) return 'QUOTA'
  // Keep tier-based model refusals out of AUTH so a healthy key is not marked invalid.
  if (isModelEntitlementDenial(detail, status)) return 'PROVIDER_ERROR'
  if (isAuthenticationError(detail, status)) return 'AUTH'
  return classifyCommonGatewayErrorCode(detail, status)
}

/** Translate decoded SSE payloads into harness stream chunks. */
export function translate(
  payloads: AsyncIterable<unknown | '[DONE]'>,
  model?: string,
): AsyncGenerator<StreamChunk> {
  return translateGatewayStream(payloads, {
    providerName: PROVIDER_NAME,
    dialect: openDesignReasoningDialect,
    readErrorText: errorText,
    classifyErrorCode: streamErrorCode,
    noAnswerPhrase: NO_ANSWER_PHRASE,
    ...(model === undefined ? {} : { stampReplay: { providerId: PROVIDER_ID, model } }),
  })
}
