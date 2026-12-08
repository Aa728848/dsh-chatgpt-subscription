import type { GenerateOptions } from '../../common/llm-compat.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultArkSettings, type ArkSettings } from './token-store.ts'
import { resolveArkModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  binaryThinkingField,
  createStandardChatMapper,
  parseStandardUsage,
  type StandardParsedUsage,
  type StandardStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const ARK_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export interface ArkRequestBuild { body: Record<string, unknown>; thinkingSent: boolean }
export type ArkParsedUsage = StandardParsedUsage
export type ArkStreamState = StandardStreamState<ArkParsedUsage>

const mapper = createStandardChatMapper<ArkParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: parseStandardUsage,
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }),
  cacheWriteOf: () => 0,
  thinkingField: (requested, entry) => binaryThinkingField(requested, entry, 'object'),
})

export function buildArkChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: ArkSettings = defaultArkSettings(),
  cacheParams: Record<string, unknown> = {},
): ArkRequestBuild {
  const { body, thinkingSent } = mapper.buildRequest(options, resolveArkModel(options.model), images, settings, { cacheParams })
  return { body, thinkingSent }
}

/** Match only the cache field name so generic 400s (overflow, bad tool schema) are never retried as cache errors. */
export function arkCacheFieldRejected(detail: string): boolean {
  return /prompt_cache_key|unknown (field|parameter)|unrecognized|unsupported (field|parameter|param)|additional propert/i.test(detail)
    && /cache/i.test(detail)
}

export const {
  offloadOldestImages: offloadOldestArkRequestImages,
  parseUsage: parseArkUsage,
  createStreamState: createArkStreamState,
  feedChunk: feedArkChatChunk,
  streamTokenUsage: streamArkTokenUsage,
  closeStream: closeArkStream,
  processStreamLine: processArkStreamLine,
  assertStreamComplete: assertArkStreamComplete,
  readCacheUsage: readArkCacheUsage,
  classifyFailure: classifyArkFailure,
} = mapper
