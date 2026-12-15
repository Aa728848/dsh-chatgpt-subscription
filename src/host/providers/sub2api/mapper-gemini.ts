import type { GenerateOptions, StreamChunk, TokenUsage } from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { buildOpenCodeGoGeminiRequest, streamOpenCodeGoGeminiResponse } from '../opencode-go/mapper-gemini.ts'
import type { OpenCodeGoModelEntry } from '../opencode-go/model-catalog.ts'
import type { OpenCodeGoSettings } from '../opencode-go/token-store.ts'
import { sub2ApiEffectiveReasoningEffort, type Sub2ApiModelEntry } from './model-catalog.ts'
import type { Sub2ApiSettings } from './token-store.ts'

const OPENCODE_GO_SETTINGS: OpenCodeGoSettings = {
  enabled: true,
  protocol: 'auto',
  accountProtocols: {},
  enabledModelIds: null,
  contextWindowOverrides: {},
  defaultReasoningEffort: null,
  selectedAccountId: null,
}

function openCodeGoEntry(entry: Sub2ApiModelEntry): OpenCodeGoModelEntry {
  return {
    id: entry.id, name: entry.name, description: null, canonicalId: null,
    contextWindow: entry.contextWindow, maxOutputTokens: entry.maxOutputTokens,
    reasoningEfforts: [], supportsTools: true, supportsImages: entry.supportsImages,
    training: null, zdr: null, limitedRegions: null,
    monthlyUsage: {},
    protocol: 'generate-content', apiBaseUrl: '',
  }
}

/** Native Gemini request; the Google mapper is shared with OpenCode Go. */
export function buildSub2ApiGeminiRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  entry: Sub2ApiModelEntry,
  settings: Sub2ApiSettings,
): Record<string, unknown> {
  // The shared Gemini shape has no reasoning mapping. Pinning a non-Gemini model here
  // must not silently discard an effort the caller or settings selected.
  const requested = options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort)
  const reasoning = sub2ApiEffectiveReasoningEffort(entry, settings) !== null || (requested !== undefined && requested !== '' && requested !== 'none')
  if (entry.protocol !== 'gemini' && reasoning) {
    throw new LlmError('Sub2API cannot use the Gemini protocol with reasoning effort for model "' + entry.id + '". Choose automatic routing or another protocol.', 'PROVIDER_ERROR')
  }
  return buildOpenCodeGoGeminiRequest(options, images, openCodeGoEntry(entry), OPENCODE_GO_SETTINGS, 'sub2api')
}

function sub2ApiFinish(chunk: StreamChunk): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = typeof chunk.replayState === 'object' && chunk.replayState !== null && !Array.isArray(chunk.replayState)
    ? chunk.replayState as unknown as Record<string, unknown> : {}
  const response = typeof replay.response === 'object' && replay.response !== null && !Array.isArray(replay.response)
    ? replay.response as Record<string, unknown> : {}
  return {
    ...chunk,
    replayState: { ...replay, response: { ...response, provider: 'sub2api', protocol: 'gemini' } },
  }
}

export async function* streamSub2ApiGemini(
  response: Response,
  signal: AbortSignal,
  activity?: StreamActivity,
): AsyncIterable<StreamChunk> {
  try {
    for await (const chunk of streamOpenCodeGoGeminiResponse(response, signal, activity)) {
      yield sub2ApiFinish(chunk)
    }
  } catch (error) {
    if (error instanceof LlmError) throw new LlmError(error.message.replace(/OpenCode Go/g, 'Sub2API'), error.code, { cause: error })
    throw error
  }
}

export function sub2ApiGeminiUsage(chunks: readonly StreamChunk[]): TokenUsage | null {
  let usage: TokenUsage | null = null
  for (const chunk of chunks) if (chunk.type === 'usage') usage = chunk.usage
  return usage
}
