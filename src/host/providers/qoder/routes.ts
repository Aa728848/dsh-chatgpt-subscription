import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { t } from '../../common/i18n/index.ts'
import { isRecord } from '../../common/json-utils.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import {
  QODER_PROVIDER_ID,
  QODER_ROUTE_PREFIX,
  isQoderReasoningEffort,
  isQoderRegion,
  type QoderAccountSummaryDto,
  type QoderAdoptResultDto,
  type QoderCacheStatsDto,
  type QoderCheckinListDto,
  type QoderConnectionDto,
  type QoderQuotaSnapshotDto,
  type QoderRegion,
  type QoderStatusDto,
} from '../../../shared/qoder-contracts.ts'
import {
  attempt,
  buildCommonOAuthStatus,
  createOAuthQuotaState,
  createSettingsSource,
  messageOf,
  parseCommonOAuthSettingsPatch,
  pickPoolAccount,
  probeCatalogConnection,
  readRequestJson,
  registerOAuthPoolRoutes,
  requireSameOriginPost,
  routeSubPathOf,
  sendJson,
  startUnrefInterval,
  toPoolSlice,
  type OAuthBaseRouteOptions,
  type OAuthBaseStatusSources,
  type OAuthPoolSlice,
  type RouteSettingsSource,
} from '../_shared/oauth-pool-routes.ts'
import {
  cachedQoderModelCatalog,
  convergeQoderSelection,
  readQoderCacheStats,
} from './adapter.ts'
import { adoptQoderSignIn, type QoderAdoptedCredential } from './adopt.ts'
import { qoderPoolStatus, type QoderAccountPool } from './account-pool.ts'
import { listQoderCampaigns, qoderCheckinCampaignDto } from './checkin.ts'
import { QoderCheckinAlreadyAttemptedError, QoderCheckinAutoClaimService } from './checkin-auto.ts'
import {
  loadQoderModelCatalog,
  loadQoderQuota,
  qoderCatalogFingerprint,
  qoderCatalogIsLive,
  qoderCatalogNeedsRefresh,
  qoderCosyIdentityOf,
  qoderModelListUrl,
  warmQoderModelCatalog,
  type QoderUpstreamCredential,
} from './client.ts'
import { buildQoderCosyHeaders } from './cosy.ts'
import { catalogModelOptions, parseQoderModelListing, type QoderModelEntry } from './model-catalog.ts'
import { beginQoderLogin, getQoderLoginStatus, qoderCredentialsFromPat, resetQoderLogin } from './oauth.ts'
import { currentQoderQueuePosition } from './queue-state.ts'
import {
  isValidQoderMaxOutputTokens,
  loadQoderOutputBudget,
  resolveQoderOutputBudgetDetail,
  type QoderOutputBudget,
} from './output-budget.ts'
import { isQoderSotaModelEntry, qoderSotaRemaining } from './sota.ts'
import {
  QoderCredentialStore,
  QoderModelSettingsStore,
  type QoderCredentials,
  type QoderModelSettings,
  type QoderPreferenceStore,
  type QoderSettingsPatch,
} from './token-store.ts'
import { DISCOVERY_TIMEOUT_MS, PROVIDER_NAME } from './types.ts'

/** Max wait for background catalog refresh after startup warmup before giving up on notifying selectors. */
const QODER_CATALOG_OBSERVE_MS = DISCOVERY_TIMEOUT_MS + 5_000
const QODER_CATALOG_OBSERVE_POLL_MS = 100
/** Background SOTA credit re-check interval; request path still re-reads the selected account before sending. */
const QODER_SOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000

export function qoderSubPathOf(requestUrl: string): string {
  return routeSubPathOf(requestUrl, QODER_ROUTE_PREFIX)
}

export interface QoderSettingsSource extends RouteSettingsSource<QoderModelSettings, QoderSettingsPatch> {}

/** Prefer registered preference backend; fall back to the JSON file beside credentials. */
export function qoderSettingsSource(
  preferences: QoderPreferenceStore | undefined,
  fallback: QoderModelSettingsStore,
): QoderSettingsSource {
  return createSettingsSource(preferences, fallback, { fileReady: true })
}

export interface QoderRouteOptions extends OAuthBaseRouteOptions<QoderAccountPool> {
  /** Auto-claim sweep interval override for tests. */
  checkinAutoClaimIntervalMs?: number
  /** SOTA credit sweep interval override for tests. */
  sotaRefreshIntervalMs?: number
}

