/**
 * Shared HTTP route helpers, settings-source adapters, account-pool mutations,
 * quota refresh state, and catalog connectivity probing for OAuth/pooled
 * subscription lines (`step-code` and `qoder`).
 */
import type { Context } from '@deepseek-ai/cordis'
import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'

const MAX_BODY_BYTES = 64 * 1024

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

function sendCrossOrigin(response: ServerResponse): void {
  sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
}

/** Reject non-POST or cross-origin mutations before reading request bodies or mutating state. */
export function requireSameOriginPost(request: IncomingMessage, response: ServerResponse): boolean {
  if ((request.method ?? 'GET') !== 'POST') {
    sendMethodNotAllowed(response)
    return false
  }
  if (!isSameOriginMutation(request)) {
    sendCrossOrigin(response)
    return false
  }
  return true
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Return failure as a value so routes can reply with 400 instead of falling into the 500 catch-all. */
export type Attempt<T> = { ok: true; value: T } | { ok: false; error: string }

export async function attempt<T>(run: () => T | Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

export async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Malformed JSON request'))
      }
    })
    request.on('error', reject)
  })
}

export function routeSubPathOf(requestUrl: string, prefix: string): string {
  const pathname = new URL(requestUrl || '/', 'http://dsh.local').pathname
  if (pathname === prefix) return ''
  if (pathname.startsWith(prefix + '/')) {
    return pathname.slice(prefix.length + 1)
  }
  return pathname.replace(/^\/+/, '')
}

function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

/**
 * Open a URL with the platform default browser.
 *
 * Opt-in only: settings cards open authorization URLs themselves, so host routes
 * invoke this only when explicitly injected via `openBrowser`.
 */
export function openPlatformBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '""', '"' + url + '"'], {
        stdio: 'ignore',
        detached: true,
        windowsVerbatimArguments: true,
      }).on('error', () => undefined).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    }
  } catch {
  }
}

/** Unified view over the registered preference backend (sync) and the JSON file fallback (async). */
export interface RouteSettingsSource<TSettings, TPatch> {
  ready?(): Promise<void>
  status(): TSettings | Promise<TSettings>
  update(patch: TPatch): Promise<TSettings>
}

export function createSettingsSource<TSettings, TPatch>(
  preferences: {
    ready(): Promise<void>
    status(): TSettings | Promise<TSettings>
    update(patch: TPatch): Promise<TSettings>
  } | undefined,
  fallback: {
    read(): Promise<TSettings>
    updateSettings(patch: TPatch): Promise<TSettings>
  },
  options: { fileReady?: boolean } = {},
): RouteSettingsSource<TSettings, TPatch> {
  if (preferences !== undefined) {
    return {
      ready: () => preferences.ready(),
      status: () => preferences.status(),
      update: (patch) => preferences.update(patch),
    }
  }
  return {
    ...(options.fileReady ? { ready: async () => { await fallback.read() } } : {}),
    status: () => fallback.read(),
    update: (patch) => fallback.updateSettings(patch),
  }
}

export interface OAuthBaseRouteOptions<TPool> {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  accountPool?: TPool
  /** Read lazily per call; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
}

export interface OAuthPoolSlice<TAccount> {
  accounts: TAccount[]
  rotationStrategy: AccountRotationStrategy
  activeAccountId?: string
}

export interface OAuthBaseStatusSources<TOptions, TSettingsSource, TAccount, TModel, TQuota, TCacheStats> {
  options: TOptions
  settings: TSettingsSource
  pool: OAuthPoolSlice<TAccount>
  account: TAccount | null
  catalog: readonly TModel[]
  quota: TQuota | null
  quotaRefreshing: boolean
  quotaError: string | null
  cacheStats: TCacheStats | undefined
}

/** Parse shared request-body settings fields, dropping unrecognized values instead of guessing. */
export function parseCommonOAuthSettingsPatch<TEffort>(
  body: Record<string, unknown>,
  isReasoningEffort: (value: unknown) => value is TEffort,
) {
  const patch: {
    enabled?: boolean
    enabledModelIds?: string[]
    contextWindowOverrides?: ContextWindowOverridePatch
    defaultReasoningEffort?: TEffort | null
    selectedAccountId?: string | null
  } = {}
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
  if (Array.isArray(body.enabledModelIds)) {
    patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
  }
  if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
    const overrides: ContextWindowOverridePatch = {}
    for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
      // Preserve explicit null so the store deletes that key ("restore catalog default").
      if (raw === null) overrides[key] = null
      else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    const effort = body.defaultReasoningEffort
    if (effort === null || isReasoningEffort(effort)) patch.defaultReasoningEffort = effort
  }
  if (body.selectedAccountId !== undefined) {
    patch.selectedAccountId = typeof body.selectedAccountId === 'string' ? body.selectedAccountId : null
  }
  return patch
}

