import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  KIMI_CODE_REASONING_EFFORTS,
  type KimiCodeAccount,
  type KimiCodeCacheHintDto,
  type KimiCodeCacheStatsDto,
  type KimiCodeRegion,
  type KimiCodeWebStatus,
} from '../../../shared/kimi-code-contracts.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import {
  readRequestJsonRawError as readRequestJson,
  readRouteOption as readOption,
  requireSameOrigin,
  sendJson,
} from '../../common/route-http.ts'
import {
  CACHE_WARMUP_DEFAULTS,
  cacheWarmupBudget,
  cacheWarmupUsageSessions,
} from '../../runtime/cache-warmup/index.ts'
import {
  fallbackCatalogOf,
  parseDeviceSettingsPatch,
  pickActiveEntry,
  pickStrictActiveEntry,
  registerDeviceOAuthRoutes,
  requireSameOriginPost,
  triggerCachedQuotaRefresh,
} from '../_shared/device-oauth-routes.ts'
import { KimiCodeAccountPool, isPlaceholderAlias } from './account-pool.ts'
import {
  KimiCodeApiKeyError,
  kimiCodeApiKeyCredentials,
  normalizeKimiCodeApiKey,
  verifyKimiCodeApiKey,
} from './api-key.ts'
import { evaluateCacheHint, sessionLastActiveAt } from './cache-hint.ts'
import {
  accountFromCredentials,
  buildModelOptions,
  clearCachedCatalog,
  clearCachedQuota,
  credentialsWithProfile,
  fetchAccountQuota,
  fetchProfile,
  getCachedQuotaFor,
  loadProviderModels,
  testConnection,
} from './client.ts'
import {
  getCacheStats,
  getLastDriftCause,
  getSessionImageBudgetStats,
  preserveThinkingEnabled,
} from './mapper.ts'
import { beginWebLogin, getWebLoginStatus, isRefreshTokenRejected, resetWebLogin } from './oauth.ts'
import { resolveSessionCacheView, sessionCacheState } from './session-cache-state.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  isKimiCodeApiKey,
  resolveRegion,
  type KimiCodeCatalogModel,
  type KimiCodeCredentials,
  type KimiCodeModelSettings,
  type KimiCodePreferenceStore,
} from './token-store.ts'
import {
  FALLBACK_MODELS,
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_CACHE_TTL_MS,
  codingBaseUrl,
  lowRequestImageBytes,
  maxRequestImageBytes,
  oauthHost,
} from './types.ts'

const ROUTE_PREFIX = '/kimi-code/api'

function isRegion(value: unknown): value is KimiCodeRegion {
  return value === 'mainland-cn' || value === 'global'
}

/** An unedited default follows the current catalog; any explicit edit is preserved verbatim. */
export function resolveEnabledModelIds(
  stored: readonly string[],
  catalog: readonly KimiCodeCatalogModel[],
  enabled = true,
): string[] {
  if (!enabled) return []
  const catalogIds = catalog.map((model) => model.id)
  const shippedDefaults = new Set(FALLBACK_MODELS.map((model) => model.id))
  const isUntouchedDefault = stored.length > 0
    && stored.length === shippedDefaults.size
    && stored.every((id) => shippedDefaults.has(id))
  if (isUntouchedDefault) return catalogIds
  const known = new Set(catalogIds)
  return stored.filter((id) => known.has(id))
}

export interface KimiCodeStatusOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  accountPool?: KimiCodeAccountPool
  /** Session whose cache metrics the card should show; omitted reports the process aggregate. */
  sessionId?: string
  /** Optional browser opener hook (used by tests to avoid spawning a browser on `/login`). */
  openBrowser?: (url: string) => void
}