function upstreamCredentialOf(credentials: QoderUpstreamCredential): QoderUpstreamCredential {
  return {
    accessToken: credentials.accessToken,
    region: credentials.region,
    uid: credentials.uid,
    email: credentials.email,
    accountName: credentials.accountName,
    organizationId: credentials.organizationId,
    organizationTags: credentials.organizationTags,
    dataPolicyAgreed: credentials.dataPolicyAgreed,
  }
}

export interface QoderPoolSlice extends OAuthPoolSlice<QoderAccountSummaryDto> {}

export interface QoderStatusSources extends OAuthBaseStatusSources<
  QoderRouteOptions,
  QoderSettingsSource,
  QoderAccountSummaryDto,
  QoderModelEntry,
  QoderQuotaSnapshotDto,
  QoderCacheStatsDto
> {
  region: QoderRegion
  catalogRefreshing: boolean
  /** 当前状态账号的 QCS 输出预算；没有可用账号时不提供。 */
  outputBudget?: QoderOutputBudget
}

export async function getQoderStatus(sources: QoderStatusSources): Promise<QoderStatusDto> {
  const settingsValue = await sources.settings.status()
  const outputBudget = sources.outputBudget
  // Share the adapter's convergence rule so fallback catalogs are not wiped by live-catalog allowlists.
  const enabledModelIds = convergeQoderSelection(
    settingsValue.enabledModelIds,
    qoderCatalogIsLive(sources.region),
    sources.catalog,
  )
  const env = sources.options.env ?? process.env
  return {
    ...buildCommonOAuthStatus(QODER_PROVIDER_ID, sources, settingsValue, getQoderLoginStatus()),
    checkinEnabled: settingsValue.checkinEnabled === true,
    checkinAutoClaim: settingsValue.checkinAutoClaim === true,
    sotaModelsRequireCredits: settingsValue.sotaModelsRequireCredits === true,
    maxTokensOverrides: settingsValue.maxTokensOverrides,
    region: sources.region,
    catalogRefreshing: sources.catalogRefreshing,
    queue: currentQoderQueuePosition() ?? null,
    models: catalogModelOptions(sources.catalog, {
      enabledModelIds,
      contextWindowOverrides: settingsValue.contextWindowOverrides,
      outputBudget: (entry) => resolveQoderOutputBudgetDetail({
        modelKey: entry.upstreamKey,
        catalogMaxTokens: entry.catalogMaxTokens,
        modelDefaultTokens: entry.modelMaxTokens,
        budget: outputBudget,
        maxTokensOverride: settingsValue.maxTokensOverrides[entry.id],
        env,
      }),
    }),
    enabledModelIds,
  }
}

function patchFromBody(body: Record<string, unknown>): QoderSettingsPatch {
  const patch: QoderSettingsPatch = parseCommonOAuthSettingsPatch(body, isQoderReasoningEffort)
  // Tri-state model selection: null means unfiltered, [] means all disabled.
  if (body.enabledModelIds === null) patch.enabledModelIds = null
  if (typeof body.checkinEnabled === 'boolean') patch.checkinEnabled = body.checkinEnabled
  if (typeof body.checkinAutoClaim === 'boolean') patch.checkinAutoClaim = body.checkinAutoClaim
  if (typeof body.sotaModelsRequireCredits === 'boolean') patch.sotaModelsRequireCredits = body.sotaModelsRequireCredits
  if (isRecord(body.maxTokensOverrides)) {
    const overrides: ContextWindowOverridePatch = {}
    for (const [key, raw] of Object.entries(body.maxTokensOverrides)) {
      if (key.trim() === '') continue
      if (raw === null) overrides[key] = null
      else if (isValidQoderMaxOutputTokens(raw)) overrides[key] = raw
    }
    if (Object.keys(overrides).length > 0) patch.maxTokensOverrides = overrides
  }
  return patch
}

/** Fall back to `global` (the only region supporting device flow); PAT exchange self-corrects region mismatches. */
function regionFromBody(body: Record<string, unknown>): QoderRegion {
  return isQoderRegion(body.region) ? body.region : 'global'
}

/**
 * Register Qoder HTTP routes.
 *
 * Credentials stay in the account pool (which also handles token expiry/refresh);
 * `POST /settings` is the sole settings write path.
 */
