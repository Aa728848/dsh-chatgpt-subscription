import { t } from '../../common/i18n/index.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { sharedPrefixGroupKey } from '../../common/prefix-stability.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { AttachmentImageReader } from '../../common/request-images.ts'
import {
  SingleKeyChatAdapter,
  bindSingleKeyAdapterSpec,
  createSingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import { resolveVercelTokenPassModel, vercelTokenPassModelOptions, VercelTokenPassCatalogManager } from './model-catalog.ts'
import { VercelTokenPassCredentialStore, VercelTokenPassSettingsStore } from './token-store.ts'
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  VERCEL_AI_GATEWAY_CHAT_URL,
  VERCEL_TOKEN_PASS_DEFAULT_CACHE_TTL_MS,
  vercelTokenPassHeaders,
} from './types.ts'
import {
  assertVercelTokenPassStreamComplete,
  buildVercelTokenPassChatRequest,
  classifyVercelTokenPassFailure,
  closeVercelTokenPassStream,
  createVercelTokenPassStreamState,
  offloadOldestVercelTokenPassRequestImages,
  processVercelTokenPassStreamLine,
  readVercelTokenPassCacheUsage,
  resolveRequestImages,
} from './mapper.ts'
import { recordVercelTokenPassCacheUsage, vercelTokenPassPromptTokens } from './cache-stats.ts'

const runtime = createSingleKeyAdapterRuntime(PROVIDER_ID)

function requireFeaturedModel<T extends { described: boolean }>(entry: T): T {
  if (!entry.described) {
    throw new LlmError(PROVIDER_NAME + ' model is not a documented featured model; refusing possible pay-as-you-go routing.', 'NOT_FOUND')
  }
  return entry
}

export interface VercelTokenPassAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  promptCache?: PromptCacheOverride
}

export class VercelTokenPassAdapter extends SingleKeyChatAdapter {
  constructor(
    store: VercelTokenPassCredentialStore = new VercelTokenPassCredentialStore(),
    settingsStore: VercelTokenPassSettingsStore = new VercelTokenPassSettingsStore(),
    catalog: VercelTokenPassCatalogManager = new VercelTokenPassCatalogManager(),
    options: VercelTokenPassAdapterOptions = {},
  ) {
    let pendingRestore: Promise<void> | undefined
    const restoreCatalog = (): Promise<void> => {
      pendingRestore ??= catalog.restore()
      return pendingRestore
    }
    super(bindSingleKeyAdapterSpec({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      runtime,
      readCredentials: () => store.read(),
      readSettings: () => settingsStore.read(),
      missingCredentialMessage: () => t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }),
      listCatalogOptions: async settings => {
        await restoreCatalog()
        return vercelTokenPassModelOptions(catalog.snapshot().entries, settings)
      },
      resolveCatalogEntry: async model => {
        await restoreCatalog()
        return requireFeaturedModel(resolveVercelTokenPassModel(catalog.snapshot().entries, model))
      },
      beforeRequest: restoreCatalog,
      resolveImages: resolveRequestImages,
      offloadOldestImages: offloadOldestVercelTokenPassRequestImages,
      prepareRequest: ({ requestOptions, images, settings, credentials }) => {
        const snapshot = catalog.snapshot()
        const entry = requireFeaturedModel(resolveVercelTokenPassModel(snapshot.entries, requestOptions.model))
        const cacheEnabled = settings.cacheEnabled
        return {
          url: VERCEL_AI_GATEWAY_CHAT_URL,
          headers: vercelTokenPassHeaders(credentials.apiKey, requestOptions.sessionId),
          built: buildVercelTokenPassChatRequest(requestOptions, images, settings, snapshot.entries),
          groupKey: cacheEnabled ? sharedPrefixGroupKey(PROVIDER_ID, requestOptions, 'vercel', 'single-key') : undefined,
          coordinationTtlMs: cacheEnabled ? entry.cacheTtlMs : undefined,
          cacheTtlMs: entry.cacheTtlMs,
        }
      },
      classifyFailure: classifyVercelTokenPassFailure,
      createStreamState: meta => createVercelTokenPassStreamState(meta),
      processStreamLine: processVercelTokenPassStreamLine,
      assertStreamComplete: assertVercelTokenPassStreamComplete,
      closeStream: closeVercelTokenPassStream,
      readCacheUsage: readVercelTokenPassCacheUsage,
      recordCacheUsage: recordVercelTokenPassCacheUsage,
      promptTokens: vercelTokenPassPromptTokens,
    }), options)
    // Rehydrate from the local snapshot without blocking plugin setup.
    void restoreCatalog().catch(() => undefined)
  }
}

export function readVercelTokenPassCacheHint(
  sessionId: string | undefined,
  ttlMs: number = VERCEL_TOKEN_PASS_DEFAULT_CACHE_TTL_MS,
): { idleMs: number; totalTokens: number } | null {
  return runtime.readCacheHint(sessionId, ttlMs)
}
export { PROVIDER_ID, PROVIDER_NAME }