export function toPoolSlice<TAccount>(status: OAuthPoolSlice<TAccount>): OAuthPoolSlice<TAccount> {
  return {
    accounts: status.accounts,
    rotationStrategy: status.rotationStrategy,
    ...(status.activeAccountId === undefined ? {} : { activeAccountId: status.activeAccountId }),
  }
}

export function pickPoolAccount<TAccount extends { id: string; isPrimary?: boolean }>(
  pool: OAuthPoolSlice<TAccount>,
): TAccount | null {
  const { accounts } = pool
  const id = pool.activeAccountId
    ?? accounts.find((account) => account.isPrimary)?.id
    ?? accounts[0]?.id
  return accounts.find((account) => account.id === id) ?? null
}

/** Assemble status DTO fields shared by pooled OAuth lines; omit `cacheStats` when no samples exist. */
export function buildCommonOAuthStatus<
  TProviderId extends string,
  TAccount,
  TQuota extends { fetchedAt: number },
  TLogin,
  TCacheStats,
  TEffort,
>(
  providerId: TProviderId,
  sources: {
    options: OAuthBaseRouteOptions<{ path(): string }>
    pool: OAuthPoolSlice<TAccount>
    account: TAccount | null
    quota: TQuota | null
    quotaRefreshing: boolean
    quotaError: string | null
    cacheStats: TCacheStats | undefined
  },
  settings: {
    enabled?: boolean
    contextWindowOverrides: Record<string, number>
    defaultReasoningEffort: TEffort | null
  },
  login: TLogin,
) {
  const accountCount = sources.pool.accounts.length
  return {
    ...sources.pool,
    enabled: settings.enabled !== false,
    // Pool is the routing and rotation authority for whether credentials exist.
    authenticated: accountCount > 0,
    hasCredentials: sources.account !== null || accountCount > 0,
    providerId,
    storagePath: sources.options.accountPool?.path() ?? '',
    account: sources.account,
    quota: sources.quota,
    lastFetchedAt: sources.quota === null ? null : sources.quota.fetchedAt,
    quotaRefreshing: sources.quotaRefreshing,
    quotaError: sources.quotaError,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    login,
    ...(sources.cacheStats === undefined ? {} : { cacheStats: sources.cacheStats }),
    serving: readOption(sources.options.serving, true),
    conflict: readOption(sources.options.conflict, null),
  }
}

/**
 * In-memory quota snapshot and non-throwing error tracker.
 *
 * A failed read keeps the last successful snapshot intact so the card can show
 * both cached numbers and the refresh error side by side.
 */
export function createOAuthQuotaState<TTarget, TQuota>(config: {
  accountPool: { getQuotaReadTarget(fetchFn: typeof fetch): Promise<TTarget> } | undefined
  fetchFn: typeof fetch
  autoRefresh: boolean
  loadQuota: (target: TTarget, force: boolean) => Promise<{ ok: true; snapshot: TQuota } | { ok: false; error: string }>
}) {
  const gate = new QuotaRefresh()
  let snapshot: TQuota | null = null
  let error: string | null = null

  const refresh = async (force: boolean): Promise<void> => {
    error = null
    if (config.accountPool === undefined) return
    let target: TTarget
    try {
      target = await config.accountPool.getQuotaReadTarget(config.fetchFn)
    } catch (err) {
      error = messageOf(err)
      return
    }
    const read = await config.loadQuota(target, force)
    if (read.ok) snapshot = read.snapshot
    else error = read.error
  }

  return {
    snapshot: () => snapshot,
    error: () => error,
    refreshing: () => gate.refreshing,
    refresh,
    triggerOnStatus: async () => {
      if (!config.autoRefresh) return
      // Run refreshes behind polled status responses except on the initial empty read.
      if (snapshot === null) await gate.run(() => refresh(false))
      else gate.start(() => refresh(false))
    },
    forceRefresh: () => gate.run(() => refresh(true)),
  }
}

