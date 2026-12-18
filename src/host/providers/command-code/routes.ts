import type { Context } from '@deepseek-ai/cordis'
import { COMMAND_CODE_REASONING_EFFORTS, type CommandCodeApiEnv, type CommandCodeWebStatus } from '../../../shared/command-code-contracts.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import { readRequestJsonRawError as readRequestJson, readRouteOption as readOption, sendJson } from '../../common/route-http.ts'
import {
  fallbackCatalogOf,
  parseDeviceSettingsPatch,
  pickActiveEntry,
  pickStrictActiveEntry,
  registerDeviceOAuthRoutes,
  requireSameOriginPost,
  resolveActiveAccountId,
  triggerCachedQuotaRefresh,
} from '../_shared/device-oauth-routes.ts'
import { CommandCodeAccountPool } from './account-pool.ts'
import { isZeroDataRetentionLocked, resolveZeroDataRetention } from './adapter.ts'
import {
  buildModelOptions,
  clearCachedCatalog,
  clearCachedQuota,
  fetchAccountQuota,
  getCachedCatalog,
  getCachedCatalogFetchedAt,
  getCachedQuotaFor,
  isCatalogStale,
  loadProviderModels,
  parseWhoami,
  whoami,
} from './client.ts'
import { SHIPPED_DEFAULT_MIGRATIONS } from './model-catalog.ts'
import { beginWebLogin, getWebLoginStatus, saveApiKey } from './oauth.ts'
import { commandCodePlanLabel } from './plans.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type CommandCodeCatalogModel,
  type CommandCodeModelSettings,
  type CommandCodePreferenceStore,
} from './token-store.ts'
import { FALLBACK_MODELS, PROVIDER_ID, PROVIDER_NAME, QUOTA_CACHE_TTL_MS, resolveApiEnv } from './types.ts'

const ROUTE_PREFIX = '/command-code/api'

/** The selection the card should show. Any explicit edit is honoured exactly. */
export function resolveEnabledModelIds(
  stored: readonly string[],
  catalog: readonly CommandCodeCatalogModel[],
  enabled = true,
): string[] {
  if (!enabled) return []
  const catalogIds = catalog.map((model) => model.id)
  const shippedDefaults = new Set(FALLBACK_MODELS.map((model) => model.id))
  if (isUneditedSelection(stored, shippedDefaults)) return catalogIds
  const known = new Set(catalogIds)
  return stored.filter((id) => known.has(id))
}

/** Walk recorded catalog refreshes newest-first so unedited prior defaults follow the current catalog. */
function isUneditedSelection(stored: readonly string[], shipped: ReadonlySet<string>): boolean {
  if (stored.length === 0) return false
  if (sameSelection(stored, shipped)) return true
  let previous = new Set(shipped)
  for (const migration of SHIPPED_DEFAULT_MIGRATIONS) {
    previous = new Set([...previous].filter((id) => !migration.added.includes(id)))
    for (const id of migration.retired) previous.add(id)
    if (sameSelection(stored, previous)) return true
  }
  return false
}

function sameSelection(stored: readonly string[], other: ReadonlySet<string>): boolean {
  return stored.length === other.size && stored.every((id) => other.has(id))
}

export interface CommandCodeStatusOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  accountPool?: CommandCodeAccountPool
  /** Whether Zero Data Retention (ZDR) routing is active for Command Code requests. */
  zeroDataRetention?: boolean
}

