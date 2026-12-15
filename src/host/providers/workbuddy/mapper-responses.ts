import { LlmError, type ContentBlock, type GenerateOptions, type StreamChunk } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import { imageBlockToInline, unavailableImageText, type ResolvedRequestImages } from '../../common/request-images.ts'
import { buildSharedOpenCodeResponsesRequest, streamSharedOpenCodeResponses } from '../_shared/opencode-mappers.ts'
import { readUsageCredit, readUsageQuota, type WorkBuddyUsageQuota } from './mapper.ts'
import type { WorkBuddyModelEntry } from './model-catalog.ts'

export interface WorkBuddyResponsesState {
  credit: number | null
  quota: WorkBuddyUsageQuota | null
}

export function createWorkBuddyResponsesState(): WorkBuddyResponsesState {
  return { credit: null, quota: null }
}

function workBuddyImageParts(
  content: readonly ContentBlock[],
  images: ResolvedRequestImages,
  accepted: boolean,
): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  const out: Array<{ mediaType: string; data: string } | { unavailable: string }> = []
  for (const block of content) {
    if (block.type !== 'image') continue
    if (!accepted) {
      out.push({ unavailable: '[image omitted: the selected WorkBuddy model does not declare image input]' })
      continue
    }
    const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
    out.push(inline === undefined
      ? { unavailable: unavailableImageText(block as unknown as Record<string, unknown>) }
      : { mediaType: inline.mediaType, data: inline.data })
  }
  return out
}

/** Build one OpenAI Responses body for an international WorkBuddy GPT model. */
export function buildWorkBuddyResponsesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: WorkBuddyModelEntry,
  effort?: string,
): Record<string, unknown> {
  const normalized: GenerateOptions = { ...options }
  if (effort === undefined) delete normalized.reasoningEffort
  else normalized.reasoningEffort = effort as GenerateOptions['reasoningEffort']
  return buildSharedOpenCodeResponsesRequest(
    normalized,
    images,
    { supportsImages: entry.supportsImage, supportsTools: true, reasoningEfforts: entry.reasoningEfforts },
    null,
    workBuddyImageParts,
    'workbuddy-subscription',
    'responses',
  )
}

export function workBuddyProtocolError(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  const message = error.message.replace(/Codex|ChatGPT/g, 'WorkBuddy')
  if (error instanceof LlmError) return new LlmError(message, error.code, { cause: error })
  return new Error(message)
}

/** Stream one Responses body and stamp its replay provenance before it reaches the harness. */
export function streamWorkBuddyResponses(
  response: Response,
  signal: AbortSignal,
  model: string,
  state: WorkBuddyResponsesState,
  activity?: StreamActivity,
): AsyncIterable<StreamChunk> {
  return streamSharedOpenCodeResponses(response, signal, {
    readMetadata: (raw) => {
      const record = isRecord(raw) ? raw : {}
      const credit = readUsageCredit(record.credit)
      const quota = readUsageQuota(record.quota)
      if (credit !== undefined) state.credit = credit
      if (quota !== null) state.quota = quota
      return { credit: credit ?? null, quota }
    },
    finishChunk: (chunk) => {
      if (chunk.type !== 'finish') return chunk
      const replay: Record<string, unknown> = isRecord(chunk.replayState) ? chunk.replayState : {}
      const previous: Record<string, unknown> = isRecord(replay.response) ? replay.response : {}
      return {
        ...chunk,
        replayState: {
          ...replay,
          response: { ...previous, provider: 'workbuddy-subscription', model, protocol: 'responses' },
        },
      } as StreamChunk
    },
    protocolError: workBuddyProtocolError,
    activity,
  })
}
