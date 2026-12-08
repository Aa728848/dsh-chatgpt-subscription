import type { Context } from '@deepseek-ai/cordis'
import { isRecord } from '../../common/json-utils.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import {
  COMMON_KEY_POOL_ROUTES,
  buildKeyPoolStatusBase,
  firstLine,
  isAccountUsable,
  pickPublishedModelFields,
  readOptionalJsonBody,
  registerKeyPoolRoutes,
  resolveModelDtoBase,
} from '../_shared/key-pool-routes.ts'
import { fetchUsageLimits } from './client.ts'
import { resolveModelInfo } from './catalog.ts'
import type { ClinePassAccountPool } from './account-pool.ts'
import type { ClinePassEngine } from './engine.ts'
import type { ClinePassStore } from './store.ts'
import type { ClinePassLoginManager } from './oauth.ts'
import {
  bearerFor,
  listedClinePassCatalogModels,
  type ClinePassModelSettings,
  type ClinePassModelSettingsStore,
} from './token-store.ts'
import { DEFAULT_BASE_URL, DEFAULT_MODELS, PROVIDER_ID } from './types.ts'
import { openPlatformBrowser } from '../step-code/routes.ts'
import {
  CLINE_PASS_ROUTE_PREFIX,
  clinePassAccountQuota,
  clinePassWindowLabel,
  type ClinePassAuthResult,
  type ClinePassCatalogBilling,
  type ClinePassHistoryRowDto,
  type ClinePassModelDto,
  type ClinePassTestResultDto,
  type ClinePassUsageAccountDto,
  type ClinePassUsageDto,
  type ClinePassWebStatus,
} from '../../../shared/cline-pass-contracts.ts'

/** How long a cached quota snapshot answers status polls before scheduling a background re-read. */
export const CLINE_PASS_QUOTA_TTL_MS = 5 * 60 * 1000

function usageStale(reading: ClinePassUsageDto, now: number, ttlMs: number): boolean {
  return reading.fetchedAt <= 0 || now - reading.fetchedAt > ttlMs
}

function formatModelCapacity(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return (tokens / 1_000_000) + 'M'
  if (tokens >= 1_000 && tokens % 1_000 === 0) return (tokens / 1_000) + 'k'
  return String(tokens)
}

/** `cline-pass/*` is the subscription catalogue; every other id is marketplace credit billing. */
function catalogBilling(id: string): ClinePassCatalogBilling {
  return id.startsWith('cline-pass/') ? 'subscription' : 'credits'
}

/** Published metadata for an id the store already scanned, so an added row keeps its real facts. */
function publishedCatalogMeta(store: ClinePassStore, id: string): Record<string, unknown> {
  const entry = store.catalog().models[id]
  if (!isRecord(entry)) return {}
  return {
    ...(typeof entry.name === 'string' ? { name: entry.name } : {}),
    ...(typeof entry.contextWindow === 'number' ? { contextWindow: entry.contextWindow } : {}),
    ...(typeof entry.maxTokens === 'number' ? { maxTokens: entry.maxTokens } : {}),
    ...(typeof entry.reasoning === 'boolean' ? { reasoning: entry.reasoning } : {}),
    ...(Array.isArray(entry.input) ? { input: entry.input.filter((item): item is string => typeof item === 'string') } : {}),
    ...(Array.isArray(entry.efforts) ? { efforts: entry.efforts.filter((item): item is string => typeof item === 'string') } : {}),
  }
}

function uniqueModels(settings: ClinePassModelSettings): string[] {
  const ids = new Set<string>(DEFAULT_MODELS)
  for (const model of listedClinePassCatalogModels(settings)) ids.add(model.id)
  return [...ids]
}

/** Every model the card should render, whether or not it is advertised. */
function projectModels(settings: ClinePassModelSettings, store: ClinePassStore): ClinePassModelDto[] {
  const hidden = new Set(settings.hiddenModels)
  const enabledSet = settings.enabledModelIds === null ? null : new Set(settings.enabledModelIds)
  return uniqueModels(settings).map((id) => {
    const meta = store.metaOf(id)
    const { info, base } = resolveModelDtoBase(id, settings.contextWindowOverrides, (override) => resolveModelInfo(id, {
      displayName: 'Cline Pass',
      synced: settings.catalogModels,
      defaultContextWindow: settings.defaultContextWindow,
      defaultMaxTokens: settings.defaultMaxTokens,
      ...(override === undefined ? {} : { contextWindowOverride: override }),
    }))
    return {
      ...base,
      hint: formatModelCapacity(info.contextWindow) + ' · ' + info.input.join('+') + (info.reasoning ? ' · reasoning' : ''),
      enabled: (enabledSet === null || enabledSet.has(id)) && !hidden.has(id),
      pipeline: String(meta.pipeline ?? ''),
      lastProvider: String(meta.lastProvider ?? ''),
      lastMs: Number(meta.lastMs ?? 0),
    }
  })
}

