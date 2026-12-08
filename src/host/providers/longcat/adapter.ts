import { t } from '../../common/i18n/index.ts'
import { sharedPrefixGroupKey } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  DEFAULT_ASSUMED_CACHE_TTL_MS,
  SingleKeyChatAdapter,
  bindSingleKeyAdapterSpec,
  createSingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import { longcatModelOptions, resolveLongcatModel, type LongcatCatalogManager } from './model-catalog.ts'
import { LongcatCredentialStore, LongcatSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, longcatChatCompletionsUrl, longcatHeaders } from './types.ts'
import {
  assertLongcatStreamComplete,
  buildLongcatChatRequest,
  classifyLongcatFailure,
  closeLongcatStream,
  createLongcatStreamState,
  offloadOldestLongcatRequestImages,
  processLongcatStreamLine,
  readLongcatCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { longcatPromptTokens, recordLongcatCacheUsage } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

export interface LongcatAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class LongcatAdapter extends SingleKeyChatAdapter {
  constructor(
    store: LongcatCredentialStore = new LongcatCredentialStore(),
    settingsStore: LongcatSettingsStore = new LongcatSettingsStore(),
    catalog: LongcatCatalogManager,
    options: LongcatAdapterOptions = {},
  ) {
    super(bindSingleKeyAdapterSpec({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      runtime,
      readCredentials: () => store.read(),
      readSettings: () => settingsStore.read(),
      missingCredentialMessage: () => t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }),
      listCatalogOptions: async settings => {
        await catalog.restore()
        const snapshot = catalog.snapshot()
        return longcatModelOptions(snapshot.entries, settings, snapshot.source)
      },
      resolveCatalogEntry: async model => {
        await catalog.restore()
        return resolveLongcatModel(catalog.snapshot().entries, model)
      },
      beforeRequest: async () => { await catalog.restore() },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestLongcatRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials }) => ({
        url: longcatChatCompletionsUrl(),
        headers: longcatHeaders(credentials.apiKey),
        built: buildLongcatChatRequest(requestOptions, images, settings, catalog.snapshot().entries),
        groupKey: sharedPrefixGroupKey(PROVIDER_ID, requestOptions, 'longcat', 'single-key'),
        cacheTtlMs: DEFAULT_ASSUMED_CACHE_TTL_MS,
      }),
      classifyFailure: classifyLongcatFailure,
      createStreamState: meta => createLongcatStreamState(meta),
      processStreamLine: processLongcatStreamLine,
      assertStreamComplete: assertLongcatStreamComplete,
      closeStream: closeLongcatStream,
      readCacheUsage: readLongcatCacheUsage,
      recordCacheUsage: recordLongcatCacheUsage,
      promptTokens: longcatPromptTokens,
    }), options)
    // Warm the catalog from the persisted snapshot; a local read that never blocks setup.
    void catalog.restore().catch(() => undefined)
  }
}

export function readLongcatCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, DEFAULT_ASSUMED_CACHE_TTL_MS)
}
export { PROVIDER_ID, PROVIDER_NAME }
