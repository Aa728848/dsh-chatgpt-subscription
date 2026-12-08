import { t } from '../../common/i18n/index.ts'
import { sharedPrefixGroupKey } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  DEFAULT_ASSUMED_CACHE_TTL_MS,
  SingleKeyChatAdapter,
  bindSingleKeyAdapterSpec,
  createSingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import { catalogModelOptions, resolveArkModel } from './model-catalog.ts'
import { ArkCredentialStore, ArkSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, arkChatCompletionsUrl, arkHeaders } from './types.ts'
import {
  arkCacheFieldRejected,
  assertArkStreamComplete,
  buildArkChatRequest,
  classifyArkFailure,
  closeArkStream,
  createArkStreamState,
  offloadOldestArkRequestImages,
  processArkStreamLine,
  readArkCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { arkPromptTokens, recordArkCacheUsage } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)
/** Process-local latches keyed by plan endpoint once it refuses `prompt_cache_key`. */
const rejectedCacheKeyPlans = new Set<string>()

/** Reuses the unreadable prefix group key as `prompt_cache_key` so both mechanisms pin the same prefix. */
function arkCacheParams(override: PromptCacheOverride | undefined, plan: string, groupKey: string | undefined): Record<string, unknown> {
  const policy = promptCachePolicyOf(PROVIDER_ID, override)
  if (groupKey === undefined || policy.mode === 'none' || rejectedCacheKeyPlans.has(plan)) return {}
  return { prompt_cache_key: groupKey }
}

export interface ArkAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class VolcengineArkAdapter extends SingleKeyChatAdapter {
  constructor(
    store: ArkCredentialStore = new ArkCredentialStore(),
    settingsStore: ArkSettingsStore = new ArkSettingsStore(),
    options: ArkAdapterOptions = {},
  ) {
    super(bindSingleKeyAdapterSpec({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      runtime,
      readCredentials: () => store.read(),
      readSettings: () => settingsStore.read(),
      missingCredentialMessage: () => t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }),
      listCatalogOptions: settings => catalogModelOptions(settings),
      resolveCatalogEntry: model => {
        const entry = resolveArkModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestArkRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials, promptCache }) => {
        const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.plan, 'single-key')
        const cacheParams = arkCacheParams(promptCache, settings.plan, groupKey)
        const built = buildArkChatRequest(requestOptions, images, settings, cacheParams)
        return {
          url: arkChatCompletionsUrl(settings.plan),
          headers: arkHeaders(credentials.apiKey),
          built,
          groupKey,
          cacheTtlMs: DEFAULT_ASSUMED_CACHE_TTL_MS,
          ...(Object.keys(cacheParams).length === 0 ? {} : {
            cacheFieldFallback: {
              isRejected: arkCacheFieldRejected,
              markRejected: () => { rejectedCacheKeyPlans.add(settings.plan) },
              rebuildBody: () => buildArkChatRequest(requestOptions, images, settings).body,
            },
          }),
        }
      },
      classifyFailure: classifyArkFailure,
      createStreamState: meta => createArkStreamState(meta),
      processStreamLine: processArkStreamLine,
      assertStreamComplete: assertArkStreamComplete,
      closeStream: closeArkStream,
      readCacheUsage: readArkCacheUsage,
      recordCacheUsage: recordArkCacheUsage,
      promptTokens: arkPromptTokens,
    }), options)
  }
}

export function readArkCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, DEFAULT_ASSUMED_CACHE_TTL_MS)
}
export { PROVIDER_ID, PROVIDER_NAME }
