import { t } from '../../common/i18n/index.ts'
import { sharedPrefixGroupKey } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  SingleKeyChatAdapter,
  bindSingleKeyAdapterSpec,
  cacheTtlToMs,
  createSingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import { catalogModelOptions, resolveXiaomiMimoModel } from './model-catalog.ts'
import { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, xiaomiMimoEndpoints, xiaomiMimoHeaders } from './types.ts'
import {
  assertXiaomiMimoStreamComplete,
  buildXiaomiMimoChatRequest,
  classifyXiaomiMimoFailure,
  closeXiaomiMimoStream,
  createXiaomiMimoStreamState,
  offloadOldestXiaomiMimoRequestImages,
  processXiaomiMimoStreamLine,
  readXiaomiMimoCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { recordXiaomiMimoCacheUsage, xiaomiMimoPromptTokens } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

export interface XiaomiMimoAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class XiaomiMimoTokenPlanAdapter extends SingleKeyChatAdapter {
  constructor(
    store: XiaomiMimoCredentialStore = new XiaomiMimoCredentialStore(),
    settingsStore: XiaomiMimoSettingsStore = new XiaomiMimoSettingsStore(),
    options: XiaomiMimoAdapterOptions = {},
  ) {
    super(bindSingleKeyAdapterSpec({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      runtime,
      readCredentials: () => store.read(),
      readSettings: () => settingsStore.read(),
      missingCredentialMessage: () => t('sc.credentialNoApiKey', { provider: PROVIDER_NAME }),
      listCatalogOptions: settings => catalogModelOptions(settings),
      resolveCatalogEntry: model => {
        const entry = resolveXiaomiMimoModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestXiaomiMimoRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials }) => {
        const ttl = cacheTtlToMs(settings.cacheTtl)
        return {
          url: xiaomiMimoEndpoints(settings.region).chatUrl,
          headers: xiaomiMimoHeaders(credentials.apiKey),
          built: buildXiaomiMimoChatRequest(requestOptions, images, settings),
          groupKey: settings.cacheEnabled
            ? sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.region, 'single-key')
            : undefined,
          coordinationTtlMs: settings.cacheEnabled ? ttl : undefined,
          cacheTtlMs: ttl,
        }
      },
      classifyFailure: classifyXiaomiMimoFailure,
      createStreamState: (meta, built) => createXiaomiMimoStreamState({
        sessionId: meta.sessionId,
        model: meta.model,
        summaryMode: built.summaryMode,
        encryptedReplays: built.encryptedReplays,
        missingEncryptedContent: built.missingEncryptedContent,
      }),
      processStreamLine: processXiaomiMimoStreamLine,
      assertStreamComplete: assertXiaomiMimoStreamComplete,
      closeStream: closeXiaomiMimoStream,
      readCacheUsage: readXiaomiMimoCacheUsage,
      recordCacheUsage: recordXiaomiMimoCacheUsage,
      promptTokens: xiaomiMimoPromptTokens,
    }), options)
  }
}

export function readXiaomiMimoCacheHint(
  sessionId: string | undefined,
  settings: { cacheEnabled: boolean; cacheTtl: '5m' | '1h' },
): { idleMs: number; totalTokens: number } | null {
  if (!settings.cacheEnabled) return null
  return runtime.readCacheHint(sessionId, cacheTtlToMs(settings.cacheTtl))
}
export { PROVIDER_ID, PROVIDER_NAME }
