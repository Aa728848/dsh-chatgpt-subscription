import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption, requireSameOrigin, sendJson, sendMethodNotAllowed } from '../../common/route-http.ts'
import {
  parseBaseSettingsPatch,
  registerSingleKeyRoutes,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import {
  LONGCAT_PROVIDER_ID,
  LONGCAT_ROUTE_PREFIX,
  isLongcatImageDetail,
  isLongcatReasoningEffort,
  type LongcatCatalogDto,
  type LongcatStatusDto,
} from '../../../shared/longcat-contracts.ts'
import { LONGCAT_MODEL_CATALOG, longcatModelOptions, type LongcatCatalogManager } from './model-catalog.ts'
import { LongcatCredentialStore, LongcatSettingsStore, parseLongcatCredentials, type LongcatSettingsPatch } from './token-store.ts'
import { readLongcatCacheStats, resetLongcatCacheStats } from './cache-stats.ts'
import { readLongcatCacheHint } from './adapter.ts'
import { testLongcatConnection } from './client.ts'

export interface LongcatRouteOptions extends SingleKeyRouteOptions {}

/** The model ids a settings patch may name: the live catalog plus the bundled table. */
function knownModelIds(catalog: LongcatCatalogManager): Set<string> {
  const ids = new Set<string>(LONGCAT_MODEL_CATALOG.map(item => item.id))
  for (const item of catalog.snapshot().entries) ids.add(item.id)
  return ids
}

function catalogDto(catalog: LongcatCatalogManager): LongcatCatalogDto {
  const snapshot = catalog.snapshot()
  return { source: snapshot.source, fetchedAt: snapshot.fetchedAt === 0 ? null : snapshot.fetchedAt, count: snapshot.entries.length }
}

export async function getLongcatWebStatus(
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  options: LongcatRouteOptions = {},
): Promise<LongcatStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  await catalog.restore()
  const snapshot = catalog.snapshot()
  const cacheStats = readLongcatCacheStats()
  const cacheHint = readLongcatCacheHint(undefined)
  return {
    providerId: LONGCAT_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    models: longcatModelOptions(snapshot.entries, settings, snapshot.source),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    catalog: catalogDto(catalog),
    quotaSupported: false,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: LongcatCatalogManager): LongcatSettingsPatch {
  return parseBaseSettingsPatch(body, {
    knownModelIds: () => knownModelIds(catalog),
    isReasoningEffort: isLongcatReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be none, high or null',
    isImageDetail: isLongcatImageDetail,
  })
}

/** Route table mirrored by src/client/providers/longcat/api.ts. */
export function registerLongcatRoutes(
  ctx: Context,
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  options: LongcatRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: LONGCAT_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getLongcatWebStatus(store, settingsStore, catalog, options),
    resetCacheStats: resetLongcatCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: 'LongCat' }),
    buildCredentials: apiKey => parseLongcatCredentials({ apiKey, authenticatedAt: Date.now() }),
    onCredentialsSaved: credentials => {
      // A new key may be on another plan; the next listing is fetched, not awaited.
      void catalog.warm(credentials.apiKey, options.fetchFn ?? fetch).catch(() => undefined)
    },
    parseSettingsPatch: body => parseSettingsPatch(body, catalog),
    testConnection: () => testLongcatConnection(store, settingsStore, catalog, options.fetchFn ?? fetch),
    extraRoute: async (subpath, method, request, response) => {
      if (subpath !== 'catalog/refresh') return false
      if (method !== 'POST') { sendMethodNotAllowed(response); return true }
      if (!requireSameOrigin(request, response)) return true
      const credentials = await store.read()
      if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'LongCat' }))
      const before = catalog.fingerprint()
      await catalog.refresh(credentials.apiKey, options.fetchFn ?? fetch)
      const changed = before !== catalog.fingerprint()
      // Only an actual id change rebuilds the picker; a repeat poll of the same listing does not.
      if (changed) ctx.emit?.('llm/adapters-updated')
      sendJson(response, 200, { ok: true, value: { catalog: catalogDto(catalog), changed } })
      return true
    },
  })
}
