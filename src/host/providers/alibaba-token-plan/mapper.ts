import type { GenerateOptions } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultAtpSettings, type AtpSettings } from './token-store.ts'
import { resolveAtpModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  createStandardChatMapper,
  parseStandardUsageWithWrite,
  type StandardParsedUsageWithWrite,
  type StandardStreamState,
  type WireMessage,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const ATP_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export const ATP_EXPLICIT_CACHE_MAX_MARKERS = 4
export const ATP_EXPLICIT_CACHE_MIN_TOKENS = 1024
const EPHEMERAL_CACHE_CONTROL: Record<string, unknown> = Object.freeze({ type: 'ephemeral' })
// Pessimistic 4 chars/token estimator so under-counting only skips markers, never marks too-short prefixes.
const ATP_CHARS_PER_TOKEN = 4

export interface AtpRequestBuild { body: Record<string, unknown>; thinkingSent: boolean; cacheMarkers: number }
export type AtpParsedUsage = StandardParsedUsageWithWrite
export type AtpStreamState = StandardStreamState<AtpParsedUsage>

function approxTokensOf(value: unknown): number {
  if (typeof value === 'string') return Math.ceil(value.length / ATP_CHARS_PER_TOKEN)
  if (Array.isArray(value)) return value.reduce<number>((sum, entry) => sum + approxTokensOf(entry), 0)
  if (!isRecord(value)) return 0
  const text = typeof value.text === 'string' ? value.text : ''
  return Math.ceil(text.length / ATP_CHARS_PER_TOKEN) + approxTokensOf(value.content)
}

/** Mark the last block of up to four array-content messages meeting the 1024-token prefix floor. */
export function applyAtpExplicitCacheMarkers(messages: WireMessage[]): number {
  const prefix: number[] = []
  let running = 0
  for (const message of messages) {
    running += approxTokensOf(message)
    prefix.push(running)
  }
  let marked = 0
  for (let i = messages.length - 1; i >= 0 && marked < ATP_EXPLICIT_CACHE_MAX_MARKERS; i -= 1) {
    if (prefix[i]! < ATP_EXPLICIT_CACHE_MIN_TOKENS) continue
    const message = messages[i]!
    const content = message.content
    if (message.role === 'system' && typeof content === 'string' && content.length > 0) {
      message.content = [{ type: 'text', text: content, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }]
      marked += 1
      continue
    }
    if (!Array.isArray(content) || content.length === 0) continue
    const last = content[content.length - 1]
    if (!isRecord(last)) continue
    content[content.length - 1] = { ...last, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }
    marked += 1
  }
  return marked
}

const mapper = createStandardChatMapper<AtpParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: (raw) => parseStandardUsageWithWrite(raw, true),
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }),
  cacheWriteOf: (usage) => usage.cacheWriteTokens,
  thinkingField: (requested, entry) => {
    const effort = requested?.trim()
    if (!effort || !entry.reasoningEfforts.includes(effort)) return { sent: false, fields: {} }
    if (effort === 'none') return { sent: true, fields: { enable_thinking: false } }
    return { sent: true, fields: { reasoning_effort: effort } }
  },
})

export function buildAtpChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: AtpSettings = defaultAtpSettings(),
  explicitCache = false,
): AtpRequestBuild {
  return mapper.buildRequest(options, resolveAtpModel(options.model), images, settings, {
    transformMessages: explicitCache ? applyAtpExplicitCacheMarkers : undefined,
  })
}

export const {
  offloadOldestImages: offloadOldestAtpRequestImages,
  parseUsage: parseAtpUsage,
  createStreamState: createAtpStreamState,
  feedChunk: feedAtpChatChunk,
  streamTokenUsage: streamAtpTokenUsage,
  closeStream: closeAtpStream,
  processStreamLine: processAtpStreamLine,
  assertStreamComplete: assertAtpStreamComplete,
  readCacheUsage: readAtpCacheUsage,
  classifyFailure: classifyAtpFailure,
} = mapper
