import type { Context } from '@deepseek-ai/cordis'
import {
  CLAUDE_API_DEFAULT_BASE_URL,
  CLAUDE_API_PROVIDER_ID,
  CLAUDE_API_ROUTE_PREFIX,
  isClaudeApiCacheTtl,
  isClaudeApiReasoningEffort,
  normalizeClaudeApiBaseUrl,
  type ClaudeApiStatusDto,
} from '../../../shared/claude-api-contracts.ts'
import {
  parseCommonPooledSettingsPatch,
  readRouteOption,
  registerPooledApiRoutes,
  requireBooleanField,
  warmPooledApiCatalogOnStartup,
} from '../_shared/pooled-api-routes.ts'
import type { ClaudeApiCatalogManager } from './catalog-manager.ts'
import { testClaudeApiConnection } from './client.ts'
import type { ClaudeApiClientVersionResolver } from './client-version.ts'
import { claudeApiModelOptions } from './model-catalog.ts'
import { ClaudeApiAccountPool, claudeApiPoolFor } from './account-pool.ts'
import type {
  ClaudeApiCredentialStore,
  ClaudeApiSettingsPatch,
  ClaudeApiSettingsStore,
} from './token-store.ts'

export interface ClaudeApiRouteDeps {
  version: ClaudeApiClientVersionResolver
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  fetchFn?: typeof fetch
}

/** Local-first status; the network refresh begins behind the answer. */
export async function getClaudeApiWebStatus(
  store: ClaudeApiCredentialStore | ClaudeApiAccountPool,
  settingsStore: ClaudeApiSettingsStore,
  catalog: ClaudeApiCatalogManager,
  deps: ClaudeApiRouteDeps,
): Promise<ClaudeApiStatusDto> {
  const pool = claudeApiPoolFor(store, settingsStore)
  const [data, settings] = await Promise.all([
    pool.read().catch(() => null),
    settingsStore.read(),
    catalog.warm(),
  ])
  const accounts = data?.accounts ?? []
  const primary = accounts.find(account => account.isPrimary) ?? accounts[0]
  const snapshot = catalog.snapshot()
  if (primary !== undefined) catalog.startRefresh(false)
  return {
    providerId: CLAUDE_API_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: primary !== undefined,
    storagePath: pool.path(),
    baseUrl: primary?.credentials.baseUrl ?? settings.baseUrl,
    defaultBaseUrl: CLAUDE_API_DEFAULT_BASE_URL,
    accounts: data === null ? [] : pool.summariesOf(data),
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    models: claudeApiModelOptions(snapshot.entries, settings, snapshot.live),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    cacheTtl: settings.cacheTtl,
    subagentCacheTtl: settings.subagentCacheTtl,
    fastMode: settings.fastMode,
    serverCompaction: settings.serverCompaction,
    autoCompactSubagents: settings.autoCompactSubagents,
    autoCompactAfterTasks: settings.autoCompactAfterTasks,
    clientVersion: deps.version.current(),
    catalog: primary === undefined ? { state: 'idle', fetchedAt: null, error: null } : catalog.dto(),
    serving: readRouteOption(deps.serving, true),
    conflict: readRouteOption(deps.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: ClaudeApiCatalogManager): ClaudeApiSettingsPatch {
  const ids = new Set(catalog.snapshot().entries.map(entry => entry.id))
  const patch = parseCommonPooledSettingsPatch(body, ids, normalizeClaudeApiBaseUrl, isClaudeApiReasoningEffort) as ClaudeApiSettingsPatch
  if (body.cacheTtl !== undefined) {
    if (!isClaudeApiCacheTtl(body.cacheTtl)) throw new Error('invalid cacheTtl')
    patch.cacheTtl = body.cacheTtl
  }
  if (body.subagentCacheTtl !== undefined) {
    if (!isClaudeApiCacheTtl(body.subagentCacheTtl)) throw new Error('invalid subagentCacheTtl')
    patch.subagentCacheTtl = body.subagentCacheTtl
  }
  for (const key of ['fastMode', 'serverCompaction', 'autoCompactSubagents', 'autoCompactAfterTasks'] as const) {
    const value = requireBooleanField(body, key)
    if (value !== undefined) patch[key] = value
  }
  return patch
}

export function registerClaudeApiRoutes(
  ctx: Context,
  store: ClaudeApiCredentialStore | ClaudeApiAccountPool,
  settingsStore: ClaudeApiSettingsStore,
  catalog: ClaudeApiCatalogManager,
  deps: ClaudeApiRouteDeps,
): () => void {
  const pool = claudeApiPoolFor(store, settingsStore)
  return registerPooledApiRoutes({
    ctx,
    routePrefix: CLAUDE_API_ROUTE_PREFIX,
    defaultBaseUrl: CLAUDE_API_DEFAULT_BASE_URL,
    brandLabel: 'Claude API',
    pool,
    settingsStore,
    catalog,
    normalizeBaseUrl: normalizeClaudeApiBaseUrl,
    parseSettingsPatch: body => parseSettingsPatch(body, catalog),
    status: () => getClaudeApiWebStatus(pool, settingsStore, catalog, deps),
    primaryChanged: (before, after) => before?.id !== after?.id
      || before?.credentials.apiKey !== after?.credentials.apiKey
      || before?.credentials.baseUrl !== after?.credentials.baseUrl,
    testConnection: credentials => testClaudeApiConnection({
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
      version: deps.version.current().value,
      fetchFn: deps.fetchFn ?? fetch,
    }),
    enableLegacyKeyRoute: true,
  })
}

/** Startup warm-up is deliberately fire-and-forget in the plugin entry. */
export function warmClaudeApiCatalogOnStartup(catalog: ClaudeApiCatalogManager): Promise<void> {
  return warmPooledApiCatalogOnStartup(catalog)
}
