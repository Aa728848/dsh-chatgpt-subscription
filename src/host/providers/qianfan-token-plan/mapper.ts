import type { GenerateOptions } from '../../common/llm-compat.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { isQianfanReasoningEffort } from '../../../shared/qianfan-token-plan-contracts.ts'
import { defaultQianfanSettings, type QianfanSettings } from './token-store.ts'
import { resolveQianfanModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  createStandardChatMapper,
  parseStandardUsage,
  type StandardParsedUsage,
  type StandardStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const QIANFAN_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export interface QianfanRequestBuild { body: Record<string, unknown>; thinkingSent: boolean }
export type QianfanParsedUsage = StandardParsedUsage
export type QianfanStreamState = StandardStreamState<QianfanParsedUsage>

const mapper = createStandardChatMapper<QianfanParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: parseStandardUsage,
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }),
  cacheWriteOf: () => 0,
  thinkingField: (requested, entry) => {
    const effort = requested !== null && isQianfanReasoningEffort(requested) ? requested : null
    const sent = effort !== null && entry.reasoningEfforts.length > 0 && entry.reasoningEfforts.includes(effort)
    return { sent, fields: sent ? { reasoning_effort: effort } : {} }
  },
})

export function buildQianfanChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: QianfanSettings = defaultQianfanSettings(),
): QianfanRequestBuild {
  const { body, thinkingSent } = mapper.buildRequest(options, resolveQianfanModel(options.model), images, settings)
  return { body, thinkingSent }
}

export const {
  offloadOldestImages: offloadOldestQianfanRequestImages,
  parseUsage: parseQianfanUsage,
  createStreamState: createQianfanStreamState,
  feedChunk: feedQianfanChatChunk,
  streamTokenUsage: streamQianfanTokenUsage,
  closeStream: closeQianfanStream,
  processStreamLine: processQianfanStreamLine,
  assertStreamComplete: assertQianfanStreamComplete,
  readCacheUsage: readQianfanCacheUsage,
  classifyFailure: classifyQianfanFailure,
} = mapper
