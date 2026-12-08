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
import { catalogModelOptions, resolveQianfanModel } from './model-catalog.ts'
import { QianfanCredentialStore, QianfanSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, qianfanChatCompletionsUrl, qianfanHeaders } from './types.ts'
import {
  assertQianfanStreamComplete,
  buildQianfanChatRequest,
  classifyQianfanFailure,
  closeQianfanStream,
  createQianfanStreamState,
  offloadOldestQianfanRequestImages,
  processQianfanStreamLine,
  readQianfanCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { qianfanPromptTokens, recordQianfanCacheUsage } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

export interface QianfanAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class QianfanTokenPlanAdapter extends SingleKeyChatAdapter {
  constructor(
    store: QianfanCredentialStore = new QianfanCredentialStore(),
    settingsStore: QianfanSettingsStore = new QianfanSettingsStore(),
    options: QianfanAdapterOptions = {},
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
        const entry = resolveQianfanModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestQianfanRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials }) => ({
        url: qianfanChatCompletionsUrl(settings.deployment),
        headers: qianfanHeaders(credentials.apiKey),
        built: buildQianfanChatRequest(requestOptions, images, settings),
        groupKey: sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.deployment, 'single-key'),
        cacheTtlMs: DEFAULT_ASSUMED_CACHE_TTL_MS,
      }),
      classifyFailure: classifyQianfanFailure,
      createStreamState: meta => createQianfanStreamState(meta),
      processStreamLine: processQianfanStreamLine,
      assertStreamComplete: assertQianfanStreamComplete,
      closeStream: closeQianfanStream,
      readCacheUsage: readQianfanCacheUsage,
      recordCacheUsage: recordQianfanCacheUsage,
      promptTokens: qianfanPromptTokens,
    }), options)
  }
}

export function readQianfanCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, DEFAULT_ASSUMED_CACHE_TTL_MS)
}
export { PROVIDER_ID, PROVIDER_NAME }