/** Everything the settings card renders: account, quota, and the model catalog. */
export async function getCommandCodeWebStatus(
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: CommandCodePreferenceStore,
  options: CommandCodeStatusOptions = {},
  accountPool: CommandCodeAccountPool | undefined = options.accountPool,
): Promise<CommandCodeWebStatus> {
  const credentials = await store.read()
  const settings: CommandCodeModelSettings = preferences ? preferences.status() : await modelSettings.read()

  // An unreadable pool must not prevent rendering the connection section.
  const poolData = accountPool === undefined ? null : await accountPool.read().catch(() => null)
  const accounts = accountPool === undefined ? [] : await accountPool.listAccounts().catch(() => [])
  const activeAccount = pickActiveEntry(accounts, poolData?.activeAccountId)
  const activePoolAccount = poolData === null ? undefined : pickActiveEntry(poolData.accounts, poolData.activeAccountId)

  const apiEnv = activePoolAccount?.credentials.apiEnv ?? credentials?.apiEnv ?? resolveApiEnv()
  const live = await loadProviderModels({ fetchFn: options.fetchFn, apiEnv })
  const catalog = live.length > 0 ? live : fallbackCatalogOf(FALLBACK_MODELS)
  const enabled = settings.enabled !== false
  const enabledModelIds = resolveEnabledModelIds(settings.enabledModelIds, catalog, enabled)
  const models = buildModelOptions(catalog, enabledModelIds, settings.contextWindowOverrides)
  const quota = getCachedQuotaFor(activeAccount?.id ?? null)

  const activeAccountView = activePoolAccount === undefined
    ? null
    : {
        userId: activePoolAccount.userId ?? activePoolAccount.credentials.userId ?? null,
        userName: activePoolAccount.userName ?? activePoolAccount.credentials.userName ?? null,
        email: activePoolAccount.email ?? activePoolAccount.credentials.email ?? null,
        organizationName: activePoolAccount.organizationName ?? activePoolAccount.credentials.organizationName ?? null,
        keyName: activePoolAccount.keyName ?? activePoolAccount.credentials.keyName ?? null,
        planLabel: commandCodePlanLabel(activePoolAccount.credentials.planId ?? activePoolAccount.planId)
          ?? activePoolAccount.credentials.planLabel
          ?? activePoolAccount.planLabel
          ?? null,
        planId: activePoolAccount.credentials.planId ?? activePoolAccount.planId ?? null,
        authenticatedAt: activePoolAccount.credentials.authenticatedAt ?? null,
      }

  return {
    enabled,
    authenticated: accounts.length > 0 || credentials !== null,
    hasCredentials: accounts.length > 0 || credentials !== null,
    storagePath: store.path(),
    apiEnv,
    accounts,
    ...(poolData?.activeAccountId === undefined ? {} : { activeAccountId: poolData.activeAccountId }),
    rotationStrategy: poolData?.rotationStrategy ?? 'sequential',
    account: quota?.account ?? activeAccountView ?? (credentials === null
      ? null
      : {
          userId: credentials.userId ?? null,
          userName: credentials.userName ?? null,
          email: credentials.email ?? null,
          organizationName: credentials.organizationName ?? null,
          keyName: credentials.keyName ?? null,
          planLabel: commandCodePlanLabel(credentials.planId) ?? credentials.planLabel ?? null,
          planId: credentials.planId ?? null,
          authenticatedAt: credentials.authenticatedAt ?? null,
        }),
    quota: quota ?? null,
    lastFetchedAt: quota?.fetchedAt ?? null,
    catalogFetchedAt: getCachedCatalogFetchedAt(),
    catalogStale: isCatalogStale(),
    zeroDataRetention: resolveZeroDataRetention(options.zeroDataRetention, settings.zeroDataRetention),
    videoRead: settings.videoRead === true,
    ...(isZeroDataRetentionLocked(options.zeroDataRetention) ? { zeroDataRetentionLocked: true } : {}),
    models,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

/** Register the Command Code settings routes under `/command-code/api`. */
export function registerCommandCodeRoutes(
  ctx: Context,
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: CommandCodePreferenceStore,
  options: CommandCodeStatusOptions = {},
  accountPool: CommandCodeAccountPool | undefined = options.accountPool,
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const readStatus = (): Promise<CommandCodeWebStatus> =>
    getCommandCodeWebStatus(store, modelSettings, preferences, options, accountPool)
  const quotaStore = {
    read: async () => {
      if (accountPool === undefined) return store.read()
      const data = await accountPool.read().catch(() => null)
      const target = data === null ? undefined : pickStrictActiveEntry(data.accounts, data.activeAccountId)
      return target?.credentials ?? store.read()
    },
  }
  const activeAccountId = async (): Promise<string | undefined> =>
    resolveActiveAccountId(accountPool === undefined ? null : await accountPool.read().catch(() => null))
  const quotaRefresh = new QuotaRefresh()

  return registerDeviceOAuthRoutes({
    ctx,
    routePrefix: ROUTE_PREFIX,
    store,
    modelSettings,
    preferences,
    accountPool,
    readStatus,
    clearCachedQuota,
    clearCachedCatalog,
    parseSettingsPatch: (body) => {
      const patch: Parameters<CommandCodePreferenceStore['update']>[0] =
        parseDeviceSettingsPatch(body, COMMAND_CODE_REASONING_EFFORTS)
      if (typeof body.zeroDataRetention === 'boolean') patch.zeroDataRetention = body.zeroDataRetention
      if (typeof body.videoRead === 'boolean') patch.videoRead = body.videoRead
      return patch
    },
    onStatus: async (_url, response) => {
      const credentials = await store.read()
      const targetId = await activeAccountId()
      const cached = getCachedQuotaFor(targetId)
      if (credentials !== null || targetId !== undefined) {
        await triggerCachedQuotaRefresh(
          quotaRefresh,
          cached?.fetchedAt,
          QUOTA_CACHE_TTL_MS,
          () => fetchAccountQuota(quotaStore, fetchFn, false, targetId),
        )
      }
      const value = await readStatus()
      sendJson(response, 200, { ok: true, value: { ...value, quotaRefreshing: quotaRefresh.refreshing } })
    },
    onLogin: async (_request, response) => {
      const value = await beginWebLogin(store, {
        fetchFn,
        // Settings card opens the auth URL via window.open; avoid spawning a second browser window.
        openBrowser: () => undefined,
        ...(accountPool === undefined ? {} : { onSave: (credentials) => accountPool.addAccount(credentials) }),
      })
      sendJson(response, 200, { ok: true, value })
    },
    getLoginStatus: getWebLoginStatus,
    onConnectionTest: async (response) => {
      const credentials = await store.read()
      if (credentials === null) return sendJson(response, 400, { ok: false, error: 'Not signed in.' })
      const startedAt = Date.now()
      const payload = await whoami(credentials.apiKey, { fetchFn, apiEnv: credentials.apiEnv ?? resolveApiEnv() })
      sendJson(response, 200, {
        ok: true,
        value: {
          connected: true,
          latencyMs: Date.now() - startedAt,
          account: parseWhoami(payload, {
            userId: credentials.userId,
            userName: credentials.userName,
            email: credentials.email,
            keyName: credentials.keyName,
            planLabel: credentials.planLabel,
            planId: credentials.planId,
            authenticatedAt: credentials.authenticatedAt ?? null,
          }),
        },
      })
    },
    onQuota: async (_method, _request, response) => {
      await fetchAccountQuota(quotaStore, fetchFn, true, await activeAccountId())
      sendJson(response, 200, { ok: true, value: await readStatus() })
    },
    onCatalogRefresh: async () => {
      await loadProviderModels({ fetchFn, force: true, apiEnv: resolveApiEnv() })
    },
    onCustomRoute: async (path, _method, request, response) => {
      if (path !== 'login/apikey') return false
      if (!requireSameOriginPost(request, response)) return true
      const body = await readRequestJson(request)
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
      const account = await saveApiKey(store, apiKey, {
        fetchFn,
        ...(accountPool === undefined ? {} : { onSave: (credentials) => accountPool.addAccount(credentials) }),
      })
      clearCachedQuota()
      const value = await readStatus()
      sendJson(response, 200, { ok: true, value: { ...value, account } })
      return true
    },
  })
}

export { PROVIDER_ID, PROVIDER_NAME, type CommandCodeApiEnv, getCachedCatalog }