export function registerQoderRoutes(
  ctx: Context,
  settings: QoderSettingsSource,
  options: QoderRouteOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const accountPool = options.accountPool
  const envOpt = options.env === undefined ? {} : { env: options.env }
  const fetchOpt = options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }
  const checkinService = accountPool === undefined
    ? null
    : new QoderCheckinAutoClaimService({
      fetchFn,
      ...envOpt,
      ...(options.checkinAutoClaimIntervalMs === undefined ? {} : { intervalMs: options.checkinAutoClaimIntervalMs }),
      ready: () => settings.ready?.() ?? Promise.resolve(),
      settings: async () => {
        const value = await settings.status()
        return {
          checkinEnabled: value.checkinEnabled === true,
          checkinAutoClaim: value.checkinAutoClaim === true,
        }
      },
      target: () => accountPool.getQuotaReadTarget(fetchFn),
      targets: () => accountPool.getCheckinTargets(fetchFn),
      ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    })
  checkinService?.start()

  // Keep catalog and SOTA refresh gates separate from quota so distinct TTLs do not block one another.
  const catalogRefresh = new QuotaRefresh()
  const sotaRefresh = new QuotaRefresh()
  // Used only when no account pool is mounted (headless host / tests).
  const singleCredentialStore = new QoderCredentialStore()

  const readOutputBudget = async (): Promise<QoderOutputBudget | undefined> => {
    const credentials = accountPool === undefined
      ? await singleCredentialStore.read().catch(() => null)
      : (await accountPool.getQuotaReadTarget(fetchFn).catch(() => null))?.credentials ?? null
    if (credentials === null) return undefined
    return loadQoderOutputBudget(upstreamCredentialOf(credentials), { fetchFn, ...envOpt })
  }

  // Regions with remaining SOTA credits from the latest full-pool sweep; null = not yet scanned.
  let sotaRegions: Set<QoderRegion> | null = null
  let disposed = false

  const refreshSotaAvailability = async (force: boolean): Promise<void> => {
    if (!(await settings.status()).sotaModelsRequireCredits) {
      sotaRegions = null
      return
    }
    const regions = new Set<QoderRegion>()
    if (accountPool !== undefined) {
      const ids = new Set(await accountPool.sotaAccountIds({ fetchFn, force, ...envOpt }))
      const data = await accountPool.read()
      for (const account of data.accounts) {
        if (ids.has(account.id)) regions.add(account.region)
      }
    } else {
      const stored = await singleCredentialStore.read()
      if (stored !== null) {
        const read = await loadQoderQuota(upstreamCredentialOf(stored), {
          fetchFn,
          force,
          cacheKey: stored.uid ?? stored.accessToken,
          ...envOpt,
        })
        if (read.ok && qoderSotaRemaining(read.snapshot) > 0) regions.add(stored.region)
      }
    }
    const fingerprint = [...regions].sort().join('|')
    const previous = sotaRegions === null ? null : [...sotaRegions].sort().join('|')
    if (fingerprint === previous) return
    sotaRegions = regions
    if (!disposed) ctx.emit?.('llm/adapters-updated')
  }

  void settings.ready?.().catch(() => undefined)
    .then(() => sotaRefresh.start(() => refreshSotaAvailability(false)))
  const stopSotaTimer = startUnrefInterval(
    () => { sotaRefresh.start(() => refreshSotaAvailability(true)) },
    options.sotaRefreshIntervalMs !== undefined && options.sotaRefreshIntervalMs > 0
      ? options.sotaRefreshIntervalMs
      : QODER_SOTA_REFRESH_INTERVAL_MS,
  )

  const saveLoginCredential = async (credentials: QoderCredentials): Promise<void> => {
    if (accountPool !== undefined) return void await accountPool.addAccount(credentials)
    await singleCredentialStore.write(credentials)
  }

  const saveAdoptedCredential = async (adopted: QoderAdoptedCredential): Promise<void> => {
    if (accountPool !== undefined) return void await accountPool.addAdoptedCredential(adopted)
    await singleCredentialStore.write(adopted.credentials)
  }

  const quota = createOAuthQuotaState({
    accountPool,
    fetchFn,
    autoRefresh: options.fetchFn !== undefined && accountPool !== undefined,
    loadQuota: (target, force) => loadQoderQuota(upstreamCredentialOf(target.credentials), {
      fetchFn,
      force,
      cacheKey: target.accountId,
      ...envOpt,
    }),
  })

  // Emit only when the fingerprint actually changes so background status polls never thrash selectors.
  const refreshCatalogAndAnnounce = async (force: boolean): Promise<boolean> => {
    if (accountPool === undefined) return false
    const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
    if (target === null) return false
    const { region } = target.credentials
    const before = qoderCatalogFingerprint(region)
    await loadQoderModelCatalog(upstreamCredentialOf(target.credentials), { fetchFn, force, ...envOpt }).catch(() => undefined)
    const changed = qoderCatalogFingerprint(region) !== before
    if (changed) ctx.emit?.('llm/adapters-updated')
    return changed
  }

  // Decide catalog refresh from the same pool snapshot used to build the status DTO.
  const readStatusWithCatalogDecision = async (): Promise<{
    status: QoderStatusDto
    catalogWanted: boolean
  }> => {
    const pool = toPoolSlice(await qoderPoolStatus(accountPool))
    const account = pickPoolAccount(pool)
    const region = account?.region ?? 'global'
    const settingsValue = await settings.status()
    const catalog = cachedQoderModelCatalog(region)
    const visibleCatalog = settingsValue.sotaModelsRequireCredits && sotaRegions?.has(region) !== true
      ? catalog.filter((model) => !isQoderSotaModelEntry(model))
      : catalog
    const catalogWanted = accountPool !== undefined && pool.accounts.length > 0 && qoderCatalogNeedsRefresh(region)
    const outputBudget = await readOutputBudget()
    const status = await getQoderStatus({
      options: accountPool === undefined ? { ...options, accountPool: undefined } : options,
      settings,
      region,
      pool,
      account,
      catalog: visibleCatalog,
      quota: quota.snapshot(),
      quotaRefreshing: quota.refreshing(),
      catalogRefreshing: catalogRefresh.refreshing || (catalogWanted && accountPool !== undefined),
      ...(outputBudget === undefined ? {} : { outputBudget }),
      // Suppress empty-pool target lookup errors on signed-out cards.
      quotaError: pool.accounts.length === 0 ? null : quota.error(),
      cacheStats: readQoderCacheStats(),
    })
    return { status, catalogWanted }
  }

  const readStatus = async (): Promise<QoderStatusDto> => (await readStatusWithCatalogDecision()).status

  const handleCheckin = async (method: string, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!(await settings.status()).checkinEnabled) {
      if (method === 'GET') {
        return sendJson(response, 200, { ok: true, value: { enabled: false, campaigns: [] } })
      }
      return sendJson(response, 400, { ok: false, error: 'Check-in is disabled.' })
    }
    if (accountPool === undefined) {
      return sendJson(response, 400, { ok: false, error: 'Add an account first.' })
    }
    if (method === 'GET') {
      const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
      if (target === null) return sendJson(response, 400, { ok: false, error: 'Sign in an account first.' })
      const campaigns = await listQoderCampaigns(target.credentials, { fetchFn, ...envOpt })
      const value: QoderCheckinListDto = { enabled: true, campaigns: campaigns.map(qoderCheckinCampaignDto) }
      return sendJson(response, 200, { ok: true, value })
    }
    if (!requireSameOriginPost(request, response)) return
    const body = await readRequestJson(request)
    const campaignId = typeof body.campaignId === 'string' ? body.campaignId : ''
    if (campaignId === '') return sendJson(response, 400, { ok: false, error: 'campaignId is required.' })
    // Share the serial auto-claim queue so manual clicks and timer ticks cannot double-submit.
    if (checkinService === null) return sendJson(response, 400, { ok: false, error: 'Add an account first.' })
    try {
      const claimed = await checkinService.claimManual(campaignId)
      return sendJson(response, 200, { ok: true, value: claimed })
    } catch (error) {
      if (error instanceof QoderCheckinAlreadyAttemptedError) {
        return sendJson(response, 409, { ok: false, error: messageOf(error) })
      }
      throw error
    }
  }

  const dispose = registerOAuthPoolRoutes({
    ctx,
    routePrefix: QODER_ROUTE_PREFIX,
    accountPool,
    accountErrors: {
      poolNotInstalled: () => t('qo.poolNotInstalled'),
      unknownStrategy: () => t('qo.unknownStrategy'),
      unknownAccountAction: (action) => t('qo.unknownAccountAction', { action }),
    },
    settings,
    parseSettingsPatch: patchFromBody,
    afterSettingsUpdate: (patch) => {
      if (patch.maxTokensOverrides !== undefined || patch.sotaModelsRequireCredits !== undefined) {
        ctx.emit?.('llm/adapters-updated')
      }
      if (patch.sotaModelsRequireCredits !== undefined) {
        sotaRefresh.start(() => refreshSotaAvailability(true))
      }
      if (patch.checkinEnabled === true || patch.checkinAutoClaim === true) {
        void checkinService?.runAuto().catch(() => undefined)
      }
    },
    readStatus,
    onGetStatus: async () => {
      await quota.triggerOnStatus()
      sotaRefresh.start(() => refreshSotaAvailability(false))
      const { status, catalogWanted } = await readStatusWithCatalogDecision()
      if (catalogWanted && accountPool !== undefined) {
        catalogRefresh.start(() => refreshCatalogAndAnnounce(false))
      }
      return status
    },
    // Host never opens the browser for Qoder; the settings card calls window.open on the returned URL.
    onStartLogin: (body) => beginQoderLogin(regionFromBody(body), {
      ...fetchOpt,
      ...envOpt,
      onSave: async (credentials) => {
        await saveLoginCredential(credentials)
        await refreshCatalogAndAnnounce(true)
      },
    }),
    getLoginStatus: getQoderLoginStatus,
    resetLogin: resetQoderLogin,
    onManualLogin: async (body) => {
      const token = typeof body.token === 'string' ? body.token : ''
      if (token.trim() === '') return { ok: false, error: t('qo.pastePat') }
      const exchanged = await attempt(() => qoderCredentialsFromPat(token, regionFromBody(body), { fetchFn, ...envOpt }))
      if (!exchanged.ok) return exchanged
      await saveLoginCredential(exchanged.value)
      await refreshCatalogAndAnnounce(true)
      return { ok: true, value: undefined }
    },
    onAdopt: async (): Promise<QoderAdoptResultDto> => {
      const outcome = await adoptQoderSignIn({ ...envOpt, ...fetchOpt })
      if (outcome.adopted !== undefined) {
        await saveAdoptedCredential(outcome.adopted)
        await refreshCatalogAndAnnounce(true)
      }
      return outcome.result
    },
    onTestConnection: (): Promise<QoderConnectionDto> => probeCatalogConnection({
      accountPool,
      fetchFn,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      notSignedInError: t('qo.notSignedIn', { provider: PROVIDER_NAME }),
      buildRequest: (raw) => {
        const credentials = upstreamCredentialOf(raw)
        const env = options.env ?? process.env
        const url = qoderModelListUrl(credentials.region, env)
        return {
          url,
          headers: buildQoderCosyHeaders(qoderCosyIdentityOf(credentials, env), {
            encodedBody: '',
            url,
            accept: 'application/json',
            withContentType: false,
          }),
        }
      },
      httpError: (status, detail) =>
        t('qo.catalogHttp', { status })
        + (detail === '' ? '' : '：' + detail.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 160)),
      parseModels: (payload, raw) => parseQoderModelListing(payload, raw.region),
    }),
    onRefreshQuota: async () => {
      await quota.forceRefresh()
      await sotaRefresh.run(() => refreshSotaAvailability(true))
    },
    onRefreshCatalog: async () => {
      await refreshCatalogAndAnnounce(true)
    },
    onCustomRoute: async (path, method, request, response) => {
      if (path === 'checkin') {
        await handleCheckin(method, request, response)
        return true
      }
      return false
    },
  })

  return () => {
    disposed = true
    stopSotaTimer()
    checkinService?.dispose()
    dispose()
  }
}

