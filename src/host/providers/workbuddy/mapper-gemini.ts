import type { GenerateOptions, StreamChunk } from '../../common/llm-compat.ts'
import { LlmError } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { buildOpenCodeGoGeminiRequest, streamOpenCodeGoGeminiResponse } from '../opencode-go/mapper-gemini.ts'
import type { OpenCodeGoModelEntry } from '../opencode-go/model-catalog.ts'
import type { OpenCodeGoSettings } from '../opencode-go/token-store.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { WorkBuddyModelEntry } from './model-catalog.ts'

const OPENCODE_GO_SETTINGS: OpenCodeGoSettings = {
  enabled: true,
  protocol: 'auto',
  accountProtocols: {},
  enabledModelIds: null,
  contextWindowOverrides: {},
  defaultReasoningEffort: null,
  selectedAccountId: null,
}

function openCodeGoEntry(entry: WorkBuddyModelEntry): OpenCodeGoModelEntry {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description ?? null,
    canonicalId: null,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxTokens,
    reasoningEfforts: entry.reasoningEfforts as OpenCodeGoModelEntry['reasoningEfforts'],
    supportsTools: true,
    supportsImages: entry.supportsImage,
    training: null,
    zdr: null,
    limitedRegions: null,
    monthlyUsage: {},
    protocol: 'generate-content',
    apiBaseUrl: '',
  }
}

function stampWorkBuddyGeminiFinish(chunk: StreamChunk, model: string): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay: Record<string, unknown> = isRecord(chunk.replayState) ? chunk.replayState : {}
  const previous: Record<string, unknown> = isRecord(replay.response) ? replay.response : {}
  return {
    ...chunk,
    replayState: {
      ...replay,
      response: { ...previous, provider: 'workbuddy-subscription', model, protocol: 'generate-content' },
    },
  } as StreamChunk
}

export function buildWorkBuddyGenerateContentRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: WorkBuddyModelEntry,
): Record<string, unknown> {
  return buildOpenCodeGoGeminiRequest(options, images, openCodeGoEntry(entry), OPENCODE_GO_SETTINGS, 'workbuddy-subscription')
}

/** Stream a Google Generate Content SSE body for an international WorkBuddy Gemini model. */
export async function* streamWorkBuddyGenerateContent(
  response: Response,
  signal: AbortSignal,
  model: string,
  activity?: StreamActivity,
): AsyncIterable<StreamChunk> {
  try {
    for await (const chunk of streamOpenCodeGoGeminiResponse(response, signal, activity)) {
      yield stampWorkBuddyGeminiFinish(chunk, model)
    }
  } catch (error) {
    if (error instanceof LlmError) throw new LlmError(error.message.replace(/OpenCode Go/g, 'WorkBuddy'), error.code, { cause: error })
    throw error
  }
}
