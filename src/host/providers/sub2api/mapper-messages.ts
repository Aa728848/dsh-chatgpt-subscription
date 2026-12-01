import type { GenerateOptions, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { LlmError } from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import {
  buildRelayOneAnthropicRequest,
  createRelayOneAnthropicStreamState,
  feedRelayOneAnthropicPayload,
  closeRelayOneAnthropicStream,
  assertRelayOneAnthropicStreamComplete,
  type RelayOneAnthropicStreamState,
} from '../relayone/mapper-anthropic.ts'
import type { RelayOneModelEntry } from '../relayone/model-catalog.ts'
import type { RelayOneSettings } from '../relayone/token-store.ts'
import type { Sub2ApiModelEntry } from './model-catalog.ts'
import type { Sub2ApiSettings } from './token-store.ts'

const RELAYONE_SETTINGS: RelayOneSettings = {
  enabled: true,
  enabledModelIds: null,
  contextWindowOverrides: {},
  defaultReasoningEffort: null,
  imageModel: null,
  videoModel: null,
}

function relayEntry(entry: Sub2ApiModelEntry): RelayOneModelEntry {
  return {
    id: entry.id, name: entry.name, kind: 'chat', groups: [], endpoints: [],
    protocol: 'anthropic', vendor: entry.vendor, description: null,
    contextWindow: entry.contextWindow, maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: [], supportsImages: entry.supportsImages, parameterSchema: null,
  }
}

/** Anthropic Messages request; signed thinking replay and image parts stay shared with RelayOne. */
export function buildSub2ApiMessagesRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Sub2ApiModelEntry,
  _settings: Sub2ApiSettings,
): Record<string, unknown> {
  return buildRelayOneAnthropicRequest(options, images, relayEntry(entry), RELAYONE_SETTINGS)
}

export type Sub2ApiAnthropicStreamState = RelayOneAnthropicStreamState
export function createSub2ApiAnthropicStreamState(): Sub2ApiAnthropicStreamState {
  return createRelayOneAnthropicStreamState()
}

function mapError(error: unknown): unknown {
  if (error instanceof LlmError) {
    return new LlmError(error.message.replace(/RelayOne/g, 'Sub2API'), error.code, { cause: error })
  }
  return error
}

export function processSub2ApiAnthropicLine(line: string, state: Sub2ApiAnthropicStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith(':') || trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '' || data === '[DONE]') return []
  try {
    const event = JSON.parse(data) as unknown
    return feedRelayOneAnthropicPayload(state, event)
  } catch (error) {
    throw mapError(error)
  }
}

export function closeSub2ApiAnthropicStream(state: Sub2ApiAnthropicStreamState): StreamChunk[] {
  return closeRelayOneAnthropicStream(state)
}

export function assertSub2ApiAnthropicStreamComplete(state: Sub2ApiAnthropicStreamState): void {
  try {
    assertRelayOneAnthropicStreamComplete(state)
  } catch (error) {
    throw mapError(error)
  }
}

export function sub2ApiAnthropicUsage(chunks: readonly StreamChunk[]): TokenUsage | null {
  let usage: TokenUsage | null = null
  for (const chunk of chunks) if (chunk.type === 'usage') usage = chunk.usage
  return usage
}