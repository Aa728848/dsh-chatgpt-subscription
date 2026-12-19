/** Vercel AI Gateway Chat Completions wire mapping. No network I/O lives here. */
import type { GenerateOptions } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import { NO_RESOLVED_IMAGES, resolveRequestImages, type AttachmentImageReader, type ResolvedRequestImages } from '../../common/request-images.ts'
import { defaultVercelTokenPassSettings, type VercelTokenPassSettings } from './token-store.ts'
import { VERCEL_TOKEN_PASS_MODEL_CATALOG, resolveVercelTokenPassModel, type VercelTokenPassModelEntry } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  classifyOpenAiChatFailure,
  createStandardChatMapper,
  parseStandardUsageWithWrite,
  type StandardModelEntry,
  type StandardParsedUsageWithWrite,
  type StandardStreamState,
} from '../_openai-chat/mapper.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImages }
export const VERCEL_TOKEN_PASS_MAX_REQUEST_IMAGE_BYTES = DEFAULT_MAX_REQUEST_IMAGE_BYTES
export interface VercelTokenPassRequestBuild { body: Record<string, unknown>; thinkingSent: boolean }
export type VercelTokenPassParsedUsage = StandardParsedUsageWithWrite
export type VercelTokenPassStreamState = StandardStreamState<VercelTokenPassParsedUsage>

function reasoningField(requested: string | null, entry: StandardModelEntry): { sent: boolean; fields: Record<string, unknown> } {
  if (requested === null || !entry.reasoningEfforts.includes(requested)) return { sent: false, fields: {} }
  return { sent: true, fields: { reasoning: { effort: requested } } }
}

/** Adapt the global marker seed to the shared mapper without relabelling foreign history. */
function withReasoningSeedIdentity(options: GenerateOptions): GenerateOptions {
  const messages = options.messages.map(message => {
    const source = isRecord(message.source) ? message.source : undefined
    const state = isRecord(source?.replayState) ? source.replayState : undefined
    const response = isRecord(state?.response) ? state.response : undefined
    if (source?.kind !== 'model' || source.provider !== PROVIDER_ID || source.model !== options.model
      || response?.kind !== REASONING_SEED_SOURCE_KIND) return message
    return {
      ...message,
      source: {
        ...source,
        replayState: {
          ...state,
          response: { ...response, provider: PROVIDER_ID, model: options.model },
        },
      },
    }
  })
  return { ...options, messages }
}

const mapper = createStandardChatMapper<VercelTokenPassParsedUsage>({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  parseUsage: raw => parseStandardUsageWithWrite(raw, false),
  emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, cacheWriteTokens: 0 }),
  cacheWriteOf: usage => usage.cacheWriteTokens,
  thinkingField: reasoningField,
})

export function buildVercelTokenPassChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  settings: VercelTokenPassSettings = defaultVercelTokenPassSettings(),
  entries: readonly VercelTokenPassModelEntry[] = VERCEL_TOKEN_PASS_MODEL_CATALOG,
): VercelTokenPassRequestBuild {
  const entry = resolveVercelTokenPassModel(entries, options.model)
  const extra = settings.cacheEnabled ? { cacheParams: { caching: 'auto' } } : {}
  const { body, thinkingSent } = mapper.buildRequest(withReasoningSeedIdentity(options), entry, images, settings, extra)
  return { body, thinkingSent }
}

export const {
  offloadOldestImages: offloadOldestVercelTokenPassRequestImages,
  parseUsage: parseVercelTokenPassUsage,
  createStreamState: createVercelTokenPassStreamState,
  feedChunk: feedVercelTokenPassChatChunk,
  streamTokenUsage: streamVercelTokenPassTokenUsage,
  closeStream: closeVercelTokenPassStream,
  processStreamLine: processVercelTokenPassStreamLine,
  assertStreamComplete: assertVercelTokenPassStreamComplete,
  readCacheUsage: readVercelTokenPassCacheUsage,
} = mapper

/** Gateway 403 may mean exhausted pass credit or no available providers, never an invalid key. */
export function classifyVercelTokenPassFailure(status: number, detail: string) {
  return classifyOpenAiChatFailure(PROVIDER_NAME, status, detail, false)
}
