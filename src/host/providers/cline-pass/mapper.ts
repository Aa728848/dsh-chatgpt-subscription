import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as CompatContentBlock, GenerateOptions, Message } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { ReasoningKeyDialect } from '../../common/reasoning-dialect.ts'
import { NO_ANSWER_PHRASE } from '../minimax-code/mapper.ts'
import {
  buildGatewayChatBody,
  classifyCommonGatewayErrorCode,
  flattenReasoningText,
  formatToolRemovalNotice,
  mapFinishReason,
  mapUsage,
  parseServerSentEvents,
  quotedToolList,
  readGatewayReasoning,
  serializeGatewayMessages,
  toolChangeNames,
  translateGatewayStream,
  type GatewayWireBody,
  type GatewayWireMessage,
} from '../_shared/gateway-chat-mapper.ts'
import { errorText, isAuthenticationError, unwrapEnvelope } from './protocol.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export { mapFinishReason, mapUsage, parseServerSentEvents }

const clineReasoningDialect = new ReasoningKeyDialect()

/** One OpenAI wire message. */
export type ClinePassWireMessage = GatewayWireMessage

/** One request body, as sent to the gateway. */
export type ClinePassWireBody = GatewayWireBody

/**
 * Reasoning this request may replay. A seed turn stamped as this line and model survives,
 * while turns from another route or model are skipped. Callers without a model or legacy
 * turns without provenance keep existing serialization.
 */
function replayableReasoning(
  message: Message,
  content: readonly CompatContentBlock[],
  model: string | undefined,
): string {
  if (model === undefined) return flattenReasoningText(content)
  const source = message.source as { kind?: unknown; provider?: unknown; model?: unknown } | undefined
  if (source === undefined) return flattenReasoningText(content)
  if (source.kind !== 'model') return ''
  if (
    typeof source.provider === 'string' &&
    typeof source.model === 'string' &&
    (source.provider !== PROVIDER_ID || source.model !== model)
  ) return ''
  return flattenReasoningText(content)
}

/** Whether one model id names a DeepSeek model (checked on the final slash segment). */
function isDeepSeekModel(modelId: string): boolean {
  const bare = modelId.slice(modelId.lastIndexOf('/') + 1).trim()
  return /^deepseek/i.test(bare)
}

/** Whether one model id names an OpenAI reasoning-era family that refuses the legacy
 * output-budget field. Transcribed from the official Cline baseline (cline/cline@ca7402c,
 * `sdk/packages/llms/src/providers/model-facts.ts`): the o-series (o1/o3/o4, including -mini,
 * -pro and dated variants) and gpt-5 and every later single-digit family. */
export function wantsCompletionTokens(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase()
  return /(^|[^a-z0-9])o[134](?=$|[^a-z0-9])/.test(normalized)
    || /(^|[^a-z0-9])gpt-?[5-9](?=$|[^a-z0-9])/.test(normalized)
}

/** Model-facing text of mid-conversation tool changes when `toolUpdate: 'in-history'` is active. */
function toolUpdateNotice(blocks: readonly CompatContentBlock[] | undefined): string {
  const added = toolChangeNames(blocks, 'tool-addition')
  const removed = toolChangeNames(blocks, 'tool-removal')
  const notices: string[] = []
  if (added.length > 0) {
    notices.push(added.length === 1
      ? '[The tool ' + quotedToolList(added) + ' is now available.]'
      : '[The tools ' + quotedToolList(added) + ' are now available.]')
  }
  if (removed.length > 0) notices.push(formatToolRemovalNotice(removed))
  return notices.join('\n')
}

function formatInstruction(message: Message, text: string): string[] {
  const content = [toolUpdateNotice(message.content), text]
    .filter((part) => part.length > 0)
    .join('\n')
  return content.length > 0 ? [content] : []
}

/** Convert the harness conversation to wire messages. */
export function serializeMessages(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  model?: string,
): ClinePassWireMessage[] {
  return serializeGatewayMessages(messages, images, {
    reasoningField: clineReasoningDialect.outboundKey(),
    model,
    replayableReasoning,
    formatInstruction,
    orphanToolResultMessage: (callId) =>
      `tool result for call "${callId}" has no tool_call awaiting it: the conversation cannot be expressed as a valid OpenAI message sequence`,
  })
}

/** Build the wire request for one harness call, before pinning. */
export function buildClinePassBody(
  options: GenerateOptions,
  connection: { maxTokens: number },
  images: ResolvedRequestImages,
): ClinePassWireBody {
  return buildGatewayChatBody(options, connection, images, {
    serialize: (messages, resolvedImages, model) => serializeMessages(messages, resolvedImages, model),
    usesCompletionTokens: wantsCompletionTokens,
    // DeepSeek spells disabled reasoning as `thinking: { type: 'disabled' }`; other models keep `none`.
    isThinkingDisabled: (model, effort) => effort === 'none' && isDeepSeekModel(model),
  })
}

/** Read one delta's reasoning text while updating Cline Pass's dialect observer. */
export function reasoningOf(delta: Record<string, unknown>): string | undefined {
  return readGatewayReasoning(delta, clineReasoningDialect)
}

/** Map a gateway error payload to a stable harness code. */
export function streamErrorCode(message: string, status?: number): string {
  const detail = String(message ?? '')
  // Require exhaustion alongside a window name so transient usage-lookup errors do not stand down an account.
  const windowDetail = detail.replace(/[_-]/g, ' ')
  const spentWindow = /\b(?:weekly|monthly|daily|(?:five|5)\s*hour|plan)\b[\s\S]{0,80}?\b(?:exceed\w*|exhaust\w*|reach\w*|used\s+up|out\s+of|deplet\w*|spent)\b|\b(?:exceed\w*|exhaust\w*|reach\w*|used\s+up|out\s+of|deplet\w*)\b[\s\S]{0,80}?\b(?:weekly|monthly|daily|(?:five|5)\s*hour|plan)\b[\s\S]{0,40}?\b(?:limit|cap|quota|credits|budget|allowance)\b/i.test(windowDetail)
  if (status === 402 || spentWindow) return 'QUOTA'
  if (isAuthenticationError(detail, status)) return 'AUTH'
  return classifyCommonGatewayErrorCode(detail, status)
}

/** Translate decoded SSE payloads into harness stream chunks. */
export function translate(payloads: AsyncIterable<unknown | '[DONE]'>): AsyncGenerator<StreamChunk> {
  return translateGatewayStream(payloads, {
    providerName: PROVIDER_NAME,
    dialect: clineReasoningDialect,
    readErrorText: errorText,
    classifyErrorCode: streamErrorCode,
    unwrapPayload: unwrapEnvelope,
    noAnswerPhrase: NO_ANSWER_PHRASE,
  })
}