/**
 * Cheap liveness probe against the model catalog endpoint without spending quota
 * or publishing results into the live catalog cache.
 */
export async function probeCatalogConnection<TCredentials, TAccount extends { id: string }>(config: {
  accountPool: {
    getQuotaReadTarget(fetchFn: typeof fetch): Promise<{ accountId: string; credentials: TCredentials }>
    listAccounts(): Promise<TAccount[]>
  } | undefined
  fetchFn: typeof fetch
  timeoutMs: number
  notSignedInError: string
  buildRequest: (credentials: TCredentials) => { url: string; headers: RequestInit['headers'] }
  httpError: (status: number, detail: string) => string
  parseModels: (payload: unknown, credentials: TCredentials) => readonly { id: string }[]
}): Promise<{
  connected: boolean
  latencyMs: number
  account: TAccount | null
  model: string | null
  checkedAt: number
  error?: string
}> {
  const checkedAt = Date.now()
  const target = config.accountPool === undefined
    ? null
    : await config.accountPool.getQuotaReadTarget(config.fetchFn).catch(() => null)
  if (target === null) {
    return {
      connected: false,
      latencyMs: 0,
      account: null,
      model: null,
      checkedAt,
      error: config.notSignedInError,
    }
  }
  const started = Date.now()
  try {
    const { url, headers } = config.buildRequest(target.credentials)
    const response = await config.fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return {
        connected: false,
        latencyMs: Date.now() - started,
        account: null,
        model: null,
        checkedAt,
        error: config.httpError(response.status, detail),
      }
    }
    const entries = config.parseModels(await response.json().catch(() => undefined) as unknown, target.credentials)
    const accounts = await config.accountPool!.listAccounts().catch(() => [])
    return {
      connected: true,
      latencyMs: Date.now() - started,
      account: accounts.find((entry) => entry.id === target.accountId) ?? null,
      model: entries[0]?.id ?? null,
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

export function startUnrefInterval(callback: () => void, intervalMs: number): () => void {
  const timer = setInterval(callback, intervalMs)
  const unref = (timer as { unref?: () => void }).unref
  unref?.call(timer)
  return () => clearInterval(timer)
}

export function registerOAuthPoolRoutes<
  TPatch extends { enabled?: boolean; enabledModelIds?: string[] | null },
  TStatus,
  TLoginFlow,
>(config: {
  readonly ctx: Context
  readonly routePrefix: string
  readonly accountPool: {
    setStrategy(strategy: AccountRotationStrategy): Promise<unknown>
    setPrimary(accountId: string): Promise<unknown>
    clearCooldown(accountId: string): Promise<unknown>
    deleteAccount(accountId: string): Promise<unknown>
    clearAuthFailed(accountId: string): Promise<unknown>
  } | undefined
  readonly accountErrors: {
    readonly poolNotInstalled: () => string
    readonly unknownStrategy: () => string
    readonly unknownAccountAction: (action: string) => string
  }
  readonly settings: { update(patch: TPatch): Promise<unknown> }
  readonly parseSettingsPatch: (body: Record<string, unknown>) => TPatch
  readonly afterSettingsUpdate?: (patch: TPatch) => void
  readonly readStatus: () => Promise<TStatus>
  readonly onGetStatus?: () => Promise<TStatus>
  readonly onStartLogin: (body: Record<string, unknown>) => Promise<TLoginFlow>
  readonly afterStartLogin?: (flow: TLoginFlow) => void
  readonly getLoginStatus: () => unknown
  readonly resetLogin: () => void
  readonly onManualLogin: (body: Record<string, unknown>) => Promise<Attempt<void>>
  readonly onAdopt: () => Promise<unknown>
  readonly onTestConnection: () => Promise<unknown>
  readonly onRefreshQuota: () => Promise<void>
  readonly onRefreshCatalog: () => Promise<void>
  readonly onCustomRoute?: (
    path: string,
    method: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<boolean>
}): () => void {
  const { ctx, routePrefix, accountPool, accountErrors, readStatus } = config

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = routeSubPathOf(request.url ?? '/', routePrefix)
    const method = request.method ?? 'GET'

    try {
      if (path === '' || path === 'status') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        const value = config.onGetStatus ? await config.onGetStatus() : await readStatus()
        return sendJson(response, 200, { ok: true, value })
      }

      if (path === 'settings') {
        if (method === 'GET') return sendJson(response, 200, { ok: true, value: await readStatus() })
        if (!requireSameOriginPost(request, response)) return
        const patch = config.parseSettingsPatch(await readRequestJson(request))
        // Persist before emitting so adapters read the updated settings.
        await config.settings.update(patch)
        if (patch.enabled !== undefined || patch.enabledModelIds !== undefined) {
          ctx.emit?.('llm/adapters-updated')
        }
        config.afterSettingsUpdate?.(patch)
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'accounts') {
        if (!requireSameOriginPost(request, response)) return
        if (accountPool === undefined) {
          return sendJson(response, 400, { ok: false, error: accountErrors.poolNotInstalled() })
        }
        const body = await readRequestJson(request)
        const action = typeof body.action === 'string' ? body.action : ''
        if (action === 'strategy') {
          const strategy = body.strategy
          if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
            return sendJson(response, 400, { ok: false, error: accountErrors.unknownStrategy() })
          }
          await accountPool.setStrategy(strategy)
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }
        const accountId = typeof body.accountId === 'string' ? body.accountId : ''
        if (accountId === '') {
          return sendJson(response, 400, { ok: false, error: 'accountId is required.' })
        }
        switch (action) {
          case 'set-primary':
            await accountPool.setPrimary(accountId)
            break
          case 'clear-cooldown':
            await accountPool.clearCooldown(accountId)
            break
          case 'delete':
            await accountPool.deleteAccount(accountId)
            break
          case 'relogin':
            // Host-side relogin only clears local failure/cooldown markers; re-auth happens in the login flow.
            await accountPool.clearAuthFailed(accountId)
            await accountPool.clearCooldown(accountId)
            break
          default:
            return sendJson(response, 400, { ok: false, error: accountErrors.unknownAccountAction(action) })
        }
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'login/start') {
        if (!requireSameOriginPost(request, response)) return
        const flow = await config.onStartLogin(await readRequestJson(request))
        sendJson(response, 200, { ok: true, value: flow })
        // Emit the URL before any optional browser launch so the user still gets a clickable link on launch failure.
        config.afterStartLogin?.(flow)
        return
      }

      if (path === 'login/status') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        return sendJson(response, 200, { ok: true, value: config.getLoginStatus() })
      }

      if (path === 'login/cancel') {
        if (!requireSameOriginPost(request, response)) return
        config.resetLogin()
        return sendJson(response, 200, { ok: true, value: config.getLoginStatus() })
      }

      if (path === 'login/manual') {
        if (!requireSameOriginPost(request, response)) return
        const result = await config.onManualLogin(await readRequestJson(request))
        if (!result.ok) return sendJson(response, 400, { ok: false, error: result.error })
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'adopt') {
        if (!requireSameOriginPost(request, response)) return
        // Return the bare DTO (no envelope) because non-fatal adopt outcomes guide the card to fall back.
        return sendJson(response, 200, await config.onAdopt())
      }

      if (path === 'connection/test') {
        if (!requireSameOriginPost(request, response)) return
        return sendJson(response, 200, await config.onTestConnection())
      }

      if (path === 'quota') {
        if (!requireSameOriginPost(request, response)) return
        await config.onRefreshQuota()
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'catalog/refresh') {
        if (!requireSameOriginPost(request, response)) return
        await config.onRefreshCatalog()
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (config.onCustomRoute !== undefined && await config.onCustomRoute(path, method, request, response)) {
        return
      }

      return sendJson(response, 404, { ok: false, error: 'Route not found.' })
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: messageOf(error) })
    }
  }

  return ctx.webServer.register({ kind: 'prefix', path: routePrefix, handler })
}
