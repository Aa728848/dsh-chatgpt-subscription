import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption } from '../../common/route-http.ts'
import {
  parseBaseSettingsPatch,
  registerSingleKeyRoutes,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import {
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_ROUTE_PREFIX,
  isQianfanDeploymentId,
  isQianfanImageDetail,
  isQianfanReasoningEffort,
  type QianfanStatusDto,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { QIANFAN_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import { QianfanCredentialStore, QianfanSettingsStore, parseQianfanCredentials, type QianfanSettingsPatch } from './token-store.ts'
import { readQianfanCacheStats, resetQianfanCacheStats } from './cache-stats.ts'
import { readQianfanCacheHint } from './adapter.ts'
import { testQianfanConnection } from './client.ts'

const KNOWN_MODEL_IDS = new Set(QIANFAN_MODEL_CATALOG.map(model => model.id))

export interface QianfanRouteOptions extends SingleKeyRouteOptions {}

export async function getQianfanTokenPlanWebStatus(
  store: QianfanCredentialStore,
  settingsStore: QianfanSettingsStore,
  options: QianfanRouteOptions = {},
): Promise<QianfanStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readQianfanCacheStats()
  const cacheHint = readQianfanCacheHint(undefined)
  return {
    providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    deployment: settings.deployment,
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    quotaSupported: false,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>): QianfanSettingsPatch {
  const patch: QianfanSettingsPatch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isQianfanReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be none, low, medium, high, max or null',
    isImageDetail: isQianfanImageDetail,
  })
  if (body.deployment !== undefined) {
    if (!isQianfanDeploymentId(body.deployment)) throw new Error('deployment must be personal or team')
    patch.deployment = body.deployment
  }
  return patch
}

/** Route table mirrored by src/client/providers/qianfan-token-plan/api.ts. */
export function registerQianfanTokenPlanRoutes(
  ctx: Context,
  store: QianfanCredentialStore,
  settingsStore: QianfanSettingsStore,
  options: QianfanRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: QIANFAN_TOKEN_PLAN_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getQianfanTokenPlanWebStatus(store, settingsStore, options),
    resetCacheStats: resetQianfanCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: 'Baidu Qianfan Token Plan' }),
    buildCredentials: apiKey => parseQianfanCredentials({ apiKey, authenticatedAt: Date.now() }),
    parseSettingsPatch,
    testConnection: () => testQianfanConnection(store, settingsStore, options.fetchFn ?? fetch),
  })
}
