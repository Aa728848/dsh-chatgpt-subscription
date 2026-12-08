import type { GenerateOptions, StreamChunk } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { buildSharedOpenCodeResponsesRequest, streamSharedOpenCodeResponses } from '../_shared/opencode-mappers.ts'
import type { OpenCodeGoModelEntry } from './model-catalog.ts'
import type { OpenCodeGoSettings } from './token-store.ts'
import {
  openCodeGoFinishMetadata,
  openCodeGoImageParts,
  openCodeGoProtocolError,
  readOpenCodeGoUsageMetadata,
  type OpenCodeGoUsageMetadata,
} from './native-shared.ts'

export function buildOpenCodeGoResponsesRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeGoModelEntry, settings: OpenCodeGoSettings): Record<string, unknown> {
  return buildSharedOpenCodeResponsesRequest(options, images, entry, settings.defaultReasoningEffort, openCodeGoImageParts, 'opencode-go')
}

export function streamOpenCodeGoResponses(
  response: Response,
  signal: AbortSignal,
  activity?: StreamActivity,
  onMetadata?: (metadata: OpenCodeGoUsageMetadata | null) => void,
): AsyncIterable<StreamChunk> {
  return streamSharedOpenCodeResponses(response, signal, {
    readMetadata: readOpenCodeGoUsageMetadata,
    finishChunk: (chunk, metadata) => openCodeGoFinishMetadata([chunk], 'responses', metadata)[0]!,
    protocolError: openCodeGoProtocolError,
    activity,
    onMetadata,
  })
}
