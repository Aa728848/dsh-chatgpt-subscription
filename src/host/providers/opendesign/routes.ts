import type { Context } from '@deepseek-ai/cordis'
import {
  COMMON_KEY_POOL_ROUTES,
  buildKeyPoolStatusBase,
  firstLine,
  isAccountUsable,
  pickPublishedModelFields,
  registerKeyPoolRoutes,
  resolveModelDtoBase,
} from '../_shared/key-pool-routes.ts'
import {
  fetchBillingSummary,
  fetchCodingPlanUsage,
  fetchControlPlaneCatalog,
  fetchGatewayCatalog,
  fetchWalletBalance,
  fetchWorkspaceId,
  testApiKey,
  type OpenDesignWorkspaceIdRead,
} from './client.ts'
import { isModelServed, resolveModelInfo } from './catalog.ts'
import type { OpenDesignAccountPool } from './account-pool.ts'
import {
  bearerFor,
  controlKeyFor,
  isOpenDesignOAuthCredentials,
  type OpenDesignModelSettings,
  type OpenDesignModelSettingsStore,
} from './token-store.ts'
import { DEFAULT_BASE_URL, PROVIDER_ID, type OpenDesignDiscoveredModel } from './types.ts'
import { openDesignKnownModelIds, openDesignVisibleModelIds } from './line.ts'
import type { OpenDesignLoginManager } from './oauth.ts'
import { openPlatformBrowser } from '../step-code/routes.ts'
import {
  OPENDESIGN_ROUTE_PREFIX,
  type OpenDesignAuthResult,
  type OpenDesignCodingPlanDto,
  type OpenDesignModelDto,
  type OpenDesignUsageAccountDto,
  type OpenDesignUsageDto,
  type OpenDesignWebStatus,
} from '../../../shared/opendesign-contracts.ts'

/** Cap accounts queried per catalog sync so a large pool does not fan out unbounded upstream reads. */
const MAX_SYNC_ACCOUNTS = 8

/** Round binary-multiple windows (e.g. 1,048,576 -> 1.05M) for compact model-card hints. */
function formatModelCapacity(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  const trim = (text: string): string => text.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1')
  if (tokens >= 1_000_000) return trim((tokens / 1_000_000).toFixed(2)) + 'M'
  if (tokens >= 1_000) return Math.round(tokens / 1_000) + 'k'
  return String(tokens)
}

function formatModelHint(
  contextWindow: number,
  input: readonly string[],
  reasoning: boolean,
  efforts: readonly string[],
  pricing?: { input: number; output: number },
): string {
  const ladder = reasoning ? (efforts.length > 0 ? `reasoning(${efforts.length})` : 'reasoning') : ''
  const base = formatModelCapacity(contextWindow) + ' · ' + input.join('+') + (ladder === '' ? '' : ' · ' + ladder)
  return pricing === undefined ? base : `${base} · $${pricing.input}/$${pricing.output}`
}

/** Every model the card should render, reading `enabled` from the shared `openDesignVisibleModelIds` rule. */
function projectModels(settings: OpenDesignModelSettings): OpenDesignModelDto[] {
  const visible = new Set(openDesignVisibleModelIds(settings))
  const forcedVisible = new Set(settings.forceVisibleModels)
  return openDesignKnownModelIds(settings).map((id) => {
    const { info, base } = resolveModelDtoBase(id, settings.contextWindowOverrides, (override) => resolveModelInfo(id, {
      synced: settings.catalogModels,
      defaultContextWindow: settings.defaultContextWindow,
      defaultMaxTokens: settings.defaultMaxTokens,
      ...(override === undefined ? {} : { contextWindowOverride: override }),
    }))
    return {
      ...base,
      hint: formatModelHint(info.contextWindow, info.input, info.reasoning, info.efforts, info.pricing),
      enabled: visible.has(id),
      served: isModelServed(id, settings.servedModelIds),
      forcedVisible: forcedVisible.has(id),
      ...(info.pricing === undefined ? {} : { pricing: info.pricing }),
    }
  })
}

