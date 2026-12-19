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
  ALIBABA_TOKEN_PLAN_PROVIDER_ID,
  ALIBABA_TOKEN_PLAN_ROUTE_PREFIX,
  isAtpDeploymentId,
  isAtpImageDetail,
  isAtpReasoningEffort,
  type AtpQuotaDto,
  type AtpStatusDto,
} from '../../../shared/alibaba-token-plan-contracts.ts'
import { ATP_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import {
  AtpCredentialStore,
  AtpSettingsStore,
  parseAtpCredentials,
  type AtpCredentials,
  type AtpSettingsPatch,
} from './token-store.ts'
import { readAtpCacheStats, resetAtpCacheStats } from './cache-stats.ts'
import { readAtpCacheHint } from './adapter.ts'
import { testAtpConnection } from './client.ts'
import { atpQuotaReadable, fetchAtpDeploymentQuota, hasAccessKey, type AtpQuotaFetchOptions } from './quota.ts'

const KNOWN_MODEL_IDS = new Set(ATP_MODEL_CATALOG.map(model => model.id))

const ACCESS_KEY_CONFIG: KeyPairRouteConfig<AtpCredentials> = {
  path: 'access-key',
  idField: 'accessKeyId',
  secretField: 'secretAccessKey',
  missingApiKeyError: '先保存套餐 API Key，再单独保存 AccessKey。',
  pairOptionalError: 'AccessKey ID 与 Secret 必须成对提供，或都不提供。',
  pairRequiredError: 'AccessKey ID 与 Secret 必须成对填写。',
}

export interface AtpRouteOptions extends SingleKeyRouteOptions {
  /** Injected clock and region, for tests and for a deployment outside cn-beijing. */
  quota?: Omit<AtpQuotaFetchOptions, 'fetchFn'>
}

export async function getAlibabaTokenPlanWebStatus(
  store: AtpCredentialStore,
  settingsStore: AtpSettingsStore,
  options: AtpRouteOptions = {},
): Promise<AtpStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readAtpCacheStats()
  const cacheHint = readAtpCacheHint(undefined)
  return {
    providerId: ALIBABA_TOKEN_PLAN_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    accessKeyConfigured: hasAccessKey(credentials),
    storagePath: store.path(),
    deployment: settings.deployment,
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    explicitCache: settings.explicitCache,
    quotaReadable: atpQuotaReadable(settings.deployment),
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
  }
}

/**
 * The deployment's windows, or null when the account holds no AccessKey pair. Null is the
 * placeholder: a card that says why it is empty, never a bar at 0%.
 */
export async function readAlibabaTokenPlanQuota(
  store: AtpCredentialStore,
  settingsStore: AtpSettingsStore,
  options: AtpRouteOptions = {},
): Promise<AtpQuotaDto | null> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  if (credentials === null || !hasAccessKey(credentials)) return null
  return fetchAtpDeploymentQuota(credentials, settings.deployment, {
    ...options.quota,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
}

function parseSettingsPatch(body: Record<string, unknown>): AtpSettingsPatch {
  const patch: AtpSettingsPatch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isAtpReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be a documented reasoning effort or null',
    isImageDetail: isAtpImageDetail,
  })
  if (body.explicitCache !== undefined) {
    if (typeof body.explicitCache !== 'boolean') throw new Error('explicitCache must be boolean')
    patch.explicitCache = body.explicitCache
  }
  if (body.deployment !== undefined) {
    if (!isAtpDeploymentId(body.deployment)) throw new Error('deployment must be bailian, alibaba or qwencloud')
    patch.deployment = body.deployment
  }
  return patch
}

/** Route table mirrored by src/client/providers/alibaba-token-plan/api.ts. */
export function registerAlibabaTokenPlanRoutes(
  ctx: Context,
  store: AtpCredentialStore,
  settingsStore: AtpSettingsStore,
  options: AtpRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: ALIBABA_TOKEN_PLAN_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getAlibabaTokenPlanWebStatus(store, settingsStore, options),
    resetCacheStats: resetAtpCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: 'Alibaba Token Plan' }),
    buildCredentials: (apiKey, body) => buildKeyPairCredentials(apiKey, body, ACCESS_KEY_CONFIG, parseAtpCredentials),
    parseSettingsPatch,
    testConnection: () => testAtpConnection(store, settingsStore, options.fetchFn ?? fetch),
    readQuota: () => readAlibabaTokenPlanQuota(store, settingsStore, options),
    keyPair: ACCESS_KEY_CONFIG,
  })
}
