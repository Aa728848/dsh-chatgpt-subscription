import type { GenerateOptions } from '../../common/llm-compat.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultLongcatSettings, type LongcatSettings } from './token-store.ts'
import { LONGCAT_MODEL_CATALOG, resolveLongcatModel, type LongcatModelEntry } from './model-catalog.ts'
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
export const LONGCAT_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export interface LongcatRequestBuild { body: Record<string, unknown>; thinkingSent: boolean }
export type LongcatParsedUsage = StandardParsedUsage
export type LongcatStreamState = StandardStreamState<LongcatParsedUsage>

const mapper = createStandardChatMapper<LongcatParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: parseStandardUsage,
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }),
  cacheWriteOf: () => 0,
  thinkingField: (requested, entry) => binaryThinkingField(requested, entry, 'object'),
  includeToolChoice: (entry) => entry.supportsTools === true,
})

export function buildLongcatChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: LongcatSettings = defaultLongcatSettings(),
  entries: readonly LongcatModelEntry[] = LONGCAT_MODEL_CATALOG,
): LongcatRequestBuild {
  const { body, thinkingSent } = mapper.buildRequest(options, resolveLongcatModel(entries, options.model), images, settings)
  return { body, thinkingSent }
}

export const {
  offloadOldestImages: offloadOldestLongcatRequestImages,
  parseUsage: parseLongcatUsage,
  createStreamState: createLongcatStreamState,
  feedChunk: feedLongcatChatChunk,
  streamTokenUsage: streamLongcatTokenUsage,
  closeStream: closeLongcatStream,
  processStreamLine: processLongcatStreamLine,
  assertStreamComplete: assertLongcatStreamComplete,
  readCacheUsage: readLongcatCacheUsage,
  classifyFailure: classifyLongcatFailure,
} = mapper