/** Non-blocking startup catalog warmup; loads the disk snapshot and observes background refresh changes. */
export async function warmQoderCatalogOnStartup(
  ctx: Context,
  options: QoderRouteOptions = {},
): Promise<void> {
  const accountPool = options.accountPool
  if (accountPool === undefined) return
  const fetchFn = options.fetchFn ?? fetch
  const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
  if (target === null) return
  const { region } = target.credentials
  const baseline = await warmQoderModelCatalog(upstreamCredentialOf(target.credentials), {
    fetchFn,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  if (qoderCatalogFingerprint(region) !== baseline) ctx.emit?.('llm/adapters-updated')
  // Use the post-warmup fingerprint so an already-emitted update is not emitted twice.
  void observeQoderCatalogChange(ctx, region, qoderCatalogFingerprint(region))
}

async function observeQoderCatalogChange(
  ctx: Context,
  region: QoderRegion,
  before: string,
): Promise<void> {
  const deadline = Date.now() + QODER_CATALOG_OBSERVE_MS
  while (qoderCatalogNeedsRefresh(region, Date.now()) && Date.now() < deadline) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, QODER_CATALOG_OBSERVE_POLL_MS)
      timer.unref?.()
    })
  }
  if (qoderCatalogFingerprint(region) !== before) ctx.emit?.('llm/adapters-updated')
}