export interface OpenDesignRouteOptions {
  settings: OpenDesignModelSettingsStore
  accountPool: OpenDesignAccountPool
  /** Proxy-aware fetch for account verification, quota reads and catalog syncs. */
  fetchFn: typeof fetch
  /** Device-authorization sign-in state, when the composition installed one. */
  login?: OpenDesignLoginManager
  /** Browser opener for `/login/start`; defaults to a no-op because the card uses `window.open`. */
  openBrowser?: (url: string) => void
  serving(): boolean
  conflict(): string | null
}

/** Named browser opener for deployments that want the host to launch the activation URL. */
export const openOpenDesignBrowser = openPlatformBrowser

/** In-process wallet snapshot cache so restarts begin blank rather than serving stale balances. */
interface UsageStore {
  readings: Map<string, OpenDesignUsageAccountDto>
  fetchedAt: number
}

/** Assemble the whole status payload the OpenDesign tab renders. */
export async function getOpenDesignWebStatus(
  options: OpenDesignRouteOptions,
  usageStore?: UsageStore,
): Promise<OpenDesignWebStatus> {
  // Paid tier comes from the billing summary rather than the sign-in snapshot (which reports "free").
  const billedPlans = new Map<string, string>()
  if (usageStore !== undefined) {
    for (const reading of usageStore.readings.values()) {
      const plan = reading.billing?.plan
      if (plan !== undefined && plan !== '') billedPlans.set(reading.accountId, plan)
    }
  }
  const { settings, baseStatus, settingsSummary } = await buildKeyPoolStatusBase({
    providerId: PROVIDER_ID,
    settingsStore: options.settings,
    accountPool: options.accountPool,
    serving: () => options.serving(),
    conflict: () => options.conflict(),
    login: options.login,
    projectAccounts: (accounts) => (billedPlans.size === 0
      ? accounts
      : accounts.map((account) => {
          const plan = billedPlans.get(account.id)
          return plan === undefined ? account : { ...account, plan }
        })),
  })
  return {
    ...baseStatus,
    models: projectModels(settings),
    catalogCount: settings.catalogModels.length,
    usage: usageStore !== undefined && usageStore.readings.size > 0
      ? { accounts: [...usageStore.readings.values()], fetchedAt: usageStore.fetchedAt }
      : null,
    settings: settingsSummary,
  }
}

/** The route table, exported so the client and this file can be checked against each other. */
export const OPENDESIGN_ROUTES = COMMON_KEY_POOL_ROUTES

const POSITIVE_INT_SETTINGS = ['defaultContextWindow', 'defaultMaxTokens', 'streamIdleTimeoutMs'] as const

