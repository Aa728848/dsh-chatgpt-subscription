import type { GenerateOptions, StreamChunk } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { buildSharedOpenCodeResponsesRequest, streamSharedOpenCodeResponses } from '../_shared/opencode-mappers.ts'
import type { OpenCodeZenModelEntry } from './model-catalog.ts'
import type { OpenCodeZenSettings } from './token-store.ts'
import {
  openCodeZenFinishMetadata,
  openCodeZenImageParts,
  openCodeZenProtocolError,
  readOpenCodeZenUsageMetadata,
  type OpenCodeZenUsageMetadata,
} from './mapper-shared.ts'

export function buildOpenCodeZenResponsesRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeZenModelEntry, settings: OpenCodeZenSettings): Record<string, unknown> {
  return buildSharedOpenCodeResponsesRequest(options, images, entry, settings.defaultReasoningEffort, openCodeZenImageParts, 'opencode-zen')
}

export function streamOpenCodeZenResponses(
  response: Response,
  signal: AbortSignal,
  activity?: StreamActivity,
  onUsage?: (usage: OpenCodeZenUsageMetadata | null) => void,
): AsyncIterable<StreamChunk> {
  return streamSharedOpenCodeResponses(response, signal, {
    readMetadata: readOpenCodeZenUsageMetadata,
    finishChunk: (chunk) => openCodeZenFinishMetadata([chunk], 'responses')[0]!,
    protocolError: openCodeZenProtocolError,
    activity,
    onMetadata: onUsage,
  })
}
