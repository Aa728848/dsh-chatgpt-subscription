import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { t } from '../../common/i18n/index.ts'
import type { PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import {
  STEP_CODE_PROVIDER_ID,
  STEP_CODE_ROUTE_PREFIX,
  isStepCodeReasoningEffort,
  type StepCodeAccountSummaryDto,
  type StepCodeAdoptResultDto,
  type StepCodeCacheStatsDto,
  type StepCodeCampaignStatusDto,
  type StepCodeConnectionDto,
  type StepCodeProfile,
  type StepCodeQuotaCredentialStatusDto,
  type StepCodeQuotaSnapshotDto,
  type StepCodeStatusDto,
} from '../../../shared/step-code-contracts.ts'
import {
  attempt,
  buildCommonOAuthStatus,
  createOAuthQuotaState,
  createSettingsSource,
  openPlatformBrowser,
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
  cachedStepCodeModelCatalog,
  readStepCodeCacheHint,
  readStepCodeCacheStats,
} from './adapter.ts'
import { adoptStepCodeSignIn, type StepCodeAdoptedCredential } from './adopt.ts'
import { stepCodePoolStatus, type StepCodeAccountPool } from './account-pool.ts'
import {
  OASIS_MANUAL_PASTE_HINT,
  loadStepModelCatalog,
  loadStepQuota,
  manualStepCodeQuotaCredential,
  parseStepModelCatalog,
  signInOasisQuotaCredential,
  stepCodeErrorDetail,
  stepCodeModelHeaders,
  stepModelCatalogUrl,
  type StepCodeQuotaCredential as StepCodeQuotaReadCredential,
  type StepCodeUpstreamCredential,
} from './client.ts'
import { catalogModelOptions, type StepCodeModelEntry } from './model-catalog.ts'
import { StepCodeCampaignService } from './campaign.ts'
import {
  beginStepCodeLogin,
  getStepCodeLoginStatus,
  resetStepCodeLogin,
  stepCodeCredentialFromApiKey,
  type StepCodeStoredCredential,
} from './oauth.ts'
import {
  StepCodeCredentialStore,
  StepCodeModelSettingsStore,
  StepCodeQuotaCredentialStore,
  credentialsFromAdopt,
  credentialsFromApiKey,
  credentialsFromLogin,
  type StepCodeModelSettings,
  type StepCodePreferenceStore,
  type StepCodeQuotaCredential as StoredQuotaCredential,
  type StepCodeSettingsPatch,
} from './token-store.ts'
import {
  CAMPAIGN_TICK_MS,
  DEFAULT_PROFILE,
  DISCOVERY_TIMEOUT_MS,
  PROVIDER_NAME,
  normalizeProfile,
} from './types.ts'

export { openPlatformBrowser }

export function stepCodeSubPathOf(requestUrl: string): string {
  return routeSubPathOf(requestUrl, STEP_CODE_ROUTE_PREFIX)
}

export interface StepCodeSettingsSource extends RouteSettingsSource<StepCodeModelSettings, StepCodeSettingsPatch> {}

/** Prefer registered preference backend; fall back to the JSON file beside credentials. */
export function stepCodeSettingsSource(
  preferences: StepCodePreferenceStore | undefined,
  fallback: StepCodeModelSettingsStore,
): StepCodeSettingsSource {
  return createSettingsSource(preferences, fallback)
}

/**
 * Audit-only client version reported when starting the OAuth flow.
 * Leave undefined on read failure so `oauth.ts` falls back to `0.0.0-unknown`.
 */
let pluginVersion: string | undefined | null = null
function clientVersion(): string | undefined {
  if (pluginVersion === null) {
    try {
      const manifest = createRequire(import.meta.url)('../package.json') as { version?: unknown }
      pluginVersion = typeof manifest.version === 'string' ? manifest.version : undefined
    } catch {
      pluginVersion = undefined
    }
  }
  return pluginVersion ?? undefined
}

export interface StepCodeRouteOptions extends OAuthBaseRouteOptions<StepCodeAccountPool> {
  quotaCredentialStore?: StepCodeQuotaCredentialStore
  /** Optional browser opener; omitted by default because the settings card opens the URL itself. */
  openBrowser?: (url: string) => void
  promptCache?: PromptCacheOverride
  /** Campaign scheduler overrides; defaults to 5-minute auto checks in production. */
  campaign?: {
    enabled?: boolean
    tickMs?: number
    statePath?: string
    now?: () => number
  }
}

function upstreamCredentialOf(credentials: { access: string; profile: StepCodeProfile; uid?: string }): StepCodeUpstreamCredential {
  return {
    apiKey: credentials.access,
    profile: credentials.profile,
    ...(credentials.uid === undefined ? {} : { uid: credentials.uid }),
  }
}

function quotaReadCredentialOf(stored: StoredQuotaCredential): StepCodeQuotaReadCredential {
  return {
    token: stored.token,
    deviceId: stored.deviceId,
    source: stored.source,
    ...(stored.account === null ? {} : { account: stored.account }),
    ...(stored.expiresAt === null ? {} : { expiresAt: stored.expiresAt }),
  }
}

/** Public status projection of the quota credential; secret token never crosses the route boundary. */
function quotaCredentialStatusOf(
  stored: StoredQuotaCredential | null,
  error: string | null,
): StepCodeQuotaCredentialStatusDto {
  if (stored === null) {
    return { hasCredential: false, source: null, account: null, expiresAt: null, error }
  }
  return {
    hasCredential: true,
    source: stored.source,
    account: stored.account,
    expiresAt: stored.expiresAt,
    error,
  }
}

export interface StepCodePoolSlice extends OAuthPoolSlice<StepCodeAccountSummaryDto> {}

export interface StepCodeStatusSources extends OAuthBaseStatusSources<
  StepCodeRouteOptions,
  StepCodeSettingsSource,
  StepCodeAccountSummaryDto,
  StepCodeModelEntry,
  StepCodeQuotaSnapshotDto,
  StepCodeCacheStatsDto
> {
  /** Profile used for the next login (uniquely determines region). */
  profile: StepCodeProfile
  quotaCredential: StepCodeQuotaCredentialStatusDto
  campaign: StepCodeCampaignStatusDto
}

export async function getStepCodeStatus(sources: StepCodeStatusSources): Promise<StepCodeStatusDto> {
  const settingsValue = await sources.settings.status()
  const cacheHint = readStepCodeCacheHint(undefined, sources.options.promptCache)
  return {
    ...buildCommonOAuthStatus(STEP_CODE_PROVIDER_ID, sources, settingsValue, getStepCodeLoginStatus()),
    profile: sources.profile,
    models: catalogModelOptions(sources.catalog, {
      enabledModelIds: settingsValue.enabledModelIds,
      contextWindowOverrides: settingsValue.contextWindowOverrides,
    }),
    quotaCredential: sources.quotaCredential,
    cacheRequestParams: settingsValue.cacheRequestParams === true,
    campaign: sources.campaign,
    ...(cacheHint === null ? {} : { cacheHint }),
  }
}

function patchFromBody(body: Record<string, unknown>): StepCodeSettingsPatch {
  const patch: StepCodeSettingsPatch = parseCommonOAuthSettingsPatch(body, isStepCodeReasoningEffort)
  if (typeof body.cacheRequestParams === 'boolean') patch.cacheRequestParams = body.cacheRequestParams
  if (typeof body.autoClaimCampaigns === 'boolean') patch.autoClaimCampaigns = body.autoClaimCampaigns
  return patch
}

function profileFromBody(body: Record<string, unknown>): StepCodeProfile {
  return normalizeProfile(body.profile) ?? DEFAULT_PROFILE
}

/**
 * Register Step Code HTTP routes.
 *
 * Credentials stay in the account pool and encrypted quota store; `POST /settings`
 * is the sole settings write path. Step Code credentials do not expire or refresh,
 * so account `relogin` only clears local auth-failed/cooldown markers.
 */
export function registerStepCodeRoutes(
  ctx: Context,
  settings: StepCodeSettingsSource,
  options: StepCodeRouteOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const accountPool = options.accountPool
  const envOpt = options.env === undefined ? {} : { env: options.env }
  const fetchOpt = options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }
  const quotaStore = options.quotaCredentialStore ?? new StepCodeQuotaCredentialStore()
  const open = options.openBrowser ?? (() => undefined)

  // undefined = not read yet; cache decrypted credential across status polls.
  let quotaCredential: StoredQuotaCredential | null | undefined
  const readQuotaCredential = async (): Promise<StoredQuotaCredential | null> => {
    if (quotaCredential === undefined) {
      quotaCredential = await quotaStore.read().catch(() => null)
    }
    return quotaCredential
  }

  const saveQuotaCredential = async (
    credential: StepCodeQuotaReadCredential,
    fallbackAccount: string | null,
  ): Promise<void> => {
    const stored: StoredQuotaCredential = {
      token: credential.token,
      deviceId: credential.deviceId,
      account: credential.account ?? fallbackAccount,
      source: credential.source,
      expiresAt: credential.expiresAt ?? null,
    }
    await quotaStore.write(stored)
    quotaCredential = stored
  }

  // Used only when no account pool is mounted (headless host / tests).
  const singleCredentialStore = new StepCodeCredentialStore()

  // Keep the three credential sources separate: pool entries and single-file records differ in shape.
  const saveLoginCredential = async (credentials: StepCodeStoredCredential): Promise<void> => {
    if (accountPool !== undefined) return void await accountPool.addAccount(credentials)
    await singleCredentialStore.write(credentialsFromLogin({
      apiKey: credentials.access,
      profile: credentials.profile,
      uid: credentials.uid,
    }))
  }

  const savePastedCredential = async (credentials: StepCodeStoredCredential): Promise<void> => {
    if (accountPool !== undefined) return void await accountPool.addApiKeyCredential(credentials)
    await singleCredentialStore.write(credentialsFromApiKey({
      apiKey: credentials.access,
      profile: credentials.profile,
    }))
  }

  const saveAdoptedCredential = async (adopted: StepCodeAdoptedCredential): Promise<void> => {
    if (accountPool !== undefined) return void await accountPool.addAdoptedCredential(adopted)
    await singleCredentialStore.write(credentialsFromAdopt({
      apiKey: adopted.credentials.access,
      profile: adopted.credentials.profile,
      uid: adopted.credentials.uid,
      sourcePath: adopted.sourcePath ?? '',
    }))
  }

  const quota = createOAuthQuotaState({
    accountPool,
    fetchFn,
    autoRefresh: options.fetchFn !== undefined && accountPool !== undefined,
    loadQuota: async (target, force) => {
      const stored = await readQuotaCredential()
      if (stored === null) {
        return {
          ok: false,
          error: PROVIDER_NAME + ' 还没有开发者中心凭据，额度读不了。' + OASIS_MANUAL_PASTE_HINT,
        }
      }
      return loadStepQuota(quotaReadCredentialOf(stored), target.profile, {
        fetchFn,
        force,
        cacheKey: target.accountId,
        ...envOpt,
      })
    },
  })

  // Without an account pool we cannot determine the quota credential's region reliably.
  const campaignPool = accountPool
  const campaignService = campaignPool !== undefined
    && options.fetchFn !== undefined
    && options.campaign?.enabled !== false
    ? new StepCodeCampaignService({
      ...fetchOpt,
      ...envOpt,
      ...(options.campaign?.statePath === undefined ? {} : { statePath: options.campaign.statePath }),
      ...(options.campaign?.now === undefined ? {} : { now: options.campaign.now }),
      settings: async () => ({ autoClaimCampaigns: (await settings.status()).autoClaimCampaigns === true }),
      credential: async () => {
        const stored = await readQuotaCredential()
        return stored === null ? null : quotaReadCredentialOf(stored)
      },
      profile: async () => (await campaignPool.getQuotaReadTarget(fetchFn)).profile,
      onSettled: () => quota.refresh(true),
    })
    : null

  const refreshCatalog = async (force: boolean): Promise<void> => {
    if (accountPool === undefined) return
    const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
    if (target === null) return
    await loadStepModelCatalog(upstreamCredentialOf(target.credentials), { fetchFn, force, ...envOpt }).catch(() => undefined)
  }

  const poolSlice = async (): Promise<StepCodePoolSlice> => toPoolSlice(await stepCodePoolStatus(accountPool))

  const readStatus = async (): Promise<StepCodeStatusDto> => {
    const pool = await poolSlice()
    const account = pickPoolAccount(pool)
    const profile = account?.profile ?? DEFAULT_PROFILE
    const stored = await readQuotaCredential()
    const campaign: StepCodeCampaignStatusDto = campaignService === null
      ? {
        enabled: (await settings.status()).autoClaimCampaigns === true,
        state: 'unavailable',
        checkedAt: null,
        lastAttemptAt: null,
        retryAfterSeconds: null,
        verifyUrl: null,
        error: '需要 Step Code 号池才能确定活动区域。',
      }
      : await campaignService.status()
    const rawQuotaError = quota.error()
    return getStepCodeStatus({
      options: accountPool === undefined ? { ...options, accountPool: undefined } : options,
      settings,
      profile,
      pool,
      account,
      catalog: cachedStepCodeModelCatalog(profile),
      quota: quota.snapshot(),
      quotaCredential: quotaCredentialStatusOf(stored, rawQuotaError),
      quotaRefreshing: quota.refreshing(),
      // Suppress empty-pool target lookup errors on signed-out cards.
      quotaError: pool.accounts.length === 0 ? null : rawQuotaError,
      cacheStats: readStepCodeCacheStats(),
      campaign,
    })
  }

  const handleQuotaCredential = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!requireSameOriginPost(request, response)) return
    const body = await readRequestJson(request)
    const mode = typeof body.mode === 'string' ? body.mode : ''
    const profile = pickPoolAccount(await poolSlice())?.profile ?? DEFAULT_PROFILE
    if (mode === 'clear') {
      await quotaStore.delete()
      quotaCredential = null
    } else if (mode === 'password') {
      const account = typeof body.account === 'string' ? body.account.trim() : ''
      // Password stays local to the sign-in call: never persisted, logged, or returned in DTOs.
      const password = typeof body.password === 'string' ? body.password : ''
      if (account === '') return sendJson(response, 400, { ok: false, error: t('sc.missingAccount') })
      if (password === '') return sendJson(response, 400, { ok: false, error: t('sc.missingPassword') })
      const signed = await attempt(() => signInOasisQuotaCredential({ profile, account, password, fetchFn, ...envOpt }))
      if (!signed.ok) return sendJson(response, 400, { ok: false, error: signed.error })
      await saveQuotaCredential(signed.value, account)
    } else if (mode === 'manual') {
      const token = typeof body.token === 'string' ? body.token : ''
      const account = typeof body.account === 'string' ? body.account.trim() : ''
      const pasted = await attempt(() => manualStepCodeQuotaCredential(token, account === '' ? {} : { account }))
      if (!pasted.ok) return sendJson(response, 400, { ok: false, error: pasted.error })
      await saveQuotaCredential(pasted.value, null)
    } else {
      return sendJson(response, 400, { ok: false, error: t('sc.unknownQuotaCredentialMode', { mode }) })
    }
    await quota.forceRefresh()
    return sendJson(response, 200, { ok: true, value: await readStatus() })
  }

  const dispose = registerOAuthPoolRoutes({
    ctx,
    routePrefix: STEP_CODE_ROUTE_PREFIX,
    accountPool,
    accountErrors: {
      poolNotInstalled: () => t('sc.poolNotInstalled'),
      unknownStrategy: () => t('sc.unknownStrategy'),
      unknownAccountAction: (action) => t('sc.unknownAccountAction', { action }),
    },
    settings,
    parseSettingsPatch: patchFromBody,
    afterSettingsUpdate: (patch) => {
      if (patch.autoClaimCampaigns === true) {
        void campaignService?.run('auto').catch(() => undefined)
      }
    },
    readStatus,
    onGetStatus: async () => {
      await quota.triggerOnStatus()
      return readStatus()
    },
    onStartLogin: (body) => beginStepCodeLogin(profileFromBody(body), {
      ...fetchOpt,
      ...envOpt,
      ...(clientVersion() === undefined ? {} : { version: clientVersion() }),
      onSave: async (credentials) => {
        await saveLoginCredential(credentials)
        await refreshCatalog(true)
      },
    }),
    afterStartLogin: (flow) => {
      if (flow.status === 'pending' && typeof flow.authorizeUrl === 'string' && flow.authorizeUrl !== '') {
        open(flow.authorizeUrl)
      }
    },
    getLoginStatus: getStepCodeLoginStatus,
    resetLogin: resetStepCodeLogin,
    onManualLogin: async (body) => {
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
      if (apiKey.trim() === '') return { ok: false, error: t('sc.pastePlatformKey') }
      await savePastedCredential(stepCodeCredentialFromApiKey(profileFromBody(body), apiKey))
      await refreshCatalog(true)
      return { ok: true, value: undefined }
    },
    onAdopt: async (): Promise<StepCodeAdoptResultDto> => {
      const outcome = await adoptStepCodeSignIn(envOpt)
      if (outcome.adopted !== undefined) {
        await saveAdoptedCredential(outcome.adopted)
        await refreshCatalog(true)
      }
      return outcome.result
    },
    onTestConnection: (): Promise<StepCodeConnectionDto> => probeCatalogConnection({
      accountPool,
      fetchFn,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      notSignedInError: t('sc.notSignedIn', { provider: PROVIDER_NAME }),
      buildRequest: (raw) => {
        const credentials = upstreamCredentialOf(raw)
        return {
          url: stepModelCatalogUrl(credentials.profile, options.env ?? process.env),
          headers: stepCodeModelHeaders(credentials),
        }
      },
      httpError: (status, detail) =>
        t('sc.catalogHttp', { status }) + (detail === '' ? '' : '：' + stepCodeErrorDetail(detail, 160)),
      parseModels: (payload) => parseStepModelCatalog(payload),
    }),
    onRefreshQuota: () => quota.forceRefresh(),
    onRefreshCatalog: () => refreshCatalog(true),
    onCustomRoute: async (path, _method, request, response) => {
      if (path === 'campaign/check') {
        if (!requireSameOriginPost(request, response)) return true
        // Read-only campaign inspection; never submits claims even when auto-claim is enabled.
        await campaignService?.run('check')
        sendJson(response, 200, { ok: true, value: await readStatus() })
        return true
      }
      if (path === 'quota/credential') {
        await handleQuotaCredential(request, response)
        return true
      }
      return false
    },
  })

  const stopCampaignTimer = campaignService === null
    ? undefined
    : startUnrefInterval(() => {
      void campaignService.run('auto').catch(() => undefined)
    }, options.campaign?.tickMs ?? CAMPAIGN_TICK_MS)
  if (campaignService !== null) {
    void Promise.resolve(settings.ready?.())
      .catch(() => undefined)
      .then(() => campaignService.run('auto'))
      .catch(() => undefined)
  }

  return () => {
    stopCampaignTimer?.()
    campaignService?.dispose()
    dispose()
  }
}
