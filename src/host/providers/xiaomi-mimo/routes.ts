import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption } from '../../common/route-http.ts'
import {
  parseBaseSettingsPatch,
  parseExtendedCacheSettingsPatch,
  registerSingleKeyRoutes,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import {
  XIAOMI_MIMO_PROVIDER_ID,
  XIAOMI_MIMO_ROUTE_PREFIX,
  isXiaomiMimoCacheTtl,
  isXiaomiMimoImageDetail,
  isXiaomiMimoReasoningEffort,
  isXiaomiMimoRegion,
  type XiaomiMimoStatusDto,
} from '../../../shared/xiaomi-mimo-contracts.ts'
import { catalogModelOptions, XIAOMI_MIMO_MODEL_CATALOG } from './model-catalog.ts'
import { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore, type XiaomiMimoSettingsPatch } from './token-store.ts'
import { PROVIDER_NAME, XIAOMI_MIMO_MAX_PIXELS, XIAOMI_MIMO_MIN_PIXELS, xiaomiMimoEndpoints } from './types.ts'
import { readXiaomiMimoCacheStats, resetXiaomiMimoCacheStats } from './cache-stats.ts'
import { readXiaomiMimoCacheHint } from './adapter.ts'
import { testXiaomiMimoConnection } from './client.ts'

const KNOWN_MODEL_IDS = new Set(XIAOMI_MIMO_MODEL_CATALOG.map(model => model.id))

export interface XiaomiMimoRouteOptions extends SingleKeyRouteOptions {}

export async function getXiaomiMimoTokenPlanWebStatus(
  store: XiaomiMimoCredentialStore,
  settingsStore: XiaomiMimoSettingsStore,
  options: XiaomiMimoRouteOptions = {},
): Promise<XiaomiMimoStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readXiaomiMimoCacheStats()
  const cacheHint = readXiaomiMimoCacheHint(undefined, settings)
  return {
    providerId: XIAOMI_MIMO_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    region: settings.region,
    baseUrl: xiaomiMimoEndpoints(settings.region).baseUrl,
    models: catalogModelOptions(settings),
    quotaSupported: false,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    cacheEnabled: settings.cacheEnabled,
    cacheTtl: settings.cacheTtl,
    thinkingSummary: settings.thinkingSummary,
    imageDetail: settings.imageDetail,
    maxPixels: settings.maxPixels,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>): XiaomiMimoSettingsPatch {
  const patch: XiaomiMimoSettingsPatch = {
    ...parseBaseSettingsPatch(body, {
      knownModelIds: () => KNOWN_MODEL_IDS,
      isReasoningEffort: isXiaomiMimoReasoningEffort,
      invalidReasoningError: 'invalid reasoning effort',
      isImageDetail: isXiaomiMimoImageDetail,
    }),
    ...parseExtendedCacheSettingsPatch(body, {
      isCacheTtl: isXiaomiMimoCacheTtl,
      minPixels: XIAOMI_MIMO_MIN_PIXELS,
      maxPixels: XIAOMI_MIMO_MAX_PIXELS,
    }),
  }
  if (body.region !== undefined) {
    if (!isXiaomiMimoRegion(body.region)) throw new Error('region must be one of cn, sgp, ams')
    patch.region = body.region
  }
  return patch
}

/** Route table mirrored by src/client/providers/xiaomi-mimo/api.ts. */
export function registerXiaomiMimoTokenPlanRoutes(
  ctx: Context,
  store: XiaomiMimoCredentialStore,
  settingsStore: XiaomiMimoSettingsStore,
  options: XiaomiMimoRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: XIAOMI_MIMO_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getXiaomiMimoTokenPlanWebStatus(store, settingsStore, options),
    resetCacheStats: resetXiaomiMimoCacheStats,
    invalidApiKeyError: () => t('sc.credentialNoApiKey', { provider: PROVIDER_NAME }),
    buildCredentials: apiKey => ({ apiKey, authenticatedAt: Date.now() }),
    parseSettingsPatch,
    testConnection: () => testXiaomiMimoConnection(store, settingsStore, options.fetchFn ?? fetch),
  })
}
