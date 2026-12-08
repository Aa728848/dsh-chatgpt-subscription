/**
 * Helpers shared by the three wire shapes this line carries. The chat shape keeps its
 * own mapper; this module holds only what the Responses and Messages mappers need.
 */
import type { ContentBlock, Message, StreamChunk } from '../../common/llm-compat.ts'
import { LlmError } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import {
  assertOpenCodeZenStreamComplete,
  closeOpenCodeZenStream,
  createOpenCodeZenStreamState,
  imageParts,
  isRecord,
  numberValue,
  processOpenCodeZenStreamLine,
  stringValue,
} from './mapper.ts'

export { isRecord, numberValue, stringValue }

/** A measured usage envelope, in the vocabulary the cache counters already take. */
export interface OpenCodeZenUsageMetadata {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

function nestedReasoning(usage: Record<string, unknown>): number | undefined {
  for (const key of ['completion_tokens_details', 'output_tokens_details']) {
    const details = usage[key]
    if (!isRecord(details)) continue
    const value = numberValue(details.reasoning_tokens)
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Reads one usage envelope of any of the three shapes. `inputTokens` is the *missed* input,
 * subtracting the cached share, exactly as the chat mapper counts it, so a hit rate built
 * from these numbers cannot double count.
 */
export function readOpenCodeZenUsageMetadata(raw: unknown): OpenCodeZenUsageMetadata | null {
  if (!isRecord(raw)) return null
  const prompt = numberValue(raw.input_tokens) ?? numberValue(raw.prompt_tokens)
  const output = numberValue(raw.output_tokens) ?? numberValue(raw.completion_tokens)
  if (prompt === undefined && output === undefined) return null
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details
    : isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const cached = numberValue(details.cached_tokens) ?? numberValue(raw.cache_read_input_tokens)
  const written = numberValue(raw.cache_creation_input_tokens)
  const total = prompt ?? 0
  const out = output ?? 0
  return {
    inputTokens: Math.max(0, total - (cached ?? 0)),
    outputTokens: out,
    cacheReadTokens: cached ?? 0,
    cacheWriteTokens: written ?? 0,
    reasoningTokens: Math.min(nestedReasoning(raw) ?? 0, out),
  }
}

export function openCodeZenImageParts(content: readonly ContentBlock[], images: ResolvedRequestImages, accepted: boolean) {
  return imageParts(content, images, accepted)
}

/**
 * Only blocks this line wrote may be replayed: the provider tag is what makes a replay
 * state ours rather than another line's, and a foreign one is rebuilt from the transcript.
 */
export function openCodeZenReplayBlocks(
  message: Message,
  expectedProtocol?: string,
  expectedModel?: string,
): (Record<string, unknown> | null)[] | null {
  if (message.source?.kind !== 'model' || !isRecord(message.source.replayState)) return null
  const sourceProvider = stringValue((message.source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== 'opencode-zen') return null
  const replay = message.source.replayState as Record<string, unknown>
  const response = isRecord(replay.response) ? replay.response : undefined
  if (response?.provider !== 'opencode-zen' || !Array.isArray(replay.blocks)) return null
  if (expectedProtocol !== undefined) {
    const originProtocol = stringValue(response.protocol)
    if (originProtocol !== undefined && originProtocol !== expectedProtocol) return null
  }
  if (expectedModel !== undefined && expectedModel.trim() !== '') {
    const originModel = stringValue(response.model)
      ?? stringValue((message.source as { model?: unknown }).model)
    if (originModel !== undefined && originModel.trim().toLowerCase() !== expectedModel.trim().toLowerCase()) return null
  }
  return replay.blocks.map(block => isRecord(block) ? structuredClone(block) : null)
}

export function openCodeZenFinishMetadata(chunks: StreamChunk[], protocol: string): StreamChunk[] {
  return chunks.map(chunk => {
    if (chunk.type !== 'finish') return chunk
    const replay: Record<string, unknown> = isRecord(chunk.replayState) ? chunk.replayState : {}
    const response: Record<string, unknown> = isRecord(replay.response) ? replay.response : {}
    return { ...chunk, replayState: { ...replay, response: { ...response, provider: 'opencode-zen', protocol } } } as StreamChunk
  })
}

/** Reused helpers name their own line in their errors; this renames them to this one. */
export function openCodeZenProtocolError(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  const message = error.message.replace(/RelayOne|MOSBRIDGE|Codex|ChatGPT/g, 'OpenCode Zen')
  if (error instanceof LlmError) return new LlmError(message, error.code, { cause: error })
  return new Error(message)
}

export interface OpenCodeZenLineDriver {
  finished(): boolean
  process(line: string): StreamChunk[]
  assertComplete(): void
  close(): StreamChunk[]
}

export function createOpenCodeZenChatDriver(): OpenCodeZenLineDriver {
  const state = createOpenCodeZenStreamState()
  return {
    finished: () => state.finished,
    process: line => processOpenCodeZenStreamLine(line, state),
    assertComplete: () => assertOpenCodeZenStreamComplete(state),
    close: () => closeOpenCodeZenStream(state),
  }
}