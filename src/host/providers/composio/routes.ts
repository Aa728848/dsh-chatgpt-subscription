import type { Context } from '@deepseek-ai/cordis'
import {
  COMPOSIO_HELPER_DEFAULT_MODEL,
  COMPOSIO_MIN_CONTEXT_WINDOW,
  COMPOSIO_PROVIDER_ID,
  COMPOSIO_ROUTE_PREFIX,
  type ComposioReasoningEffort,
  type ComposioStatusDto,
} from '../../../shared/composio-contracts.ts'
import { t } from '../../common/i18n/index.ts'
import { readRouteOption } from '../../common/route-http.ts'
import {
  parseBaseSettingsPatch,
  registerSingleKeyRoutes,
  type SingleKeyRouteOptions,
} from '../_openai-chat/routes.ts'
import { testComposioArenaConnection } from './arena-client.ts'
import { catalogModelOptions, COMPOSIO_MODEL_CATALOG } from './model-catalog.ts'
import {
  ComposioCredentialStore,
  ComposioSettingsStore,
  parseComposioCredentials,
  type ComposioSettingsPatch,
} from './token-store.ts'

const KNOWN_MODEL_IDS = new Set(COMPOSIO_MODEL_CATALOG.map(model => model.id))
export interface ComposioRouteOptions extends SingleKeyRouteOptions {}

export async function getComposioWebStatus(
  store: ComposioCredentialStore,
  settingsStore: ComposioSettingsStore,
  options: ComposioRouteOptions = {},
): Promise<ComposioStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  return {
    providerId: COMPOSIO_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    serving: readRouteOption(options.serving, true),
    conflict: readRouteOption(options.conflict, null),
    quotaSupported: false,
    experimental: true,
    helperDefaultModel: COMPOSIO_HELPER_DEFAULT_MODEL,
  }
}

const REASONING_EFFORTS = new Set<ComposioReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const isComposioReasoningEffort = (value: unknown): value is ComposioReasoningEffort => typeof value === 'string' && REASONING_EFFORTS.has(value as ComposioReasoningEffort)

export function parseComposioSettingsPatch(body: Record<string, unknown>): ComposioSettingsPatch {
  const patch = parseBaseSettingsPatch(body, {
    knownModelIds: () => KNOWN_MODEL_IDS,
    isReasoningEffort: isComposioReasoningEffort,
    invalidReasoningError: 'Composio Arena returned an invalid reasoning effort',
    isImageDetail: (value): value is 'auto' => value === 'auto',
  }) as ComposioSettingsPatch
  for (const value of Object.values(patch.contextWindowOverrides ?? {})) {
    if (value !== null && value < COMPOSIO_MIN_CONTEXT_WINDOW) {
      throw new Error('context window override must leave room for the local output reservation and input margin (minimum ' + COMPOSIO_MIN_CONTEXT_WINDOW + ' tokens)')
    }
  }
  return patch
}

/** Route table mirrored by src/client/providers/composio/api.ts. */
export function registerComposioRoutes(
  ctx: Context,
  store: ComposioCredentialStore,
  settingsStore: ComposioSettingsStore,
  options: ComposioRouteOptions = {},
): () => void {
  return registerSingleKeyRoutes(ctx, {
    prefix: COMPOSIO_ROUTE_PREFIX,
    store,
    settingsStore,
    getStatus: () => getComposioWebStatus(store, settingsStore, options),
    resetCacheStats: () => {},
    invalidApiKeyError: () => t('sc.apiKeyEmpty', { provider: 'Composio Sandbox' }),
    buildCredentials: apiKey => parseComposioCredentials({ apiKey, authenticatedAt: Date.now() }),
    parseSettingsPatch: parseComposioSettingsPatch,
    testConnection: () => testComposioArenaConnection(store, options.fetchFn ?? fetch),
  })
}
