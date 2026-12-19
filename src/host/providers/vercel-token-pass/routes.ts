import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption, requireSameOrigin, sendJson, sendMethodNotAllowed } from '../../common/route-http.ts'
import { parseBaseSettingsPatch, registerSingleKeyRoutes, type SingleKeyRouteOptions } from '../_openai-chat/routes.ts'
import {
  VERCEL_TOKEN_PASS_PROVIDER_ID,
  VERCEL_TOKEN_PASS_ROUTE_PREFIX,
  isVercelTokenPassImageDetail,
  isVercelTokenPassReasoningEffort,
  type VercelTokenPassCatalogDto,
  type VercelTokenPassStatusDto,
} from '../../../shared/vercel-token-pass-contracts.ts'
import {
  VERCEL_TOKEN_PASS_MODEL_CATALOG,
  vercelTokenPassModelOptions,
  type VercelTokenPassCatalogManager,
} from './model-catalog.ts'
import {
  VercelTokenPassCredentialStore,
  VercelTokenPassSettingsStore,
  parseVercelTokenPassCredentials,
  type VercelTokenPassSettingsPatch,
} from './token-store.ts'
import { readVercelTokenPassCacheStats, resetVercelTokenPassCacheStats } from './cache-stats.ts'
import { readVercelTokenPassCacheHint } from './adapter.ts'
import { testVercelTokenPassConnection } from './client.ts'
import { PROVIDER_NAME, VERCEL_AI_GATEWAY_BASE_URL } from './types.ts'

export interface VercelTokenPassRouteOptions extends SingleKeyRouteOptions {}

function knownModelIds(catalog: VercelTokenPassCatalogManager): Set<string> {
  const ids = new Set<string>(VERCEL_TOKEN_PASS_MODEL_CATALOG.map(item => item.id))
  for (const item of catalog.snapshot().entries) ids.add(item.id)
  return ids
}

function catalogDto(catalog: VercelTokenPassCatalogManager): VercelTokenPassCatalogDto {
  const snapshot = catalog.snapshot()
  return { source: snapshot.source, fetchedAt: snapshot.fetchedAt === 0 ? null : snapshot.fetchedAt, count: snapshot.entries.length }
}

export async function getVercelTokenPassWebStatus(
  store: VercelTokenPassCredentialStore,
  settingsStore: VercelTokenPassSettingsStore,
  catalog: VercelTokenPassCatalogManager,
  options: VercelTokenPassRouteOptions = {},
): Promise<VercelTokenPassStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  await catalog.restore()
  const snapshot = catalog.snapshot()
  const cacheStats = readVercelTokenPassCacheStats()
  const cacheHint = settings.cacheEnabled ? readVercelTokenPassCacheHint(undefined) : null
  return {
    providerId: VERCEL_TOKEN_PASS_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    models: vercelTokenPassModelOptions(snapshot.entries, settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    cacheEnabled: settings.cacheEnabled,
    catalog: catalogDto(catalog),
    quotaSupported: false,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: VercelTokenPassCatalogManager): VercelTokenPassSettingsPatch {
  const patch: VercelTokenPassSettingsPatch = parseBaseSettingsPatch(body, {
    knownModelIds: () => knownModelIds(catalog),
    isReasoningEffort: isVercelTokenPassReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be a supported Vercel Token Pass effort or null',
    isImageDetail: isVercelTokenPassImageDetail,
  })
  if (body.cacheEnabled !== undefined) {
    if (typeof body.cacheEnabled !== 'boolean') throw new Error('cacheEnabled must be boolean')
    patch.cacheEnabled = body.cacheEnabled
  }
  return patch
}

/** Route table mirrored by the Vercel Token Pass client API. */
export function registerVercelTokenPassRoutes(
  ctx: Context,
  store: VercelTokenPassCredentialStore,
  settingsStore: VercelTokenPassSettingsStore,
  catalog: VercelTokenPassCatalogManager,
  options: VercelTokenPassRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: VERCEL_TOKEN_PASS_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getVercelTokenPassWebStatus(store, settingsStore, catalog, options),
    resetCacheStats: resetVercelTokenPassCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }),
    buildCredentials: apiKey => parseVercelTokenPassCredentials({ apiKey, authenticatedAt: Date.now() }),
    onCredentialsSaved: () => {
      // The public catalog may change independently of the key; warm it off the request path.
      void catalog.warm(options.fetchFn ?? fetch).catch(() => undefined)
    },
    parseSettingsPatch: body => parseSettingsPatch(body, catalog),
    testConnection: () => testVercelTokenPassConnection(store, settingsStore, catalog, options.fetchFn ?? fetch),
    extraRoute: async (subpath, method, request, response) => {
      if (subpath !== 'catalog/refresh') return false
      if (method !== 'POST') { sendMethodNotAllowed(response); return true }
      if (!requireSameOrigin(request, response)) return true
      const before = catalog.fingerprint()
      await catalog.refresh(options.fetchFn ?? fetch)
      const changed = before !== catalog.fingerprint()
      if (changed) ctx.emit?.('llm/adapters-updated')
      sendJson(response, 200, { ok: true, value: { catalog: catalogDto(catalog), changed } })
      return true
    },
  })
}
