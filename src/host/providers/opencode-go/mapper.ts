import type { GenerateOptions, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import { offloadOldestRequestImages, type ResolvedRequestImages } from '../../common/request-images.ts'
import { isOpenCodeGoReasoningEffort } from '../../../shared/opencode-go-contracts.ts'
import {
  assertSharedOpenCodeStreamComplete,
  buildSharedOpenCodeChatRequest,
  closeSharedOpenCodeStream,
  createBaseOpenCodeStreamState,
  feedSharedOpenCodeChatPayload,
  isRecord,
  numberValue,
  processSharedOpenCodeStreamLine,
  stringValue,
  type OpenCodeBaseChatStreamState,
  type OpenCodeChatConfig,
} from '../_shared/opencode-chat-mapper.ts'
import { OPENCODE_GO_MAX_REQUEST_IMAGE_BYTES } from './types.ts'
import type { OpenCodeGoModelEntry } from './model-catalog.ts'
import type { OpenCodeGoSettings } from './token-store.ts'

export interface OpenCodeGoChatStreamState extends OpenCodeBaseChatStreamState {
  billingSource: string | null
  allowance: number | null
}

const GO_CHAT_CONFIG: OpenCodeChatConfig<OpenCodeGoChatStreamState> = {
  providerId: 'opencode-go',
  brandLabel: 'OpenCode Go',
  isValidReasoningEffort: isOpenCodeGoReasoningEffort,
  formatInBandError: payload => (isRecord(payload.error) ? stringValue(payload.error.message) : undefined) ?? 'OpenCode Go returned an in-band error.',
  parseUsage: (raw: unknown): TokenUsage | null => {
    if (!isRecord(raw)) return null
    const prompt = numberValue(raw.prompt_tokens) ?? 0
    const output = numberValue(raw.completion_tokens) ?? 0
    const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
    const metadata = isRecord(raw.opencode) ? raw.opencode : {}
    const billed = isRecord(metadata.tokens) ? metadata.tokens : {}
    const cached = numberValue(details.cached_tokens) ?? numberValue(billed.cache_read)
    const write5m = numberValue(billed.cache_write_5m)
    const write1h = numberValue(billed.cache_write_1h)
    const billedWrite = write5m === undefined && write1h === undefined ? undefined : (write5m ?? 0) + (write1h ?? 0)
    const written = numberValue(details.cache_write_tokens) ?? numberValue(details.cache_creation_input_tokens) ?? billedWrite
    const billedOutput = numberValue(billed.output)
    const reasoning = numberValue(isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : undefined) ?? numberValue(billed.reasoning)
    const effectiveOutput = billedOutput ?? output
    return {
      inputTokens: numberValue(billed.input) ?? Math.max(0, prompt - (cached ?? 0) - (written ?? 0)),
      outputTokens: effectiveOutput,
      ...(cached === undefined ? {} : { cacheReadTokens: cached }),
      ...(written === undefined ? {} : { cacheWriteTokens: written }),
      ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, effectiveOutput) }),
    }
  },
  onUsagePayload: (state, rawUsage) => {
    const metadata = isRecord(rawUsage) && isRecord(rawUsage.opencode) ? rawUsage.opencode : null
    if (metadata !== null && typeof metadata.billing_source === 'string') state.billingSource = metadata.billing_source
    const allowance = metadata === null ? undefined : numberValue(metadata.allowance)
    if (allowance !== undefined) state.allowance = allowance
  },
  extraReplayFields: state => ({
    ...(state.billingSource === null ? {} : { billingSource: state.billingSource }),
    ...(state.allowance === null ? {} : { allowance: state.allowance }),
  }),
}

export function offloadOldestOpenCodeGoRequestImages(options: GenerateOptions, images: ResolvedRequestImages): GenerateOptions {
  return offloadOldestRequestImages(options, OPENCODE_GO_MAX_REQUEST_IMAGE_BYTES, images)
}
export function buildOpenCodeGoChatRequest(options: GenerateOptions, images: ResolvedRequestImages, entry: OpenCodeGoModelEntry, settings: OpenCodeGoSettings): Record<string, unknown> {
  return buildSharedOpenCodeChatRequest(options, images, entry, settings.defaultReasoningEffort, GO_CHAT_CONFIG)
}
export function createOpenCodeGoChatStreamState(): OpenCodeGoChatStreamState {
  return { ...createBaseOpenCodeStreamState(), billingSource: null, allowance: null }
}
export function feedOpenCodeGoChatPayload(state: OpenCodeGoChatStreamState, payload: unknown): StreamChunk[] { return feedSharedOpenCodeChatPayload(state, payload, GO_CHAT_CONFIG) }
export function closeOpenCodeGoStream(state: OpenCodeGoChatStreamState): StreamChunk[] { return closeSharedOpenCodeStream(state, GO_CHAT_CONFIG) }
export function processOpenCodeGoStreamLine(line: string, state: OpenCodeGoChatStreamState): StreamChunk[] { return processSharedOpenCodeStreamLine(line, state, GO_CHAT_CONFIG) }
export function assertOpenCodeGoStreamComplete(state: OpenCodeGoChatStreamState): void { assertSharedOpenCodeStreamComplete(state, 'OpenCode Go') }

export function openCodeGoPlanFromBillingSource(source: string | null): string | undefined {
  if (source === 'go') return 'Go'
  if (source === 'go-plus') return 'Go Plus'
  if (source === 'go-teams') return 'Go Teams'
  return undefined
}
