import type { GenerateOptions } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { buildSharedOpenCodeMessagesRequest, createSharedOpenCodeMessagesDriver } from '../_shared/opencode-mappers.ts'
import type { OpenCodeGoModelEntry } from './model-catalog.ts'
import type { OpenCodeGoSettings } from './token-store.ts'
import {
  openCodeGoFinishMetadata,
  openCodeGoImageParts,
  openCodeGoProtocolError,
  openCodeGoReplayBlocks,
  readOpenCodeGoUsageMetadata,
  type OpenCodeGoLineDriver,
  type OpenCodeGoUsageMetadata,
} from './native-shared.ts'

export function buildOpenCodeGoMessagesRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeGoModelEntry, settings: OpenCodeGoSettings): Record<string, unknown> {
  return buildSharedOpenCodeMessagesRequest(options, images, entry, settings.defaultReasoningEffort, {
    replayBlocks: message => openCodeGoReplayBlocks(message, 'opencode-go', 'messages', options.model),
    imageParts: openCodeGoImageParts,
  })
}

export function createOpenCodeGoMessagesDriver(): OpenCodeGoLineDriver {
  let metadata: OpenCodeGoUsageMetadata | null = null
  const base = createSharedOpenCodeMessagesDriver({
    onEvent: (event) => {
      if (!isRecord(event)) return
      const usage = event.type === 'message_start' && isRecord(event.message) ? event.message.usage : event.type === 'message_delta' ? event.usage : undefined
      const next = readOpenCodeGoUsageMetadata(usage)
      if (next !== null) metadata = { billingSource: next.billingSource ?? metadata?.billingSource ?? null, allowance: next.allowance ?? metadata?.allowance ?? null }
    },
    mapChunks: (chunks) => openCodeGoFinishMetadata(chunks, 'messages', metadata),
    protocolError: openCodeGoProtocolError,
  })
  return { ...base, allowance: () => metadata?.allowance ?? null, billingSource: () => metadata?.billingSource ?? null }
}