/** Everything the settings card renders: account, quota, and the model catalog. */
export async function getKimiCodeWebStatus(
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: KimiCodePreferenceStore,
  options: KimiCodeStatusOptions = {},
  accountPool: KimiCodeAccountPool | undefined = options.accountPool,
): Promise<KimiCodeWebStatus> {
  const credentials = await store.read()
  const settings: KimiCodeModelSettings = preferences ? preferences.status() : await modelSettings.read()

  const poolData = accountPool === undefined ? null : await accountPool.read().catch(() => null)
  // Derive summaries from the same snapshot as `activeAccountId` so two reads never straddle a write.
  const accounts = accountPool === undefined || poolData === null ? [] : accountPool.summariesOf(poolData)
  const activeAccount = pickActiveEntry(accounts, poolData?.activeAccountId)
  const activePoolAccount = poolData === null ? undefined : pickActiveEntry(poolData.accounts, poolData.activeAccountId)
  // Renew expired pool tokens here so the card does not misreport them as rejected.
  const poolCredential = accountPool === undefined || activePoolAccount === undefined
    ? undefined
    : await accountPool.getFreshCredential(activePoolAccount.id, options.fetchFn ?? fetch).catch(() => undefined)
  const active = poolCredential ?? activePoolAccount?.credentials ?? credentials
  const region = active?.region ?? await resolveRegion()

  const live = await loadProviderModels({
    fetchFn: options.fetchFn,
    store,
    region,
    // Pass explicitly so the loader never refreshes the single-credential mirror and rotates the pool's token.
    accessToken: active?.accessToken,
  }).catch(() => [])
  const catalog = live.length > 0 ? live : fallbackCatalogOf(FALLBACK_MODELS)
  const enabled = settings.enabled !== false
  const enabledModelIds = resolveEnabledModelIds(settings.enabledModelIds, catalog, enabled)
  const models = buildModelOptions(catalog, enabledModelIds, settings.contextWindowOverrides)
  const quota = getCachedQuotaFor(activeAccount?.id ?? null)
  const account: KimiCodeAccount | null = quota?.account
    ?? (active === null || active === undefined ? null : accountFromCredentials(active))

  return {
    enabled,
    authenticated: accounts.length > 0 || credentials !== null,
    hasCredentials: accounts.length > 0 || credentials !== null,
    storagePath: store.path(),
    region,
    oauthHost: active?.oauthHost ?? oauthHost(region),
    codingBaseUrl: active?.baseUrl ?? codingBaseUrl(region),
    accounts,
    ...(poolData?.activeAccountId === undefined ? {} : { activeAccountId: poolData.activeAccountId }),
    rotationStrategy: poolData?.rotationStrategy ?? 'sequential',
    account,
    quota,
    lastFetchedAt: quota?.fetchedAt ?? null,
    credentialsRejected: active !== null && active !== undefined && isRefreshTokenRejected(active.refreshToken),
    cache: cacheStatsOrNull(options.sessionId),
    cacheHint: cacheHintOrNull(options.sessionId),
    preserveThinking: preserveThinkingEnabled(),
    models,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    autoCompactAfterTasks: settings.autoCompactAfterTasks === true,
    loginRegion: region,
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

function warmupStatusOf(sessionId?: string): KimiCodeCacheStatsDto['warmup'] {
  const targetSession = sessionId?.trim() || cacheWarmupUsageSessions()[0]?.sessionId
  const durable = sessionCacheState.read(targetSession)
  const hint = durable === undefined
    ? undefined
    : {
        lastActiveAt: durable.lastActiveAt,
        consecutiveHits: durable.warmupConsecutiveHits ?? 0,
        hitRatio: (durable.cachedTokens + durable.freshTokens) > 0
          ? durable.cachedTokens / (durable.cachedTokens + durable.freshTokens)
          : 0,
      }
  if (targetSession === undefined && hint === undefined) return undefined
  const budget = cacheWarmupBudget(targetSession ?? 'durable-latest', Date.now(), hint)
  return {
    warmup: budget.warmup,
    maxChars: budget.maxChars,
    consecutiveHits: budget.consecutiveHits,
    requiredHits: CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired,
  }
}

function openingInheritanceOf(sessionId?: string): KimiCodeCacheStatsDto['opening'] {
  const durable = sessionCacheState.read(sessionId)
  const cachedTokens = durable?.firstRequestCachedTokens
  const promptTokens = durable?.firstRequestPromptTokens
  if (cachedTokens === undefined || promptTokens === undefined || promptTokens <= 0) return undefined
  return {
    cachedTokens,
    promptTokens,
    hitRatio: Math.min(1, Math.max(0, cachedTokens / promptTokens)),
  }
}

/** Continuity against the previous prompt's 256-token alignment baseline; raw counts stay unclamped. */
function continuationOf(sessionId?: string): KimiCodeCacheStatsDto['continuation'] {
  const durable = sessionCacheState.read(sessionId)
  const cachedTokens = durable?.lastRequestCachedTokens
  const freshTokens = durable?.lastRequestFreshTokens
  const previousPromptTokens = durable?.previousRequestPromptTokens
  if (cachedTokens === undefined || freshTokens === undefined || previousPromptTokens === undefined) return undefined
  const expectedCachedTokens = Math.floor(previousPromptTokens / 256) * 256
  if (expectedCachedTokens <= 0) return undefined
  return {
    cachedTokens,
    freshTokens,
    previousPromptTokens,
    expectedCachedTokens,
    retentionRatio: Math.min(1, Math.max(0, cachedTokens / expectedCachedTokens)),
  }
}

function sessionCacheDiagnostics(
  sessionId: string | undefined,
  lastDrift: KimiCodeCacheStatsDto['lastDrift'],
) {
  const warmup = warmupStatusOf(sessionId)
  const opening = openingInheritanceOf(sessionId)
  const continuation = continuationOf(sessionId)
  const record = sessionCacheState.read(sessionId)
  const lastRequest = record?.recentRequests?.at(-1)
  const auxiliaryRequests = record?.auxiliaryRequests
  return {
    ...(record?.idleWarmup === undefined ? {} : { idleWarmup: record.idleWarmup }),
    ...(auxiliaryRequests === undefined ? {} : { auxiliaryRequests }),
    ...(lastDrift === undefined ? {} : { lastDrift }),
    ...(warmup === undefined ? {} : { warmup }),
    ...(opening === undefined ? {} : { opening }),
    ...(continuation === undefined ? {} : { continuation }),
    ...(lastRequest === undefined ? {} : { lastRequest }),
    imageBudget: imageBudgetOf(sessionId),
  }
}

function cacheStatsOrNull(sessionId?: string): KimiCodeCacheStatsDto | null {
  const stats = getCacheStats(sessionId)
  if (stats.requests === 0) return durableCacheStats(sessionId)
  const { cacheWriteReported, ...totals } = stats
  return {
    ...totals,
    ...sessionCacheDiagnostics(sessionId, getLastDriftCause(sessionId)),
    // Keep `cacheWriteTokens` null when unreported so zero does not falsely claim a measurement.
    cacheWriteTokens: cacheWriteReported ? stats.cacheWriteTokens : null,
    cacheWrite5mTokens: stats.cacheWrite5mTokens,
    cacheWrite1hTokens: stats.cacheWrite1hTokens,
  }
}

function cacheHintOrNull(sessionId: string | undefined): KimiCodeCacheHintDto | null {
  const stats = getCacheStats(sessionId)
  const view = resolveSessionCacheView(
    sessionId,
    {
      memoryLastActiveAt: sessionLastActiveAt(sessionId),
      memoryTotalTokens: stats.cachedTokens + stats.freshTokens,
    },
    sessionCacheState.read(sessionId),
  )
  const decision = evaluateCacheHint({
    now: Date.now(),
    lastActiveAt: view.lastActiveAt,
    totalTokens: view.totalTokens,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}

function durableCacheStats(sessionId?: string): KimiCodeCacheStatsDto | null {
  const durable = sessionCacheState.read(sessionId)
  if (durable === undefined || (durable.requests === 0 && !durable.recentRequests && !durable.auxiliaryRequests)) return null
  const total = durable.cachedTokens + durable.freshTokens
  return {
    requests: durable.requests,
    cachedTokens: durable.cachedTokens,
    freshTokens: durable.freshTokens,
    outputTokens: durable.outputTokens,
    hitRatio: total > 0 ? durable.cachedTokens / total : null,
    cacheWriteTokens: durable.cacheWriteReported === true ? durable.cacheWriteTokens : null,
    cacheWrite5mTokens: durable.cacheWrite5mTokens,
    cacheWrite1hTokens: durable.cacheWrite1hTokens,
    ...sessionCacheDiagnostics(sessionId, driftCauseOf(durable.lastDrift)),
  }
}

function imageBudgetOf(sessionId?: string): NonNullable<KimiCodeCacheStatsDto['imageBudget']> {
  const live = getSessionImageBudgetStats(sessionId)
  const durable = sessionCacheState.read(sessionId)
  return {
    budgetBytes: maxRequestImageBytes(),
    lowBudgetBytes: lowRequestImageBytes(),
    requestImageBytes: live?.requestImageBytes ?? durable?.lastRequestImageBytes ?? 0,
    droppedImages: live?.droppedImages ?? durable?.lastDroppedImages ?? 0,
  }
}

/** Drop unrecognized durable drift causes so a downgraded build never emits unknown labels. */
function driftCauseOf(value: string | undefined): KimiCodeCacheStatsDto['lastDrift'] {
  switch (value) {
    case 'first-request':
    case 'stable':
    case 'system-prompt':
    case 'tools':
    case 'cache-key':
    case 'cold-key':
    case 'image-offload':
      return value
    default:
      return undefined
  }
}

/** Ensure re-authorization signs back into the same account row rather than silently replacing another. */
async function signInGuard(
  pool: KimiCodeAccountPool,
  accountId: string,
): Promise<(credentials: KimiCodeCredentials) => string | null> {
  const data = await pool.read().catch(() => null)
  const row = data?.accounts.find((account) => account.id === accountId)
  if (row === undefined) {
    return () => '要重新登录的账号已不在号池中，本次登录已取消，号池未改动。'
  }
  const expectedUserId = row.userId ?? row.credentials.userId
  const expectedEmail = (row.email ?? row.credentials.email)?.trim().toLowerCase() || undefined
  return (credentials) => {
    const signedUserId = credentials.userId
    const signedEmail = credentials.email?.trim().toLowerCase() || undefined
    const sameAccount = expectedUserId !== undefined && signedUserId !== undefined
      ? expectedUserId === signedUserId
      : expectedEmail !== undefined && signedEmail !== undefined
        ? expectedEmail === signedEmail
        // Allow sign-in when neither side carries an id or email (e.g. phone accounts).
        : true
    if (sameAccount) return null
    const signedName = credentials.email ?? signedUserId ?? '未知账号'
    return `重新登录的是「${row.alias}」，本次登录的却是「${signedName}」，已取消，号池与凭据都没有改动。`
  }
}

/** Register the Kimi Code settings routes under `/kimi-code/api`. */
export function registerKimiCodeRoutes(
  ctx: Context,
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: KimiCodePreferenceStore,
  options: KimiCodeStatusOptions = {},
  accountPool: KimiCodeAccountPool | undefined = options.accountPool,
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const readStatus = (sessionId?: string): Promise<KimiCodeWebStatus> =>
    getKimiCodeWebStatus(
      store,
      modelSettings,
      preferences,
      { ...options, ...(sessionId === undefined ? {} : { sessionId }) },
      accountPool,
    )

  type ActiveTarget = { id: string | undefined; credentials: KimiCodeCredentials | undefined }

  const activeAccount = async (): Promise<ActiveTarget> => {
    if (accountPool === undefined) {
      return { id: undefined, credentials: (await store.read()) ?? undefined }
    }
    const data = await accountPool.read().catch(() => null)
    const target = data === null ? undefined : pickStrictActiveEntry(data.accounts, data.activeAccountId)
    return { id: target?.id, credentials: target?.credentials }
  }

  const effectiveCredentials = async (target: ActiveTarget): Promise<KimiCodeCredentials | undefined> => {
    if (accountPool === undefined || target.id === undefined) return target.credentials
    try {
      return await accountPool.getFreshCredential(target.id, fetchFn)
    } catch {
      return target.credentials
    }
  }

  const poolCallOptions = async (target: ActiveTarget) => {
    if (accountPool === undefined) return {}
    const accountId = target.id
    return {
      credentials: await effectiveCredentials(target),
      accountId,
      // Unconditional renewal when upstream refuses a token regardless of local expiry clock.
      renewFn: accountId === undefined ? undefined : (_credentials: KimiCodeCredentials) => accountPool.renewCredential(accountId, fetchFn),
      onAccount: accountId === undefined ? undefined : (account: KimiCodeAccount) => accountPool.learnAccount(accountId, account),
    }
  }

  // Probe `/me` at most once per process for rows still showing a placeholder `账号 N` alias.
  const nameProbes = new Set<string>()
  const probeName = async (target: ActiveTarget, rows: readonly { id: string; alias: string }[]): Promise<boolean> => {
    if (accountPool === undefined || target.id === undefined) return false
    const row = rows.find((entry) => entry.id === target.id)
    if (row === undefined || !isPlaceholderAlias(row.alias) || nameProbes.has(target.id)) return false
    nameProbes.add(target.id)
    try {
      const credentials = await effectiveCredentials(target)
      if (credentials === undefined) return false
      const profile = await fetchProfile(store, { fetchFn, credentials })
      if (profile === null) return false
      await accountPool.learnAccount(target.id, accountFromCredentials(credentials, undefined, profile))
      return true
    } catch {
      return false
    }
  }

  const handleApiKeyLogin = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!requireSameOriginPost(request, response)) return
    // Keep the secret key local to this handler until verified and stored.
    const body = await readRequestJson(request)
    let apiKey: string
    try {
      apiKey = normalizeKimiCodeApiKey(body.apiKey)
    } catch (error) {
      if (error instanceof KimiCodeApiKeyError) return sendJson(response, error.status, { ok: false, error: error.message })
      throw error
    }
    const replaceId = typeof body.accountId === 'string' ? body.accountId : undefined
    if (replaceId !== undefined) {
      if (accountPool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
      const row = (await accountPool.read()).accounts.find((account) => account.id === replaceId)
      if (row === undefined) {
        return sendJson(response, 404, { ok: false, error: 'The account to replace is no longer in the pool; nothing was changed.' })
      }
      if (!isKimiCodeApiKey(row.credentials)) {
        return sendJson(response, 400, { ok: false, error: 'This account signs in with the device code; use its re-sign-in instead of pasting a key.' })
      }
    }
    let region: KimiCodeRegion
    try {
      region = await verifyKimiCodeApiKey(apiKey, {
        fetchFn,
        region: isRegion(body.region) ? body.region : await resolveRegion(),
      })
    } catch (error) {
      if (error instanceof KimiCodeApiKeyError) return sendJson(response, error.status, { ok: false, error: error.message })
      throw error
    }
    let credentials = kimiCodeApiKeyCredentials(apiKey, region)
    const profile = await fetchProfile(store, { fetchFn, credentials }).catch(() => null)
    if (profile !== null) credentials = credentialsWithProfile(credentials, profile)
    if (accountPool === undefined) {
      await store.write(credentials)
    } else if (replaceId !== undefined) {
      await accountPool.updateAccountCredentials(replaceId, credentials)
      await accountPool.clearAuthFailed(replaceId)
    } else {
      await accountPool.addAccount(credentials)
    }
    clearCachedQuota()
    clearCachedCatalog()
    sendJson(response, 200, { ok: true, value: await readStatus() })
  }

  const quotaRefresh = new QuotaRefresh()

  return registerDeviceOAuthRoutes({
    ctx,
    routePrefix: ROUTE_PREFIX,
    store,
    modelSettings,
    preferences,
    accountPool,
    readStatus: () => readStatus(),
    clearCachedQuota,
    clearCachedCatalog,
    parseSettingsPatch: (body) => {
      const patch: Parameters<KimiCodePreferenceStore['update']>[0] =
        parseDeviceSettingsPatch(body, KIMI_CODE_REASONING_EFFORTS)
      if (typeof body.autoCompactAfterTasks === 'boolean') patch.autoCompactAfterTasks = body.autoCompactAfterTasks
      return patch
    },
    onStatus: async (url, response) => {
      const poolActive = await activeAccount()
      const cached = getCachedQuotaFor(poolActive.id ?? null)
      if (poolActive.credentials !== undefined) {
        await triggerCachedQuotaRefresh(
          quotaRefresh,
          cached?.fetchedAt ?? null,
          QUOTA_CACHE_TTL_MS,
          async () => fetchAccountQuota(store, { fetchFn, ...(await poolCallOptions(poolActive)) }),
        )
      }
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      let value = await readStatus(sessionId)
      if (await probeName(poolActive, value.accounts ?? [])) {
        value = await readStatus(sessionId)
      }
      sendJson(response, 200, {
        ok: true,
        value: {
          ...value,
          quotaError: quotaRefresh.lastError(),
          quotaRefreshing: quotaRefresh.refreshing,
        },
      })
    },
    onLogin: async (request, response) => {
      const body = await readRequestJson(request)
      const requested = isRegion(body.region) ? body.region : undefined
      const expectAccountId = typeof body.accountId === 'string' ? body.accountId : undefined
      const accept = accountPool === undefined || expectAccountId === undefined
        ? undefined
        : await signInGuard(accountPool, expectAccountId)
      const value = await beginWebLogin(store, {
        fetchFn,
        region: requested,
        openBrowser: options.openBrowser,
        ...(accept === undefined ? {} : { accept }),
        enrich: async (credentials) => {
          const profile = await fetchProfile(store, { fetchFn, credentials }).catch(() => null)
          return profile === null ? credentials : credentialsWithProfile(credentials, profile)
        },
        ...(accountPool === undefined ? {} : { onSave: (credentials) => accountPool.addAccount(credentials) }),
      })
      sendJson(response, 200, { ok: true, value })
    },
    getLoginStatus: getWebLoginStatus,
    onCancelLogin: () => {
      resetWebLogin()
      return getWebLoginStatus()
    },
    onConnectionTest: async (response) => {
      const poolActive = await activeAccount()
      if (poolActive.credentials === undefined) return sendJson(response, 400, { ok: false, error: 'Not signed in.' })
      const { account, latencyMs } = await testConnection(store, {
        fetchFn,
        ...(await poolCallOptions(poolActive)),
      })
      sendJson(response, 200, {
        ok: true,
        value: { connected: account !== null, latencyMs, account },
      })
    },
    onQuota: async (method, request, response) => {
      if (method === 'POST' && !requireSameOrigin(request, response)) return
      const quotaActive = await activeAccount()
      if (quotaActive.credentials === undefined) {
        return sendJson(response, 400, { ok: false, error: 'Not signed in to Kimi Code.' })
      }
      try {
        const quota = await fetchAccountQuota(store, {
          fetchFn,
          force: true,
          ...(await poolCallOptions(quotaActive)),
        })
        if (quota === null) {
          return sendJson(response, 502, {
            ok: false,
            error: 'Kimi Code returned no usage data. The subscription may not include the coding quota.',
          })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return sendJson(response, 502, { ok: false, error: message })
      }
      const value = await readStatus()
      sendJson(response, 200, { ok: true, value: { ...value, quotaError: null } })
    },
    onCatalogRefresh: async () => {
      const catalogActive = await activeAccount()
      if (catalogActive.credentials !== undefined) {
        await loadProviderModels({
          fetchFn,
          store,
          region: catalogActive.credentials.region,
          accessToken: (await effectiveCredentials(catalogActive))?.accessToken,
          force: true,
        }).catch(() => undefined)
      }
    },
    beforeLogout: resetWebLogin,
    onCustomRoute: async (path, _method, request, response) => {
      if (path !== 'login/api-key') return false
      await handleApiKeyLogin(request, response)
      return true
    },
  })
}

export { PROVIDER_ID, PROVIDER_NAME }
