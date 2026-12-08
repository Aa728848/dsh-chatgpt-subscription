import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption } from '../../common/route-http.ts'
import {
  buildKeyPairCredentials,
  parseBaseSettingsPatch,
  registerSingleKeyRoutes,
  type KeyPairRouteConfig,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import {
  VOLCENGINE_ARK_PROVIDER_ID,
  VOLCENGINE_ARK_ROUTE_PREFIX,
  isArkImageDetail,
  isArkPlanId,
  isArkReasoningEffort,
  type ArkQuotaDto,
  type ArkStatusDto,
} from '../../../shared/volcengine-ark-contracts.ts'
import { ARK_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import {
  ArkCredentialStore,
  ArkSettingsStore,
  parseArkCredentials,
  type ArkCredentials,
  type ArkSettingsPatch,
} from './token-store.ts'
import { readArkCacheStats, resetArkCacheStats } from './cache-stats.ts'
import { readArkCacheHint } from './adapter.ts'
import { testArkConnection } from './client.ts'
import { fetchArkPlanQuota, hasAccessKey, type ArkQuotaFetchOptions } from './quota.ts'

const KNOWN_MODEL_IDS = new Set(ARK_MODEL_CATALOG.map(model => model.id))

const ACCESS_KEY_CONFIG: KeyPairRouteConfig<ArkCredentials> = {
  path: 'access-key',
  idField: 'accessKeyId',
  secretField: 'secretAccessKey',
  missingApiKeyError: '先保存套餐 API Key，再单独保存 AccessKey。',
  pairOptionalError: 'AccessKey ID 与 Secret 必须成对提供，或都不提供。',
  pairRequiredError: 'AccessKey ID 与 Secret 必须成对填写。',
}

export interface ArkRouteOptions extends SingleKeyRouteOptions {
  /** Injected clock and region, for tests and for a deployment outside cn-beijing. */
  quota?: Omit<ArkQuotaFetchOptions, 'fetchFn'>
}

export async function getVolcengineArkWebStatus(
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): Promise<ArkStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readArkCacheStats()
  const cacheHint = readArkCacheHint(undefined)
  return {
    providerId: VOLCENGINE_ARK_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    accessKeyConfigured: hasAccessKey(credentials),
    storagePath: store.path(),
    plan: settings.plan,
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

/**
 * The plan's windows, or null when the account holds no AccessKey pair. Null is the
 * placeholder: a card that says why it is empty, never a bar at 0%.
 */
export async function readVolcengineArkQuota(
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): Promise<ArkQuotaDto | null> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  if (credentials === null || !hasAccessKey(credentials)) return null
  return fetchArkPlanQuota(credentials, settings.plan, {
    ...options.quota,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
}

function parseSettingsPatch(body: Record<string, unknown>): ArkSettingsPatch {
  const patch: ArkSettingsPatch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isArkReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be none, high or null',
    isImageDetail: isArkImageDetail,
  })
  if (body.plan !== undefined) {
    if (!isArkPlanId(body.plan)) throw new Error('plan must be coding or agent')
    patch.plan = body.plan
  }
  return patch
}

/** Route table mirrored by src/client/providers/volcengine-ark/api.ts. */
export function registerVolcengineArkRoutes(
  ctx: Context,
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: VOLCENGINE_ARK_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getVolcengineArkWebStatus(store, settingsStore, options),
    resetCacheStats: resetArkCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: 'Volcengine Ark' }),
    buildCredentials: (apiKey, body) => buildKeyPairCredentials(apiKey, body, ACCESS_KEY_CONFIG, parseArkCredentials),
    parseSettingsPatch,
    testConnection: () => testArkConnection(store, settingsStore, options.fetchFn ?? fetch),
    readQuota: () => readVolcengineArkQuota(store, settingsStore, options),
    keyPair: ACCESS_KEY_CONFIG,
  })
}
