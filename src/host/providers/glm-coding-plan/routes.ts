import type { Context } from '@deepseek-ai/cordis'
import { t } from '../../common/i18n/index.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import { readRouteOption as readOption } from '../../common/route-http.ts'
import {
  GLM_CODING_PLAN_PROVIDER_ID,
  GLM_CODING_PLAN_ROUTE_PREFIX,
  type GlmAdoptResultDto,
  type GlmConnectionDto,
  type GlmLoginFlowStatus,
  type GlmRegion,
  type GlmStatusDto,
} from '../../../shared/glm-coding-plan-contracts.ts'
import {
  DEFAULT_REGION,
  PROVIDER_NAME,
  isGlmReasoningEffort,
  normalizeRegion,
} from './types.ts'
import {
  GLM_MODEL_CATALOG,
  catalogModelOptions,
  catalogSize,
  canonicalGlmModelIds,
  canonicalGlmModelOverrideKeys,
  modelsForRegion,
} from './model-catalog.ts'
import {
  clearCachedCatalog,
  getCachedCatalog,
  getCachedQuota,
  fetchGlmQuota,
  loadCatalog,
} from './client.ts'
import { exchangeForCodingPlanKey, verifyCodingPlanKey } from './exchange.ts'
import { adoptZcodeSignIn } from './adopt.ts'
import {
  beginWebLogin,
  cancelWebLogin,
  getWebLoginStatus,
  pollWebLogin,
  submitLoginCode,
  type GlmCliCredentials,
  type GlmWebLogin,
} from './oauth.ts'
import {
  credentialsFromCliLogin,
  type GlmCodingPlanCredentials,
  type GlmCodingPlanModelSettings,
  type GlmCodingPlanModelSettingsStore,
  type GlmCodingPlanPreferenceStore,
  type GlmCodingPlanSettingsPatch,
} from './token-store.ts'
import {
  glmCodingPlanPoolStatus,
  type GlmCodingPlanAccountPool,
} from './account-pool.ts'
import {
  createSettingsSource,
  messageOf,
  parseCommonOAuthSettingsPatch,
  registerOAuthPoolRoutes,
  routeSubPathOf,
} from '../_shared/oauth-pool-routes.ts'

/** 设置来源：register 后端优先，没有就落回凭据旁边的 JSON 文件。 */
export function glmCodingPlanSettingsSource(
  preferences: GlmCodingPlanPreferenceStore | undefined,
  fallback: GlmCodingPlanModelSettingsStore,
): GlmCodingPlanSettingsSource {
  return createSettingsSource(preferences, fallback)
}

export function glmSubPathOf(requestUrl: string): string {
  return routeSubPathOf(requestUrl, GLM_CODING_PLAN_ROUTE_PREFIX)
}

/** Pick only browser-safe login fields so host secrets (`credentials`, `loginId`) never cross the wire. */
function loginStatusOf(login: GlmWebLogin | null): GlmLoginFlowStatus {
  if (login === null) return { status: 'idle' }
  const out: GlmLoginFlowStatus = { status: login.status }
  if (login.region !== undefined) out.region = login.region
  if (login.authorizeUrl !== undefined) out.authorizeUrl = login.authorizeUrl
  if (login.startedAt !== undefined) out.startedAt = login.startedAt
  if (login.completedAt !== undefined) out.completedAt = login.completedAt
  if (login.expiresAt !== undefined) out.expiresAt = login.expiresAt
  if (login.pollIntervalSec !== undefined) out.pollIntervalSec = login.pollIntervalSec
  if (login.progress !== undefined) out.progress = login.progress
  if (login.email !== undefined) out.email = login.email
  if (login.error !== undefined) out.error = login.error
  if (login.retryable !== undefined) out.retryable = login.retryable
  return out
}

export interface GlmCodingPlanRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  accountPool?: GlmCodingPlanAccountPool
  /** Defaults to no-op because the browser card opens the authorization URL itself. */
  openBrowser?: (url: string) => void
}

export interface GlmCodingPlanSettingsSource {
  status(): GlmCodingPlanModelSettings | Promise<GlmCodingPlanModelSettings>
  update(patch: GlmCodingPlanSettingsPatch): Promise<GlmCodingPlanModelSettings>
}

/** Prefer in-memory cache over bundled catalog so polled status reads never hit upstream. */
function catalogFor(region: GlmRegion): readonly typeof GLM_MODEL_CATALOG[number][] {
  const cached = getCachedCatalog(region)
  return cached.length > 0 ? cached : modelsForRegion(region, GLM_MODEL_CATALOG)
}

export function glmCatalogSize(): number {
  return catalogSize(GLM_MODEL_CATALOG)
}

