import type { Context } from '@deepseek-ai/cordis'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  CHATGPT_API_PROVIDER_ID,
  CHATGPT_API_ROUTE_PREFIX,
  isChatGptApiCacheTtl,
  isChatGptApiReasoningEffort,
  isChatGptApiReasoningSummary,
  isChatGptApiVerbosity,
  normalizeChatGptApiBaseUrl,
  type ChatGptApiStatusDto,
} from '../../../shared/chatgpt-api-contracts.ts'
import {
  parseCommonPooledSettingsPatch,
  readRouteOption,
  registerPooledApiRoutes,
  requireBooleanField,
  warmPooledApiCatalogOnStartup,
} from '../_shared/pooled-api-routes.ts'
import type { ChatGptApiCatalogManager } from './catalog-manager.ts'
import { testChatGptApiConnection } from './client.ts'
import { chatGptApiModelOptions } from './model-catalog.ts'
import { ChatGptApiAccountPool, chatGptApiAccountKey } from './account-pool.ts'
import type { ChatGptApiSettingsPatch, ChatGptApiSettingsStore } from './token-store.ts'
import type { ChatGptApiCacheStats } from './cache-stats.ts'

export interface ChatGptApiRouteDeps {
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  fetchFn?: typeof fetch
  cacheStats?: ChatGptApiCacheStats
}

function emptyCacheStats(): ChatGptApiStatusDto['cacheStats'] {
  return { requests: 0, measuredRequests: 0, inputTokens: 0, measuredInputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, lastAt: null }
}

export async function getChatGptApiWebStatus(
  pool: ChatGptApiAccountPool,
  settingsStore: ChatGptApiSettingsStore,
  catalog: ChatGptApiCatalogManager,
  deps: ChatGptApiRouteDeps,
): Promise<ChatGptApiStatusDto> {
  const [data, settings, snapshot] = await Promise.all([
    pool.read().catch(() => null),
    settingsStore.read(),
    catalog.warm().then(() => catalog.snapshot()),
  ])
  const accounts = data?.accounts ?? []
  const primary = accounts.find(account => account.isPrimary) ?? accounts[0]
  if (primary !== undefined) catalog.startRefresh(false)
  return {
    providerId: CHATGPT_API_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: primary !== undefined,
    storagePath: pool.path(),
    baseUrl: primary?.credentials.baseUrl ?? settings.baseUrl,
    defaultBaseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    accounts: data === null ? [] : pool.summariesOf(data),
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    models: chatGptApiModelOptions(snapshot.entries, settings, snapshot.live),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    reasoningSummary: settings.reasoningSummary,
    verbosity: settings.verbosity,
    fastMode: settings.fastMode,
    serverCompaction: settings.serverCompaction,
    cacheTtl: settings.cacheTtl,
    videoRead: settings.videoRead,
    cacheStats: deps.cacheStats?.snapshot() ?? emptyCacheStats(),
    catalog: primary === undefined ? { state: 'idle', fetchedAt: null, error: null } : catalog.dto(),
    serving: readRouteOption(deps.serving, true),
    conflict: readRouteOption(deps.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: ChatGptApiCatalogManager): ChatGptApiSettingsPatch {
  const ids = new Set(catalog.snapshot().entries.map(entry => entry.id))
  const patch = parseCommonPooledSettingsPatch(body, ids, normalizeChatGptApiBaseUrl, isChatGptApiReasoningEffort) as ChatGptApiSettingsPatch
  if (body.reasoningSummary !== undefined) {
    if (body.reasoningSummary !== null && !isChatGptApiReasoningSummary(body.reasoningSummary)) throw new Error('invalid reasoning summary')
    patch.reasoningSummary = body.reasoningSummary
  }
  if (body.verbosity !== undefined) {
    if (body.verbosity !== null && !isChatGptApiVerbosity(body.verbosity)) throw new Error('invalid verbosity')
    patch.verbosity = body.verbosity
  }
  const fastMode = requireBooleanField(body, 'fastMode')
  if (fastMode !== undefined) patch.fastMode = fastMode
  const serverCompaction = requireBooleanField(body, 'serverCompaction')
  if (serverCompaction !== undefined) patch.serverCompaction = serverCompaction
  const videoRead = requireBooleanField(body, 'videoRead')
  if (videoRead !== undefined) patch.videoRead = videoRead
  if (body.cacheTtl !== undefined) {
    if (!isChatGptApiCacheTtl(body.cacheTtl)) throw new Error('invalid cacheTtl')
    patch.cacheTtl = body.cacheTtl
  }
  return patch
}

export function registerChatGptApiRoutes(
  ctx: Context,
  pool: ChatGptApiAccountPool,
  settingsStore: ChatGptApiSettingsStore,
  catalog: ChatGptApiCatalogManager,
  deps: ChatGptApiRouteDeps,
): () => void {
  return registerPooledApiRoutes({
    ctx,
    routePrefix: CHATGPT_API_ROUTE_PREFIX,
    defaultBaseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    brandLabel: 'ChatGPT API',
    pool,
    settingsStore,
    catalog,
    normalizeBaseUrl: normalizeChatGptApiBaseUrl,
    parseSettingsPatch: body => parseSettingsPatch(body, catalog),
    status: () => getChatGptApiWebStatus(pool, settingsStore, catalog, deps),
    primaryChanged: (before, after) => before?.id !== after?.id
      || (before !== null && after !== null && chatGptApiAccountKey(before.credentials) !== chatGptApiAccountKey(after.credentials)),
    testConnection: credentials => testChatGptApiConnection({
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
      fetchFn: deps.fetchFn ?? fetch,
    }),
  })
}

/** Startup warm-up is deliberately fire-and-forget in the plugin entry. */
export function warmChatGptApiCatalogOnStartup(catalog: ChatGptApiCatalogManager): Promise<void> {
  return warmPooledApiCatalogOnStartup(catalog)
}
