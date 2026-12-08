/** Qwen4 Chat Completions wire mapping. No network I/O lives here. */
import { resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultQianwenSettings, type QianwenSettings } from './token-store.ts'
import { resolveQianwenModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME, QIANWEN_DEFAULT_MAX_PIXELS } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  createExtendedChatMapper,
  type ExtendedParsedUsage,
  type ExtendedRequestBuild,
  type ExtendedStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const QIANWEN_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export type QianwenRequestBuild = ExtendedRequestBuild
export type QianwenParsedUsage = ExtendedParsedUsage
export type QianwenStreamState = ExtendedStreamState

const mapper = createExtendedChatMapper<QianwenSettings>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  defaultMaxPixels: QIANWEN_DEFAULT_MAX_PIXELS,
  defaultSettings: defaultQianwenSettings,
  resolveModel: resolveQianwenModel,
})

export const {
  offloadOldestImages: offloadOldestQianwenRequestImages,
  buildChatRequest: buildQianwenChatRequest,
  parseUsage: parseQianwenUsage,
  createStreamState: createQianwenStreamState,
  feedChunk: feedQianwenChatChunk,
  streamTokenUsage: streamQianwenTokenUsage,
  closeStream: closeQianwenStream,
  processStreamLine: processQianwenStreamLine,
  assertStreamComplete: assertQianwenStreamComplete,
  readCacheUsage: readQianwenCacheUsage,
  classifyFailure: classifyQianwenFailure,
} = mapper
