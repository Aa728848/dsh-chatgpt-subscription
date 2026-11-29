/**
 * Zen names one wire shape per model in its own listing. The shape decides the URL and the
 * parser, and a model is never guessed into a shape from its name.
 */
import type { GenerateOptions } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import type { OpenCodeZenProtocol } from '../../../shared/opencode-zen-contracts.ts'
import { buildOpenCodeZenChatRequest } from './mapper.ts'
import { buildOpenCodeZenMessagesRequest, createOpenCodeZenMessagesDriver } from './mapper-messages.ts'
import { buildOpenCodeZenResponsesRequest } from './mapper-responses.ts'
import { createOpenCodeZenChatDriver, type OpenCodeZenLineDriver } from './mapper-shared.ts'
import type { OpenCodeZenModelEntry } from './model-catalog.ts'
import type { OpenCodeZenSettings } from './token-store.ts'
import { OPENCODE_ZEN_CHAT_URL, OPENCODE_ZEN_MESSAGES_URL, OPENCODE_ZEN_RESPONSES_URL } from './types.ts'

export function openCodeZenProtocolTarget(protocol: OpenCodeZenProtocol, options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeZenModelEntry, settings: OpenCodeZenSettings): { url: string; body: Record<string, unknown> } {
  if (protocol === 'responses') return { url: OPENCODE_ZEN_RESPONSES_URL, body: buildOpenCodeZenResponsesRequest(options, images, entry, settings) }
  if (protocol === 'messages') return { url: OPENCODE_ZEN_MESSAGES_URL, body: buildOpenCodeZenMessagesRequest(options, images, entry, settings) }
  return { url: OPENCODE_ZEN_CHAT_URL, body: buildOpenCodeZenChatRequest(options, images, entry, settings) }
}

export function createOpenCodeZenLineDriver(protocol: OpenCodeZenProtocol): OpenCodeZenLineDriver {
  return protocol === 'messages' ? createOpenCodeZenMessagesDriver() : createOpenCodeZenChatDriver()
}

/**
 * A model whose listing named a shape the account cannot use answers like an unknown route.
 * Only that answer falls back to the chat shape; a context-length 400 must reach the caller.
 */
export function isOpenCodeZenProtocolUnsupported(status: number, detail: string): boolean {
  if (status === 404) return !/(?:model|deployment).*(?:not found|does not exist|unknown)|unknown model/i.test(detail)
  if (status === 405 || status === 415) return true
  if (status !== 400 && status !== 422) return false
  if (/context length|maximum context|too many tokens|max_tokens|max_output_tokens/i.test(detail)) return false
  return /unsupported (?:api|protocol|endpoint)|not supported|unknown (?:api|protocol|endpoint)|no route|method not allowed/i.test(detail)
}