export interface ClinePassRouteOptions {
  settings: ClinePassModelSettingsStore
  accountPool: ClinePassAccountPool
  store: ClinePassStore
  engine: ClinePassEngine
  /** Proxy-aware fetch for account verification and quota reads. */
  fetchFn: typeof fetch
  /** Device-code sign-in state, when the composition installed one. */
  login?: ClinePassLoginManager
  /** Browser opener for `/login/start`; defaults to a no-op because the card uses `window.open`. */
  openBrowser?: (url: string) => void
  serving(): boolean
  conflict(): string | null
  /** Stale threshold before a status GET schedules a background quota refresh. */
  quotaTtlMs?: number
}

/** Named browser opener for deployments that want the host to launch the verification URL. */
export const openClinePassBrowser = openPlatformBrowser

/**
 * Assemble the Cline Pass tab status payload. Callers that only inspect cached state omit
 * `quotaRefresh` so read-only calls do not trigger or report upstream quota reads.
 */
export async function getClinePassWebStatus(
  options: ClinePassRouteOptions,
  quotaRefresh?: QuotaRefresh,
): Promise<ClinePassWebStatus> {
  const { store } = options
  const usageByAccount = new Map(store.usage().accounts.map((entry) => [entry.accountId, entry]))
  const { settings, baseStatus, settingsSummary } = await buildKeyPoolStatusBase({
    providerId: PROVIDER_ID,
    settingsStore: options.settings,
    accountPool: options.accountPool,
    serving: () => options.serving(),
    conflict: () => options.conflict(),
    login: options.login,
    projectAccounts: (rawAccounts) => rawAccounts.map((account) => {
      const quota = account.quota ?? clinePassAccountQuota(usageByAccount.get(account.id))
      return quota === undefined ? account : { ...account, quota }
    }),
  })
  return {
    ...baseStatus,
    exposeTools: settings.exposeTools,
    models: projectModels(settings, store),
    catalogCount: listedClinePassCatalogModels(settings).length,
    usage: store.usage().accounts.length === 0 ? null : store.usage(),
    quotaRefreshing: quotaRefresh?.refreshing === true,
    historySize: store.historySize(),
    settings: { ...settingsSummary, historyLimit: settings.historyLimit },
  }
}

/** The route table, exported so the client and this file can be checked against each other. */
export const CLINE_PASS_ROUTES = {
  ...COMMON_KEY_POOL_ROUTES,
  'models/test': 'POST',
  'catalog/search': 'GET',
  'catalog/add': 'POST',
  history: 'GET',
} as const

const POSITIVE_INT_SETTINGS = ['defaultContextWindow', 'defaultMaxTokens', 'streamIdleTimeoutMs', 'historyLimit'] as const

