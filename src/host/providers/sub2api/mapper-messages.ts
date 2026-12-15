import type { GenerateOptions, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { LlmError } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import {
  buildRelayOneAnthropicRequest,
  createRelayOneAnthropicStreamState,
  feedRelayOneAnthropicPayload,
  closeRelayOneAnthropicStream,
  type RelayOneAnthropicStreamState,
} from '../relayone/mapper-anthropic.ts'
import type { RelayOneModelEntry } from '../relayone/model-catalog.ts'
import type { RelayOneSettings } from '../relayone/token-store.ts'
import { isRelayOneReasoningEffort } from '../../../shared/relayone-contracts.ts'
import { sub2ApiEffectiveReasoningEffort, type Sub2ApiModelEntry } from './model-catalog.ts'
import type { Sub2ApiSettings } from './token-store.ts'

const RELAYONE_SETTINGS: RelayOneSettings = {
  enabled: true,
  protocol: 'auto',
  accountProtocols: {},
  enabledModelIds: null,
  contextWindowOverrides: {},
  defaultReasoningEffort: null,
  imageModel: null,
  videoModel: null,
  imageTools: false,
}

function relayEntry(entry: Sub2ApiModelEntry): RelayOneModelEntry {
  return {
    id: entry.id, name: entry.name, kind: 'chat', groups: [], endpoints: [],
    protocol: 'anthropic', vendor: entry.vendor, description: null,
    contextWindow: entry.contextWindow, maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: entry.reasoningEfforts.filter(isRelayOneReasoningEffort), supportsImages: entry.supportsImages, parameterSchema: null,
  }
}

/** Anthropic Messages request; signed thinking replay and image parts stay shared with RelayOne. */
export function buildSub2ApiMessagesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Sub2ApiModelEntry,
  settings: Sub2ApiSettings,
): Record<string, unknown> {
  const effective = sub2ApiEffectiveReasoningEffort(entry, settings)
  const defaultReasoningEffort = isRelayOneReasoningEffort(effective) ? effective : null
  return buildRelayOneAnthropicRequest(
    options, images, relayEntry(entry),
    { ...RELAYONE_SETTINGS, defaultReasoningEffort },
    false, 'sub2api',
  )
}

export type Sub2ApiAnthropicStreamState = RelayOneAnthropicStreamState
export function createSub2ApiAnthropicStreamState(): Sub2ApiAnthropicStreamState {
  return createRelayOneAnthropicStreamState()
}

function mapError(error: unknown): unknown {
  if (error instanceof LlmError) {
    return new LlmError(error.message.replace(/RelayOne|MOSBRIDGE/g, 'Sub2API'), error.code, { cause: error })
  }
  return error
}

function tagSub2ApiFinish(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = typeof chunk.replayState === 'object' && chunk.replayState !== null && !Array.isArray(chunk.replayState)
    ? chunk.replayState as unknown as Record<string, unknown>
    : {}
  const response = typeof replay.response === 'object' && replay.response !== null && !Array.isArray(replay.response)
    ? replay.response as Record<string, unknown>
    : {}
  return {
    ...chunk,
    replayState: { ...replay, response: { ...response, provider: 'sub2api', protocol: 'anthropic' } },
  }
}

export function processSub2ApiAnthropicLine(line: string, state: Sub2ApiAnthropicStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '' || data === '[DONE]') return []
  try {
    const event = JSON.parse(data) as unknown
    return feedRelayOneAnthropicPayload(state, event).map(tagSub2ApiFinish)
  } catch (error) {
    throw mapError(error)
  }
}

export function closeSub2ApiAnthropicStream(state: Sub2ApiAnthropicStreamState): StreamChunk[] {
  return closeRelayOneAnthropicStream(state).map(tagSub2ApiFinish)
}

export function assertSub2ApiAnthropicStreamComplete(state: Sub2ApiAnthropicStreamState): void {
  if (state.sawMessageStop) return
  // A clean EOF without the terminal event is a truncated gateway response, not a malformed
  // event: the provider retry policy may safely resend it because no turn was completed.
  throw new LlmError(
    'Sub2API gateway closed the Anthropic stream before message_stop; the incomplete reply was not applied.',
    'STREAM_CLOSED',
  )
}

export function sub2ApiAnthropicUsage(chunks: readonly StreamChunk[]): TokenUsage | null {
  let usage: TokenUsage | null = null
  for (const chunk of chunks) if (chunk.type === 'usage') usage = chunk.usage
  return usage
}
