import type { GenerateOptions } from '../../common/llm-compat.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultTokenHubSettings, type TokenHubSettings } from './token-store.ts'
import { resolveTokenHubModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  binaryThinkingField,
  createStandardChatMapper,
  parseStandardUsageWithWrite,
  type StandardParsedUsageWithWrite,
  type StandardStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const TOKENHUB_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export interface TokenHubRequestBuild { body: Record<string, unknown>; thinkingSent: boolean }
export type TokenHubParsedUsage = StandardParsedUsageWithWrite
export type TokenHubStreamState = StandardStreamState<TokenHubParsedUsage>

const mapper = createStandardChatMapper<TokenHubParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: (raw) => parseStandardUsageWithWrite(raw, false),
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }),
  cacheWriteOf: (usage) => usage.cacheWriteTokens,
  thinkingField: (requested, entry) => binaryThinkingField(requested, entry, 'object'),
})

export function buildTokenHubChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: TokenHubSettings = defaultTokenHubSettings(),
  cacheParams: Record<string, unknown> = {},
): TokenHubRequestBuild {
  const { body, thinkingSent } = mapper.buildRequest(options, resolveTokenHubModel(options.model), images, settings, { cacheParams })
  return { body, thinkingSent }
}

/** Match only cache option fields so generic 400s are never retried as cache errors. */
export function tokenhubCacheFieldRejected(detail: string): boolean {
  return /prompt_cache_options|cache_control|unknown (field|parameter)|unrecognized|unsupported (field|parameter|param)|additional propert/i.test(detail)
    && /cache/i.test(detail)
}

export const {
  offloadOldestImages: offloadOldestTokenHubRequestImages,
  parseUsage: parseTokenHubUsage,
  createStreamState: createTokenHubStreamState,
  feedChunk: feedTokenHubChatChunk,
  streamTokenUsage: streamTokenHubTokenUsage,
  closeStream: closeTokenHubStream,
  processStreamLine: processTokenHubStreamLine,
  assertStreamComplete: assertTokenHubStreamComplete,
  readCacheUsage: readTokenHubCacheUsage,
  classifyFailure: classifyTokenHubFailure,
} = mapper
