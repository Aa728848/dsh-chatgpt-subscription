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
  QIANWEN_TOKEN_PLAN_PROVIDER_ID,
  QIANWEN_TOKEN_PLAN_ROUTE_PREFIX,
  isQianwenCacheTtl,
  isQianwenImageDetail,
  isQianwenImageModel,
  isQianwenReasoningEffort,
  isQianwenVideoModel,
  type QianwenStatusDto,
} from '../../../shared/qianwen-token-plan-contracts.ts'
import { catalogModelOptions, QIANWEN_MODEL_CATALOG } from './model-catalog.ts'
import { QianwenCredentialStore, QianwenSettingsStore, type QianwenSettingsPatch } from './token-store.ts'
import { QIANWEN_MAX_PIXELS, QIANWEN_MIN_PIXELS } from './types.ts'
import { readQianwenCacheStats, resetQianwenCacheStats } from './cache-stats.ts'
import { readQianwenCacheHint } from './adapter.ts'
import { testQianwenConnection } from './client.ts'

const KNOWN_MODEL_IDS = new Set(QIANWEN_MODEL_CATALOG.map(model => model.id))

export interface QianwenRouteOptions extends SingleKeyRouteOptions {}

export async function getQianwenTokenPlanWebStatus(
  store: QianwenCredentialStore,
  settingsStore: QianwenSettingsStore,
  options: QianwenRouteOptions = {},
): Promise<QianwenStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readQianwenCacheStats()
  const cacheHint = readQianwenCacheHint(undefined, settings)
  return {
    providerId: QIANWEN_TOKEN_PLAN_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    cacheEnabled: settings.cacheEnabled,
    cacheTtl: settings.cacheTtl,
    thinkingSummary: settings.thinkingSummary,
    imageDetail: settings.imageDetail,
    maxPixels: settings.maxPixels,
    imageTools: settings.imageTools === true,
    imageModel: settings.imageModel,
    videoModel: settings.videoModel,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

export function parseQianwenSettingsPatch(body: Record<string, unknown>): QianwenSettingsPatch {
  const patch: QianwenSettingsPatch = {
    ...parseBaseSettingsPatch(body, {
      knownModelIds: () => KNOWN_MODEL_IDS,
      isReasoningEffort: isQianwenReasoningEffort,
      invalidReasoningError: 'invalid reasoning effort',
      isImageDetail: isQianwenImageDetail,
    }),
    ...parseExtendedCacheSettingsPatch(body, {
      isCacheTtl: isQianwenCacheTtl,
      minPixels: QIANWEN_MIN_PIXELS,
      maxPixels: QIANWEN_MAX_PIXELS,
    }),
  }
  if (body.imageTools !== undefined) {
    if (typeof body.imageTools !== 'boolean') throw new Error('imageTools must be a boolean')
    patch.imageTools = body.imageTools
  }
  if (body.imageModel !== undefined) {
    const value = body.imageModel
    if (value !== null && !isQianwenImageModel(value)) throw new Error('invalid image model')
    patch.imageModel = value
  }
  if (body.videoModel !== undefined) {
    const value = body.videoModel
    if (value !== null && !isQianwenVideoModel(value)) throw new Error('invalid video model')
    patch.videoModel = value
  }
  return patch
}

/** Route table mirrored by src/client/providers/qianwen-token-plan/api.ts. */
export function registerQianwenTokenPlanRoutes(
  ctx: Context,
  store: QianwenCredentialStore,
  settingsStore: QianwenSettingsStore,
  options: QianwenRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: QIANWEN_TOKEN_PLAN_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getQianwenTokenPlanWebStatus(store, settingsStore, options),
    resetCacheStats: resetQianwenCacheStats,
    invalidApiKeyError: () => t('qwen.invalidApiKey'),
    buildCredentials: apiKey => ({ apiKey, authenticatedAt: Date.now() }),
    parseSettingsPatch: parseQianwenSettingsPatch,
    testConnection: () => testQianwenConnection(store, options.fetchFn ?? fetch),
  })
}
