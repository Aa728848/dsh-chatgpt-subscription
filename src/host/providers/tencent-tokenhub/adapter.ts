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
import { catalogModelOptions, resolveTokenHubModel } from './model-catalog.ts'
import { TokenHubCredentialStore, TokenHubSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME, tokenhubChatCompletionsUrl, tokenhubHeaders } from './types.ts'
import {
  assertTokenHubStreamComplete,
  buildTokenHubChatRequest,
  classifyTokenHubFailure,
  closeTokenHubStream,
  createTokenHubStreamState,
  offloadOldestTokenHubRequestImages,
  processTokenHubStreamLine,
  readTokenHubCacheUsage,
  resolveRequestImages,
  tokenhubCacheFieldRejected,
} from './mapper.ts'
import { recordTokenHubCacheUsage, tokenhubPromptTokens } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)
/** Process-local latches keyed by deployment once `/plan/v3` refuses `prompt_cache_options`. */
const rejectedCacheParamDeployments = new Set<string>()

function tokenhubCacheParams(override: PromptCacheOverride | undefined, deployment: string): Record<string, unknown> {
  const policy = promptCachePolicyOf(PROVIDER_ID, override)
  return policy.mode === 'none' || rejectedCacheParamDeployments.has(deployment) ? {} : { prompt_cache_options: { mode: 'implicit', ttl: '5m' } }
}

export interface TokenHubAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class TencentTokenHubAdapter extends SingleKeyChatAdapter {
  constructor(
    store: TokenHubCredentialStore = new TokenHubCredentialStore(),
    settingsStore: TokenHubSettingsStore = new TokenHubSettingsStore(),
    options: TokenHubAdapterOptions = {},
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
        const entry = resolveTokenHubModel(model)
        return { ...entry, contextWindow: entry.defaultContextWindow }
      },
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestTokenHubRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials, promptCache }) => {
        const groupKey = sharedPrefixGroupKey(PROVIDER_ID, requestOptions, settings.deployment, 'single-key')
        const cacheParams = tokenhubCacheParams(promptCache, settings.deployment)
        const built = buildTokenHubChatRequest(requestOptions, images, settings, cacheParams)
        return {
          url: tokenhubChatCompletionsUrl(settings.deployment),
          headers: tokenhubHeaders(credentials.apiKey),
          built,
          groupKey,
          cacheTtlMs: DEFAULT_ASSUMED_CACHE_TTL_MS,
          ...(Object.keys(cacheParams).length === 0 ? {} : {
            cacheFieldFallback: {
              isRejected: tokenhubCacheFieldRejected,
              markRejected: () => { rejectedCacheParamDeployments.add(settings.deployment) },
              rebuildBody: () => buildTokenHubChatRequest(requestOptions, images, settings).body,
            },
          }),
        }
      },
      classifyFailure: classifyTokenHubFailure,
      createStreamState: meta => createTokenHubStreamState(meta),
      processStreamLine: processTokenHubStreamLine,
      assertStreamComplete: assertTokenHubStreamComplete,
      closeStream: closeTokenHubStream,
      readCacheUsage: readTokenHubCacheUsage,
      recordCacheUsage: recordTokenHubCacheUsage,
      promptTokens: tokenhubPromptTokens,
    }), options)
  }
}

export function readTokenHubCacheHint(sessionId: string | undefined): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, DEFAULT_ASSUMED_CACHE_TTL_MS)
}
export { PROVIDER_ID, PROVIDER_NAME }
