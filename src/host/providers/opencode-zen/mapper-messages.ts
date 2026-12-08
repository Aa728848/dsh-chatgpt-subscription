import type { GenerateOptions } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { buildSharedOpenCodeMessagesRequest, createSharedOpenCodeMessagesDriver } from '../_shared/opencode-mappers.ts'
import type { OpenCodeZenModelEntry } from './model-catalog.ts'
import type { OpenCodeZenSettings } from './token-store.ts'
import {
  openCodeZenFinishMetadata,
  openCodeZenImageParts,
  openCodeZenProtocolError,
  openCodeZenReplayBlocks,
  type OpenCodeZenLineDriver,
} from './mapper-shared.ts'

export function buildOpenCodeZenMessagesRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeZenModelEntry, settings: OpenCodeZenSettings): Record<string, unknown> {
  return buildSharedOpenCodeMessagesRequest(options, images, entry, settings.defaultReasoningEffort, {
    replayBlocks: message => openCodeZenReplayBlocks(message, 'messages', options.model),
    imageParts: openCodeZenImageParts,
  })
}

export function createOpenCodeZenMessagesDriver(): OpenCodeZenLineDriver {
  return createSharedOpenCodeMessagesDriver({
    mapChunks: (chunks) => openCodeZenFinishMetadata(chunks, 'messages'),
    protocolError: openCodeZenProtocolError,
  })
}