/** Register the OpenDesign settings API under `/opendesign/api`. */
export function registerOpenDesignRoutes(ctx: Context, options: OpenDesignRouteOptions): () => void {
  const { settings: settingsStore, accountPool, fetchFn } = options
  const usageStore: UsageStore = { readings: new Map(), fetchedAt: 0 }
  const emitModelsUpdated = (): void => { ctx.emit?.('llm/adapters-updated') }

  /** Union live control-plane metadata and per-account gateway listings (failed reads keep shipped data). */
  const syncCatalog = async (): Promise<{ added: string[]; synced: boolean; error: string }> => {
    const known = openDesignKnownModelIds(await settingsStore.read())
    const data = await accountPool.read().catch(() => null)
    const now = Date.now()
    const accounts = (data?.accounts ?? []).filter((account) => isAccountUsable(account, now))
    if (accounts.length === 0) {
      return { added: [], synced: false, error: 'no usable account: add an API key or sign in first' }
    }

    const scans: Array<{ ids: string[]; catalog: Record<string, OpenDesignDiscoveredModel> }> = []
    let controlRefused = false
    const settings = await settingsStore.read()
    for (const account of accounts.slice(0, MAX_SYNC_ACCOUNTS)) {
      const controlKey = controlKeyFor(account.credentials)
      if (controlKey !== undefined) {
        const scan = await fetchControlPlaneCatalog({ fetchFn, controlKey, knownIds: known })
        if (scan === null) controlRefused = true
        else if (scan.ids.length > 0) scans.push(scan)
      }
      const gateway = await fetchGatewayCatalog({
        fetchFn,
        baseURL: settings.baseURL,
        apiKey: bearerFor(account.credentials),
      })
      if (gateway !== null && gateway.ids.length > 0) scans.push(gateway)
    }
    if (scans.length === 0) {
      return {
        added: [],
        synced: false,
        error: controlRefused
          ? 'the metadata catalog refused the control key and the gateway listing could not be read'
          : 'the gateway catalog could not be read',
      }
    }

    const current = await settingsStore.read()
    const existing = new Map(current.catalogModels.map((entry) => [entry.id, entry]))
    const added: string[] = []
    for (const scan of scans) {
      for (const id of scan.ids) {
        if (!existing.has(id)) added.push(id)
        existing.set(id, { ...existing.get(id), id, ...pickPublishedModelFields(scan.catalog[id] ?? {}) })
      }
    }
    // Prune previously synced ids missing from all scans while leaving shipped fallback rows untouched.
    const syncedIds = new Set(scans.flatMap((scan) => scan.ids))
    const merged = [...existing.values()].filter((entry) => {
      const wasSynced = current.catalogModels.some((old) => old.id === entry.id)
      return !wasSynced || syncedIds.has(entry.id)
    })
    const fingerprintBefore = current.catalogModels.map((entry) => entry.id).join('\n')
    const fingerprintAfter = merged.map((entry) => entry.id).join('\n')
    await settingsStore.storeCatalog(merged, [...syncedIds])
    if (fingerprintBefore !== fingerprintAfter) emitModelsUpdated()
    return { added, synced: true, error: '' }
  }

  return registerKeyPoolRoutes(ctx, {
    routePrefix: OPENDESIGN_ROUTE_PREFIX,
    defaultBaseURL: DEFAULT_BASE_URL,
    loginLabel: 'OpenDesign',
    settingsStore,
    accountPool,
    fetchFn,
    bearerFor,
    login: options.login,
    openBrowser: options.openBrowser,
    status: () => getOpenDesignWebStatus(options, usageStore),
    positiveIntSettingKeys: POSITIVE_INT_SETTINGS,
    validateAccountBaseUrl: true,
    buildApiKeyCredential: (input) => ({ kind: 'api-key' as const, ...input }),
    onAccountAdded: () => { void syncCatalog().catch(() => undefined) },
    testAccount: async ({ key, baseURL }): Promise<OpenDesignAuthResult> => {
      const settings = await settingsStore.read()
      const result = await testApiKey({ fetchFn, baseURL: baseURL ?? settings.baseURL, apiKey: key })
      return {
        ok: result.authorized,
        authorized: result.authorized,
        ms: result.ms,
        error: firstLine(result.error, 240),
        modelCount: result.modelCount,
      }
    },
    allowRelogin: true,
    onLoginStatus: (flow) => { if (flow.status === 'complete') void syncCatalog().catch(() => undefined) },
    projectModels,
    knownModelIds: openDesignKnownModelIds,
    // Un-ticking in the card posts enabledModelIds directly, so selectModels also prunes excluded forced reveals.
    applyEnabledModelIds: (ids) => settingsStore.selectModels(ids),
    visibilityPatch: (current, change) => {
      if (change.kind === 'all') {
        // Resets ('all'/'none') clear forced reveals; 'invert' keeps forced entries unchanged.
        return {
          hiddenModels: change.nextHidden,
          forceVisibleModels: change.mode === 'invert' ? current.forceVisibleModels : [],
        }
      }
      const hidden = new Set(current.hiddenModels)
      const forced = new Set(current.forceVisibleModels)
      const served = isModelServed(change.model, current.servedModelIds)
      if (!change.visible) {
        // Keep unserved models out of `hiddenModels` so they surface automatically if the plan later serves them.
        if (served) hidden.add(change.model)
        forced.delete(change.model)
      } else {
        hidden.delete(change.model)
        if (served) forced.delete(change.model)
        else forced.add(change.model)
      }
      return { hiddenModels: [...hidden], forceVisibleModels: [...forced] }
    },
    handleCustomRoute: async ({ path, method, status, send, requirePost }) => {
      if (path === 'catalog/refresh') {
        if (!requirePost()) return
        const result = await syncCatalog()
        if (!result.synced) {
          return send(502, {
            ok: false,
            error: `The OpenDesign model catalog could not be read (${result.error}). Check the network or proxy, then sync again.`,
          })
        }
        return send(200, { ok: true, value: { added: result.added, status: await status() } })
      }

      if (path === 'usage') {
        if (method === 'GET') {
          return send(200, {
            ok: true,
            value: usageStore.readings.size === 0
              ? null
              : { accounts: [...usageStore.readings.values()], fetchedAt: usageStore.fetchedAt } satisfies OpenDesignUsageDto,
          })
        }
        if (!requirePost()) return
        const data = await accountPool.read().catch(() => null)
        const now = Date.now()
        const readable = (data?.accounts ?? []).filter((account) => (
          isAccountUsable(account, now) && isOpenDesignOAuthCredentials(account.credentials)
        ))
        if (readable.length === 0) {
          return send(400, {
            ok: false,
            error: 'No OAuth-signed-in account can be read. Plan, credits and wallet balances come from the control key a browser sign-in issues; a pasted API key has none.',
          })
        }
        // Share one workspace lookup promise across all readable accounts in this refresh request.
        let workspaceLookup: Promise<OpenDesignWorkspaceIdRead> | null = null
        const readCodingPlan = async (controlKey: string, runtimeKey: string): Promise<OpenDesignCodingPlanDto> => {
          if (workspaceLookup === null) workspaceLookup = fetchWorkspaceId({ fetchFn, controlKey })
          const workspace = await workspaceLookup
          if (!workspace.ok || workspace.id === null) {
            return {
              tier: null,
              windows: [],
              error: workspace.error === '' ? 'no workspace id for the coding-plan read' : workspace.error,
            }
          }
          return await fetchCodingPlanUsage({ fetchFn, controlKey, runtimeKey, workspaceId: workspace.id })
        }

        const readings: OpenDesignUsageAccountDto[] = await Promise.all(readable.map(async (account) => {
          const fetchedAt = Date.now()
          try {
            const credentials = await accountPool.getFreshCredential(account.id, fetchFn)
            const controlKey = controlKeyFor(credentials)
            if (controlKey === undefined) {
              return {
                accountId: account.id,
                alias: account.alias,
                ok: false,
                balanceUsd: null,
                updatedAt: null,
                error: 'no control key on this account',
                fetchedAt,
                codingPlan: { tier: null, windows: [], error: 'no control key on this account' },
              }
            }
            // Read wallet, billing summary, and coding-plan windows independently so one refusal never hides another.
            const [wallet, billing, codingPlan] = await Promise.all([
              fetchWalletBalance({ fetchFn, controlKey }),
              fetchBillingSummary({ fetchFn, controlKey }),
              readCodingPlan(controlKey, bearerFor(credentials)),
            ])
            return {
              accountId: account.id,
              alias: account.alias,
              ok: wallet.ok || billing.ok,
              balanceUsd: wallet.balanceUsd ?? billing.billing?.totalAvailableCreditsUsd ?? null,
              updatedAt: wallet.updatedAt,
              error: wallet.error,
              fetchedAt,
              ...(billing.billing === null ? {} : { billing: billing.billing }),
              codingPlan,
            }
          } catch (error) {
            return {
              accountId: account.id,
              alias: account.alias,
              ok: false,
              balanceUsd: null,
              updatedAt: null,
              error: firstLine(error instanceof Error ? error.message : error, 240),
              fetchedAt,
              codingPlan: { tier: null, windows: [], error: 'the account could not be read, so its coding plan was not read either' },
            }
          }
        }))
        for (const reading of readings) usageStore.readings.set(reading.accountId, reading)
        usageStore.fetchedAt = Date.now()
        return send(200, {
          ok: true,
          value: { usage: { accounts: readings, fetchedAt: usageStore.fetchedAt }, status: await status() },
        })
      }
    },
  })
}
