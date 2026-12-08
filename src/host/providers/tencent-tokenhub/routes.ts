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
  TENCENT_TOKENHUB_PROVIDER_ID,
  TENCENT_TOKENHUB_ROUTE_PREFIX,
  isTokenHubDeployment,
  isTokenHubImageDetail,
  isTokenHubReasoningEffort,
  type TokenHubQuotaDto,
  type TokenHubStatusDto,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import { TOKENHUB_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import {
  TokenHubCredentialStore,
  TokenHubSettingsStore,
  parseTokenHubCredentials,
  type TokenHubCredentials,
  type TokenHubSettingsPatch,
} from './token-store.ts'
import { readTokenHubCacheStats, resetTokenHubCacheStats } from './cache-stats.ts'
import { readTokenHubCacheHint } from './adapter.ts'
import { testTokenHubConnection } from './client.ts'
import { fetchTokenHubPlanQuota, hasSecretKey, type TokenHubQuotaFetchOptions } from './quota.ts'

const KNOWN_MODEL_IDS = new Set(TOKENHUB_MODEL_CATALOG.map(model => model.id))

const SECRET_KEY_CONFIG: KeyPairRouteConfig<TokenHubCredentials> = {
  path: 'secret-key',
  idField: 'secretId',
  secretField: 'secretKey',
  missingApiKeyError: '先保存套餐 API Key，再单独保存 SecretId / SecretKey。',
  pairOptionalError: 'SecretId 与 SecretKey 必须成对提供，或都不提供。',
  pairRequiredError: 'SecretId 与 SecretKey 必须成对填写。',
}

export interface TokenHubRouteOptions extends SingleKeyRouteOptions {
  /** Injected clock and region, for tests and for a deployment outside cn-beijing. */
  quota?: Omit<TokenHubQuotaFetchOptions, 'fetchFn'>
}

export async function getTencentTokenHubWebStatus(
  store: TokenHubCredentialStore,
  settingsStore: TokenHubSettingsStore,
  options: TokenHubRouteOptions = {},
): Promise<TokenHubStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readTokenHubCacheStats()
  const cacheHint = readTokenHubCacheHint(undefined)
  return {
    providerId: TENCENT_TOKENHUB_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    secretKeyConfigured: hasSecretKey(credentials),
    storagePath: store.path(),
    deployment: settings.deployment,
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
 * The plan's windows, or null when the account holds no SecretId / SecretKey pair.
 * Null is the placeholder: a card that says why it is empty, never a bar at 0%.
 */
export async function readTencentTokenHubQuota(
  store: TokenHubCredentialStore,
  settingsStore: TokenHubSettingsStore,
  options: TokenHubRouteOptions = {},
): Promise<TokenHubQuotaDto | null> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  if (credentials === null || !hasSecretKey(credentials)) return null
  return fetchTokenHubPlanQuota(credentials, settings.deployment, {
    ...options.quota,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
}

function parseSettingsPatch(body: Record<string, unknown>): TokenHubSettingsPatch {
  const patch: TokenHubSettingsPatch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isTokenHubReasoningEffort,
    invalidReasoningError: 'defaultReasoningEffort must be none, high or null',
    isImageDetail: isTokenHubImageDetail,
  })
  if (body.deployment !== undefined) {
    if (!isTokenHubDeployment(body.deployment)) throw new Error('deployment must be cn or intl')
    patch.deployment = body.deployment
  }
  return patch
}

/** Route table mirrored by src/client/providers/tencent-tokenhub/api.ts. */
export function registerTencentTokenHubRoutes(
  ctx: Context,
  store: TokenHubCredentialStore,
  settingsStore: TokenHubSettingsStore,
  options: TokenHubRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: TENCENT_TOKENHUB_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getTencentTokenHubWebStatus(store, settingsStore, options),
    resetCacheStats: resetTokenHubCacheStats,
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: '腾讯 TokenHub' }),
    buildCredentials: (apiKey, body) => buildKeyPairCredentials(apiKey, body, SECRET_KEY_CONFIG, parseTokenHubCredentials),
    parseSettingsPatch,
    testConnection: () => testTokenHubConnection(store, settingsStore, options.fetchFn ?? fetch),
    readQuota: () => readTencentTokenHubQuota(store, settingsStore, options),
    keyPair: SECRET_KEY_CONFIG,
  })
}