/** Register the Cline Pass settings API under `/cline-pass/api`. */
export function registerClinePassRoutes(ctx: Context, options: ClinePassRouteOptions): () => void {
  const { settings: settingsStore, accountPool, store, engine, fetchFn } = options
  const quotaTtlMs = options.quotaTtlMs ?? CLINE_PASS_QUOTA_TTL_MS
  // Scoped per registration so the refreshing flag never leaks across instances.
  const quotaRefresh = new QuotaRefresh()

  /** Full gateway catalog cached as the search index for manual add (with gateway metadata intact). */
  const searchCatalogIds = async (): Promise<string[]> => {
    const cached = store.catalog().ids
    if (cached.length > 0) return cached
    const gateway = await engine.gatewayCatalog()
    store.setCatalog({ ids: gateway.ids, sources: ['gateway'], models: { ...store.catalog().models, ...gateway.models } })
    return gateway.ids
  }

  const refreshUsage = async (): Promise<ClinePassUsageDto | null> => {
    const data = await accountPool.read().catch(() => null)
    const enabled = (data?.accounts ?? []).filter((account) => isAccountUsable(account, Date.now()))
    if (enabled.length === 0) return null
    const settings = await settingsStore.read()
    const readings: ClinePassUsageAccountDto[] = await Promise.all(enabled.map(async (account) => {
      const fetchedAt = Date.now()
      try {
        const credentials = await accountPool.getFreshCredential(account.id, fetchFn)
        const baseURL = credentials.baseURL && credentials.baseURL.trim() !== '' ? credentials.baseURL.trim() : settings.baseURL
        const result = await fetchUsageLimits({ fetchFn, baseURL, apiKey: bearerFor(credentials) })
        return {
          accountId: account.id,
          alias: account.alias,
          ok: result.ok,
          windows: result.limits.map((limit) => ({
            type: limit.type,
            label: clinePassWindowLabel(limit.type),
            percentUsed: limit.percentUsed,
            resetsAt: limit.resetsAt,
          })),
          error: result.error,
          fetchedAt,
        }
      } catch (error) {
        return {
          accountId: account.id,
          alias: account.alias,
          ok: false,
          windows: [],
          error: firstLine(error instanceof Error ? error.message : error, 240),
          fetchedAt,
        }
      }
    }))
    return store.setUsage({ accounts: readings })
  }

  return registerKeyPoolRoutes(ctx, {
    routePrefix: CLINE_PASS_ROUTE_PREFIX,
    defaultBaseURL: DEFAULT_BASE_URL,
    loginLabel: 'Cline',
    settingsStore,
    accountPool,
    fetchFn,
    bearerFor,
    login: options.login,
    openBrowser: options.openBrowser,
    status: () => getClinePassWebStatus(options, quotaRefresh),
    onStatusRequest: (method) => {
      // Single-flight background refresh on GET polls while returning the cached snapshot immediately.
      if (method === 'GET' && usageStale(store.usage(), Date.now(), quotaTtlMs)) {
        quotaRefresh.start(refreshUsage)
      }
    },
    positiveIntSettingKeys: POSITIVE_INT_SETTINGS,
    extendSettingsPatch: (body, patch) => {
      if (typeof body.exposeCatalog === 'boolean') patch.exposeCatalog = body.exposeCatalog
      if (typeof body.exposeTools === 'boolean') patch.exposeTools = body.exposeTools
    },
    onSettingsUpdated: (patch) => {
      if (patch.historyLimit !== undefined) store.setHistoryLimit(patch.historyLimit)
    },
    buildApiKeyCredential: (input) => input,
    testAccount: async ({ key, baseURL }): Promise<ClinePassAuthResult> => {
      const advertised = projectModels(await settingsStore.read(), store).find((model) => model.enabled)
      const result = await engine.testAccount({
        key,
        ...(baseURL === undefined ? {} : { baseURL }),
        model: advertised?.id ?? DEFAULT_MODELS[0] ?? 'cline-pass/glm-5.3-flash',
      })
      return { ok: result.authorized, authorized: result.authorized, ms: result.ms, error: firstLine(result.error, 240) }
    },
    projectModels: (settings) => projectModels(settings, store),
    knownModelIds: uniqueModels,
    handleCustomRoute: async ({ path, method, url, request, emitModelsUpdated, status, send, requirePost, methodNotAllowed }) => {
      if (path === 'models/test') {
        if (!requirePost()) return
        const body = await readOptionalJsonBody(request)
        const model = typeof body.model === 'string' ? body.model.trim() : ''
        if (model === '') return send(400, { ok: false, error: 'this action needs a model id' })
        const result = await engine.test(model)
        const value: ClinePassTestResultDto = {
          ok: result.ok,
          model,
          error: firstLine(result.error, 400),
          ms: result.ms,
          actual: result.actual,
          actualName: result.actualName,
          pipeline: result.pipeline,
          canonicalSlug: result.canonicalSlug,
          account: result.account,
          content: result.content,
          plan: firstLine(result.plan, 300),
          fingerprint: result.fingerprint,
          anonymous: result.anonymous,
          warnings: result.warnings,
        }
        return send(200, { ok: true, value: { result: value, status: await status() } })
      }

      if (path === 'catalog/search') {
        if (method !== 'GET') return methodNotAllowed()
        const query = (url.searchParams.get('q') ?? '').trim().toLowerCase()
        if (query === '') return send(200, { ok: true, value: { results: [] } })
        let ids: string[]
        try {
          ids = await searchCatalogIds()
        } catch (error) {
          return send(502, { ok: false, error: firstLine(error instanceof Error ? error.message : error, 240) })
        }
        const current = await settingsStore.read()
        const listed = new Set([...DEFAULT_MODELS, ...listedClinePassCatalogModels(current).map((entry) => entry.id)])
        const results = ids
          .filter((id) => id.toLowerCase().includes(query))
          .slice(0, 30)
          .map((id) => ({ id, added: listed.has(id), billing: catalogBilling(id) }))
        return send(200, { ok: true, value: { results } })
      }

      if (path === 'catalog/add') {
        if (!requirePost()) return
        const body = await readOptionalJsonBody(request)
        const model = typeof body.model === 'string' ? body.model.trim() : ''
        if (model === '') return send(400, { ok: false, error: 'this action needs a model id' })
        let ids: string[]
        try {
          ids = await searchCatalogIds()
        } catch (error) {
          return send(502, { ok: false, error: firstLine(error instanceof Error ? error.message : error, 240) })
        }
        if (!ids.includes(model)) {
          return send(404, { ok: false, error: `${model} is not in the gateway catalog; refresh or search again.` })
        }
        // Marketplace ids bill against Cline Credits rather than plan quota; require explicit acknowledgement.
        const billing = catalogBilling(model)
        if (billing === 'credits' && body.acknowledgeBilling !== true) {
          return send(409, {
            ok: false,
            code: 'credits_billing',
            billing,
            error: `${model} is a marketplace model billed against the Cline Credits balance, not the Cline Pass plan. Retry with acknowledgeBilling:true to add it anyway.`,
          })
        }
        const current = await settingsStore.read()
        const published = publishedCatalogMeta(store, model)
        const exists = current.catalogModels.some((entry) => entry.id === model)
        const catalogModels = exists
          ? current.catalogModels.map((entry) => entry.id === model ? { ...entry, ...published, origin: 'custom' as const } : entry)
          : [...current.catalogModels, { id: model, ...published, origin: 'custom' as const }]
        const enabledModelIds = current.enabledModelIds === null ? null : [...new Set([...current.enabledModelIds, model])]
        const hiddenModels = current.hiddenModels.filter((id) => id !== model)
        await settingsStore.update({ catalogModels, enabledModelIds, hiddenModels })
        emitModelsUpdated()
        return send(200, { ok: true, value: { added: !exists, billing, status: await status() } })
      }

      if (path === 'catalog/refresh') {
        if (!requirePost()) return
        const scan = await engine.officialModels()
        if (scan.models.length === 0) {
          return send(502, {
            ok: false,
            error: 'The official Cline Pass model list could not be read. Check the network or proxy, then sync again.',
          })
        }
        const current = await settingsStore.read()
        const existing = new Map(current.catalogModels.map((entry) => [entry.id, entry]))
        const added: string[] = []
        for (const id of scan.models) {
          if (existing.has(id)) continue
          added.push(id)
          existing.set(id, { id, origin: 'official', ...pickPublishedModelFields(scan.catalog[id] ?? {}) })
        }
        // Keep the full gateway list strictly as a search index without merging it into catalogModels.
        const gateway = await engine.gatewayCatalog().catch(() => ({ ids: [], models: {} }))
        await settingsStore.storeCatalog([...existing.values()])
        store.setCatalog({
          ids: [...new Set([...scan.models, ...gateway.ids])],
          sources: [...scan.sources, ...(gateway.ids.length > 0 ? ['gateway'] : [])],
          models: { ...gateway.models, ...scan.catalog } as Record<string, unknown>,
        })
        emitModelsUpdated()
        return send(200, { ok: true, value: { added, sources: scan.sources, status: await status() } })
      }

      if (path === 'usage') {
        if (method === 'GET') return send(200, { ok: true, value: store.usage() })
        if (!requirePost()) return
        // Explicit refresh always executes via `run` (even alongside a background poll) and rethrows errors as 500.
        const outcome: { reading: ClinePassUsageDto | null; cause: unknown } = { reading: null, cause: null }
        await quotaRefresh.run(async () => {
          try {
            outcome.reading = await refreshUsage()
          } catch (error) {
            outcome.cause = error
            throw error
          }
        })
        if (outcome.cause !== null) throw outcome.cause
        if (outcome.reading === null) {
          return send(400, { ok: false, error: 'Every Cline Pass account is disabled, cooling down, or unusable. Enable one first.' })
        }
        return send(200, { ok: true, value: { usage: outcome.reading, status: await status() } })
      }

      if (path === 'history') {
        if (method !== 'GET') return methodNotAllowed()
        const limitParam = Number(url.searchParams.get('limit') ?? '')
        const limit = Number.isSafeInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 25
        const model = url.searchParams.get('model') ?? ''
        const entries: ClinePassHistoryRowDto[] = store.readHistory(limit, model).map((entry) => ({
          ts: entry.ts,
          model: entry.model,
          provider: entry.provider,
          canonical: entry.canonical,
          account: entry.account,
          ms: entry.ms,
          ttfb: entry.ttfb,
          ttft: entry.ttft,
          stream: entry.stream,
          effort: entry.effort,
          usageReported: entry.usage !== null && entry.usage !== undefined,
          usage: {
            inputTokens: Number(entry.usage?.inputTokens ?? 0),
            outputTokens: Number(entry.usage?.outputTokens ?? 0),
            cacheReadTokens: Number(entry.usage?.cacheReadTokens ?? 0),
            reasoningTokens: Number(entry.usage?.reasoningTokens ?? 0),
          },
          error: entry.error,
          attempts: entry.attempts,
          fingerprint: entry.fingerprint,
          anonymous: entry.anonymous,
          warnings: entry.warnings,
        }))
        return send(200, { ok: true, value: { total: store.historySize(), entries } })
      }
    },
  })
}