export interface GlmStatusSources {
  options: GlmCodingPlanRouteOptions
  settings: GlmCodingPlanSettingsSource
  latestLogin: GlmWebLogin | null
  quotaRefreshing: boolean
  quotaError?: string | null
  account: GlmCodingPlanCredentials | null
}

export async function getGlmCodingPlanStatus(sources: GlmStatusSources): Promise<GlmStatusDto> {
  const { options, settings } = sources
  const settingsValue = await settings.status()
  const pool = await glmCodingPlanPoolStatus(options.accountPool)
  const credential = sources.account
  const region: GlmRegion = credential?.codingPlan.region ?? DEFAULT_REGION
  const quota = getCachedQuota()
  return {
    ...pool,
    enabled: settingsValue.enabled !== false,
    authenticated: pool.accounts.length > 0,
    hasCredentials: credential !== null || pool.accounts.length > 0,
    providerId: GLM_CODING_PLAN_PROVIDER_ID,
    storagePath: options.accountPool?.path() ?? '',
    region,
    account: credential === null ? null : {
      id: credential.codingPlan.organizationId + ':' + (credential.userId ?? credential.codingPlan.apiKeyId),
      userId: credential.userId,
      email: credential.email,
      displayName: credential.displayName,
      region: credential.codingPlan.region,
      authenticatedAt: credential.authenticatedAt > 0 ? credential.authenticatedAt : null,
    },
    quota,
    allowance: credential?.codingPlan.allowance,
    lastFetchedAt: quota === null ? null : quota.fetchedAt,
    quotaRefreshing: sources.quotaRefreshing,
    quotaError: pool.accounts.length === 0 ? null : (sources.quotaError ?? null),
    models: catalogModelOptions(catalogFor(region) as typeof GLM_MODEL_CATALOG, {
      enabledModelIds: settingsValue.enabledModelIds,
      contextWindowOverrides: settingsValue.contextWindowOverrides,
    }),
    contextWindowOverrides: canonicalGlmModelOverrideKeys(settingsValue.contextWindowOverrides),
    defaultReasoningEffort: settingsValue.defaultReasoningEffort,
    login: loginStatusOf(sources.latestLogin),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

function patchFromBody(body: Record<string, unknown>): GlmCodingPlanSettingsPatch {
  const base = parseCommonOAuthSettingsPatch(body, isGlmReasoningEffort)
  return {
    ...base,
    ...(base.enabledModelIds === undefined ? {} : { enabledModelIds: canonicalGlmModelIds(base.enabledModelIds) }),
    ...(base.contextWindowOverrides === undefined
      ? {}
      : { contextWindowOverrides: canonicalGlmModelOverrideKeys(base.contextWindowOverrides) }),
  }
}

function regionFromBody(body: Record<string, unknown>): GlmRegion {
  return normalizeRegion(body.region) ?? DEFAULT_REGION
}

export function registerGlmCodingPlanRoutes(
  ctx: Context,
  settings: GlmCodingPlanSettingsSource,
  options: GlmCodingPlanRouteOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const accountPool = options.accountPool
  const quotaRefresh = new QuotaRefresh()
  let latestLogin: GlmWebLogin | null = null
  let quotaError: string | null = null

  // Do not swallow errors here: pollWebLogin must surface failed persistence instead of reporting success.
  const persistLogin = async (session: GlmCliCredentials): Promise<void> => {
    const plan = await exchangeForCodingPlanKey(session.accessToken, session.region, { fetchFn })
    const credentials = credentialsFromCliLogin(session, plan)
    if (accountPool !== undefined) await accountPool.addAccount(credentials)
    clearCachedCatalog()
  }

  const refreshQuota = async (force: boolean): Promise<void> => {
    if (accountPool === undefined) return
    let target: Awaited<ReturnType<GlmCodingPlanAccountPool['getQuotaReadTarget']>>
    try {
      target = await accountPool.getQuotaReadTarget(fetchFn)
    } catch (error) {
      quotaError = messageOf(error)
      return
    }
    const read = await fetchGlmQuota(
      target.credentials.codingPlan.region,
      target.credentials.codingPlan.codingPlanKey,
      { fetchFn, accountId: target.accountId, force },
    ).catch((error: unknown) => ({ snapshot: null, error: messageOf(error), fromCache: false }))
    quotaError = read.error ?? (read.snapshot === null ? '配额接口没有返回可显示的窗口。' : null)
  }

  const readStatus = async (): Promise<GlmStatusDto> => {
    const account = accountPool === undefined
      ? null
      : await accountPool.read()
        .then((data) => data.accounts.find((entry) => entry.isPrimary)?.credentials
          ?? data.accounts[0]?.credentials ?? null)
        .catch(() => null)
    return getGlmCodingPlanStatus({
      options: accountPool === undefined ? { ...options, accountPool: undefined } : options,
      settings,
      latestLogin,
      quotaRefreshing: quotaRefresh.refreshing,
      quotaError,
      account,
    })
  }

  return registerOAuthPoolRoutes({
    ctx,
    routePrefix: GLM_CODING_PLAN_ROUTE_PREFIX,
    accountPool,
    accountErrors: {
      poolNotInstalled: () => t('glm.poolNotInstalled'),
      unknownStrategy: () => t('glm.unknownStrategy'),
      unknownAccountAction: (action) => t('glm.unknownAccountAction', { action }),
    },
    settings,
    parseSettingsPatch: patchFromBody,
    readStatus,
    onGetStatus: async () => {
      if (options.fetchFn !== undefined && accountPool !== undefined) {
        if (getCachedQuota() === null) await quotaRefresh.run(() => refreshQuota(false))
        else quotaRefresh.start(() => refreshQuota(false))
      }
      return readStatus()
    },
    onStartLogin: async (body) => {
      latestLogin = await beginWebLogin({
        fetchFn,
        region: regionFromBody(body),
        openBrowser: options.openBrowser ?? (() => undefined),
      })
      return loginStatusOf(latestLogin)
    },
    getLoginStatus: async () => {
      const current = latestLogin ?? getWebLoginStatus()
      if (current === null) return { status: 'idle' } as GlmLoginFlowStatus
      if (current.status === 'pending') {
        latestLogin = await pollWebLogin(current.loginId, { fetchFn, onAuthenticated: persistLogin })
      }
      // Retain terminal flow states in latestLogin because oauth.ts evicts completed sessions.
      if (latestLogin === null) latestLogin = current
      return loginStatusOf(latestLogin)
    },
    resetLogin: () => { latestLogin = null },
    onCancelLogin: () => {
      const current = latestLogin ?? getWebLoginStatus()
      const cancelled = current === null ? false : cancelWebLogin(current.loginId)
      const status: GlmLoginFlowStatus = cancelled
        ? { status: 'idle', ...(current?.region === undefined ? {} : { region: current.region }) }
        : loginStatusOf(current)
      latestLogin = null
      return status
    },
    onManualLogin: async (body) => {
      const raw = typeof body.code === 'string' ? body.code : ''
      if (raw.trim() === '') return { ok: false, error: t('glm.pasteCallback') }
      const current = latestLogin ?? getWebLoginStatus()
      if (current === null) return { ok: false, error: t('glm.noLoginInProgress') }
      let submitted: GlmWebLogin
      try {
        submitted = submitLoginCode(raw, { loginId: current.loginId })
      } catch (error) {
        return { ok: false, error: messageOf(error) }
      }
      latestLogin = submitted.status === 'error'
        ? submitted
        : await pollWebLogin(current.loginId, { fetchFn, onAuthenticated: persistLogin })
      return { ok: true, value: undefined }
    },
    parseAdoptBody: true,
    onAdopt: async () => {
      const outcome = await adoptZcodeSignIn({ fetchFn })
      if (outcome.adopted !== null && accountPool !== undefined) {
        await accountPool.addAdoptedCredential(outcome.adopted)
        clearCachedCatalog()
      }
      return outcome.result as GlmAdoptResultDto
    },
    onTestConnection: () => probeConnection(accountPool, fetchFn),
    onRefreshQuota: () => quotaRefresh.run(() => refreshQuota(true)),
    onRefreshCatalog: async () => {
      if (accountPool === undefined) return
      const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
      if (target === null) return
      await loadCatalog(target.credentials.codingPlan.region, target.credentials.codingPlan.codingPlanKey, {
        fetchFn,
        force: true,
      }).catch(() => undefined)
    },
  })
}

/** Cheap liveness probe via quota-key verification instead of spending a generation turn. */
async function probeConnection(
  accountPool: GlmCodingPlanAccountPool | undefined,
  fetchFn: typeof fetch,
): Promise<GlmConnectionDto> {
  const checkedAt = Date.now()
  const target = accountPool === undefined ? null : await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
  if (target === null) {
    return {
      connected: false,
      latencyMs: 0,
      account: null,
      model: null,
      checkedAt,
      error: t('glm.notSignedIn', { provider: PROVIDER_NAME }),
    }
  }
  const region = target.credentials.codingPlan.region
  const started = Date.now()
  try {
    await verifyCodingPlanKey(region, target.credentials.codingPlan.codingPlanKey, { fetchFn })
    const summaries = await accountPool!.listAccounts().catch(() => [])
    const models = catalogFor(region)
    return {
      connected: true,
      latencyMs: Date.now() - started,
      account: summaries.find((entry) => entry.id === target.accountId) ?? null,
      model: models[0]?.id ?? null,
      checkedAt,
    }
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      account: null,
      model: null,
      checkedAt,
      error: messageOf(error),
    }
  }
}
