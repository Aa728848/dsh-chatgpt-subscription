/** Xiaomi MiMo Chat Completions wire mapping. No network I/O lives here. */
import { resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultXiaomiMimoSettings, type XiaomiMimoSettings } from './token-store.ts'
import { resolveXiaomiMimoModel } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME, XIAOMI_MIMO_DEFAULT_MAX_PIXELS } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  createExtendedChatMapper,
  type ExtendedParsedUsage,
  type ExtendedRequestBuild,
  type ExtendedStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const XIAOMI_MIMO_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export type XiaomiMimoRequestBuild = ExtendedRequestBuild
export type XiaomiMimoParsedUsage = ExtendedParsedUsage
export type XiaomiMimoStreamState = ExtendedStreamState

const mapper = createExtendedChatMapper<XiaomiMimoSettings>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  defaultMaxPixels: XIAOMI_MIMO_DEFAULT_MAX_PIXELS,
  defaultSettings: defaultXiaomiMimoSettings,
  resolveModel: resolveXiaomiMimoModel,
})

export const {
  offloadOldestImages: offloadOldestXiaomiMimoRequestImages,
  buildChatRequest: buildXiaomiMimoChatRequest,
  parseUsage: parseXiaomiMimoUsage,
  createStreamState: createXiaomiMimoStreamState,
  feedChunk: feedXiaomiMimoChatChunk,
  streamTokenUsage: streamXiaomiMimoTokenUsage,
  closeStream: closeXiaomiMimoStream,
  processStreamLine: processXiaomiMimoStreamLine,
  assertStreamComplete: assertXiaomiMimoStreamComplete,
  readCacheUsage: readXiaomiMimoCacheUsage,
  classifyFailure: classifyXiaomiMimoFailure,
} = mapper
