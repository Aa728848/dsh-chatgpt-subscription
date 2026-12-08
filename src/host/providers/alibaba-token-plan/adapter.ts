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
import { catalogModelOptions, resolveAtpModel } from './model-catalog.ts'
import { AtpCredentialStore, AtpSettingsStore, type AtpSettings } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, atpChatCompletionsUrl, atpHeaders } from './types.ts'
import {
  assertAtpStreamComplete,
  buildAtpChatRequest,
  classifyAtpFailure,
  closeAtpStream,
  createAtpStreamState,
  offloadOldestAtpRequestImages,
  processAtpStreamLine,
  readAtpCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { atpPromptTokens, recordAtpCacheUsage } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

export interface AtpAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

/** Explicit prefix-cache markers are opt-in because plan-endpoint support has not been observed. */
export function atpExplicitCacheEnabled(
  settings: Pick<AtpSettings, 'explicitCache'>,
  override: PromptCacheOverride | undefined,
): boolean {
  return settings.explicitCache || promptCachePolicyOf(PROVIDER_ID, override).mode === 'explicit'
}

export class AlibabaTokenPlanAdapter extends SingleKeyChatAdapter {
  constructor(
    store: AtpCredentialStore = new AtpCredentialStore(),
    settingsStore: AtpSettingsStore = new AtpSettingsStore(),
    options: AtpAdapterOptions = {},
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
        const entry = resolveAtpModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestAtpRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials, promptCache }) => ({
        url: atpChatCompletionsUrl(settings.deployment),
        headers: atpHeaders(credentials.apiKey),
        built: buildAtpChatRequest(requestOptions, images, settings, atpExplicitCacheEnabled(settings, promptCache)),
        groupKey: sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.deployment, 'single-key'),
        cacheTtlMs: DEFAULT_ASSUMED_CACHE_TTL_MS,
      }),
      classifyFailure: classifyAtpFailure,
      createStreamState: meta => createAtpStreamState(meta),
      processStreamLine: processAtpStreamLine,
      assertStreamComplete: assertAtpStreamComplete,
      closeStream: closeAtpStream,
      readCacheUsage: readAtpCacheUsage,
      recordCacheUsage: recordAtpCacheUsage,
      promptTokens: atpPromptTokens,
    }), options)
  }
}

export function readAtpCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, DEFAULT_ASSUMED_CACHE_TTL_MS)
}
export { PROVIDER_ID, PROVIDER_NAME }
