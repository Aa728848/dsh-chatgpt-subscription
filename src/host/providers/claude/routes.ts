
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type ClaudeCredentials,
  type ClaudeModelSettings,
  type ClaudePreferenceStore,
  type ClaudeSettingsPatch,
} from './token-store.ts'
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  FALLBACK_MODELS,
  claudeModelCanDisableThinking,
  claudeModelSupportsImage,
  claudeModelSupportsTemperature,
  claudeReasoningEfforts,
  claudeThinkingMode,
  defaultContextWindowFor,
  maxOutputTokensFor,
  resolveClaudeModel,
  type ClaudeModelEntry,
} from './model-catalog.ts'
import {
  cachedQuotaForPool,
  clearCachedCatalog,
  clearCachedQuota,
  fetchAccountQuota,
  getCachedQuota,
  loadCatalog,
  probeConnection,
} from './client.ts'
import {
  beginLogin,
  cancelLogin,
  getLoginStatus,
  resolveLoginInput,
  submitLoginInput,
  type BeginLoginOptions,
  type ClaudeTokenStore,
  type LoginFlowStatus,
} from './oauth.ts'
import {
  CLAUDE_CODE_CREDENTIAL_SOURCE,
  claudeCodeCredentialPaths,
  claudeCodeCredentialPresence,
  readClaudeCodeCredentials,
} from './adopt.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_CACHE_TTL_MS,
} from './types.ts'
import type {
  ClaudeAccountPool,
  ClaudeAccountSummaryDto as PoolClaudeAccountSummaryDto,
  ClaudePoolCredentials,
} from './account-pool.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import type { ClaudeCodeVersionResolver } from '../_claude-shared/claude-code-version.ts'
import {
  CLAUDE_REASONING_EFFORTS,
  isClaudeCacheTtl,
  isClaudeReasoningEffort,
  type ClaudeAccount,
  type ClaudeAccountQuota,
  type ClaudeConnectionDto,
  type ClaudeLoginFlowDto,
  type ClaudeMeter,
  type ClaudeModelOption,
  type ClaudeQuotaWindow,
  type ClaudeThinkingMode,
  type ClaudeWebStatus,
  type ClaudeAccountSummaryDto,
} from '../../../shared/claude-contracts.ts'

/** Ceiling on one request body. Identical to every sibling line's. */
const MAX_BODY_BYTES = 64 * 1024

export const ROUTE_PREFIX = '/claude/api'

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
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

/**
 * Picker selection: a stored value equal to the shipped default counts as unedited
 * and means every model the account can call; explicit edits are honored exactly.
 */
export function resolveEnabledModelIds(
  stored: readonly string[],
  available: readonly string[],
  enabled = true,
): string[] {
  if (!enabled) return []
  const shippedDefaults = new Set(DEFAULT_VISIBLE_MODEL_IDS)
  const isUntouchedDefault = stored.length > 0
    && stored.length === shippedDefaults.size
    && stored.every((id) => shippedDefaults.has(id))
  if (isUntouchedDefault) return [...available]
  const known = new Set(available)
  return stored.filter((id) => known.has(id))
}

/** Build the model options the settings card renders, in catalog order. */
export function buildClaudeModelOptions(
  catalog: readonly ClaudeModelEntry[],
  available: readonly string[],
  enabledModelIds: readonly string[],
  overrides: Record<string, number>,
): ClaudeModelOption[] {
  const enabled = new Set(enabledModelIds)
  return available.map((id) => {
    const entry = resolveClaudeModel(id, catalog)
    const defaultWindow = defaultContextWindowFor(id, catalog)
    const override = overrides[id]
    return {
      id,
      name: entry.name,
      enabled: enabled.has(id),
      defaultContextWindow: defaultWindow,
      contextWindow: typeof override === 'number' && Number.isFinite(override) && override > 0
        ? override
        : defaultWindow,
      defaultMaxTokens: maxOutputTokensFor(id, catalog),
      reasoningEfforts: [...claudeReasoningEfforts(id, catalog)],
      canDisableThinking: claudeModelCanDisableThinking(id, catalog),
      thinkingMode: claudeThinkingMode(id, catalog),
      supportsImage: claudeModelSupportsImage(id, catalog),
      supportsTemperature: claudeModelSupportsTemperature(id, catalog),
    }
  })
}

function quotaWindowDto(window: {
  id: string
  label: string
  windowMinutes: number | null
  usedFraction: number | null
  usedPercent: number | null
  remainingPercent: number | null
  resetsAt: string | null
  source: 'usage' | 'headers'
}): ClaudeQuotaWindow {
  return {
    id: window.id,
    label: window.label,
    windowMinutes: window.windowMinutes,
    usedFraction: window.usedFraction,
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: window.resetsAt,
    source: window.source,
  }
}

/**
 * Overage meter. The descriptor's minor-unit currency and the percentage travel
 * separately so the card can show which number the payload actually stated.
 */
function extraUsageMeter(extra: ClaudeQuotaSnapshot['extraUsage']): ClaudeMeter | null {
  if (extra === null) return null
  return {
    id: 'extra_usage',
    label: 'Extra usage',
    usedPercent: extra.utilization,
    remainingPercent: extra.utilization === null ? null : 100 - extra.utilization,
    limit: extra.monthlyLimit,
    used: extra.usedCredits,
    enabled: extra.isEnabled,
  }
}

/**
 * Internal cached snapshot type, indexed off getCachedQuota to avoid shadowing the
 * shared `ClaudeAccountQuota` DTO with a different shape.
 */
type ClaudeQuotaSnapshot = NonNullable<ReturnType<typeof getCachedQuota>>

/**
 * Render one cached snapshot, keeping "no snapshot" distinct from "a snapshot
 * with no windows".
 */
function quotaDto(quota: ClaudeQuotaSnapshot | null): ClaudeAccountQuota | null {
  if (quota === null) return null
  return {
    windows: quota.windows.map(quotaWindowDto),
    extraUsage: extraUsageMeter(quota.extraUsage),
    fetchedAt: quota.fetchedAt,
    observedAt: quota.observedAt,
    status: quota.status,
    representativeClaim: quota.representativeClaim,
  }
}

export interface ClaudeStatusOptions {
  fetchFn?: typeof fetch
  /** Shared Claude Code version used by the Messages connectivity probe. */
  version?: ClaudeCodeVersionResolver
  /** Whether this plugin currently owns the provider route; re-read on every status. */
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  /** Multi-account pool this line schedules through; absent keeps the single-account card. */
  accountPool?: ClaudeAccountPool
  /** Test seam for model listing; defaults to the client loader against the resolved credential. */
  loadCatalog?: (credentials: ClaudeCredentials) => Promise<readonly ClaudeModelEntry[]>
  /** Test seam for adoption: the paths the reader consults. */
  adoptPaths?: readonly string[]
  /**
   * Test seam for sign-in. Mirrors BeginLoginOptions; the host never opens a browser
   * because the card does, and tests never bind a port.
   */
  login?: Omit<BeginLoginOptions, 'fetchFn'>
}

function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

function accountDto(credentials: ClaudeCredentials | undefined): ClaudeAccount | null {
  if (credentials === undefined) return null
  const account = credentials.account
  // The wire's own spelling wins, but a blank 'email_address' must fall through
  // to 'emailAddress' rather than swallow it — '??' alone would not.
  const raw = account?.email_address ?? account?.emailAddress
  const email = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
  const subscriptionType = credentials.subscriptionType ?? null
  if (email === null && subscriptionType === null) return null
  return { email, subscriptionType }
}

/** Settings-card payload, exported so tests can render it without HTTP. */
export async function getClaudeWebStatus(
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences: ClaudePreferenceStore | undefined,
  options: ClaudeStatusOptions = {},
  quotaError: string | null = null,
  active: { id: string | undefined; credentials: ClaudeCredentials | undefined } = { id: undefined, credentials: undefined },
): Promise<ClaudeWebStatus> {
  const settings: ClaudeModelSettings = preferences ? preferences.status() : await modelSettings.read()
  const enabled = settings.enabled !== false
  const credential = active.credentials
  const fetchFn = options.fetchFn ?? fetch

  // The live listing is the authority on each model's window; without a
  // credential (or when it is unreachable) the shipped table stands in, and the
  // card still renders a usable list before the first sign-in.
  const live = credential === undefined
    ? []
    : await (options.loadCatalog ?? ((current: ClaudeCredentials) => loadCatalog(current, { fetchFn })))(credential)
      .catch(() => [])
  const catalog = live.length > 0 ? live : FALLBACK_MODELS
  const available = catalog.map((model) => model.id)
  const enabledModelIds = resolveEnabledModelIds(settings.enabledModelIds, available, enabled)
  const models = buildClaudeModelOptions(catalog, available, enabledModelIds, settings.contextWindowOverrides)

  // Only a snapshot belonging to the displayed account may be rendered. The pool
  // row is the identity that survives a token refresh, so it is asked with the
  // row id; a composition without a pool falls back to the credential's tail.
  const quota = credential === undefined ? getCachedQuota() : cachedQuotaForPool(active.id, credential)

  const poolData = options.accountPool === undefined
    ? null
    : await options.accountPool.read().catch(() => null)
  const poolAccounts = options.accountPool === undefined
    ? []
    : await options.accountPool.listAccounts().catch(() => [])

  // A stat, never a read: this is offered before the user has opted in, so it
  // must not touch the credential file's contents. See 'adopt.ts' Rule 2.
  const presence = await claudeCodeCredentialPresence(options.adoptPaths ?? claudeCodeCredentialPaths())
    .catch(() => ({ present: false, path: null, searched: [] as string[] }))

  const document = credential === undefined ? (await store.read().catch(() => null)) : null
  const displayed = credential ?? document?.accounts[0]?.credentials
  const storagePath = options.accountPool === undefined ? store.path() : options.accountPool.path()

  return {
    enabled,
    authenticated: displayed !== undefined,
    hasCredentials: displayed !== undefined,
    storagePath,
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
    claudeCodeSignInAvailable: presence.present,
    claudeCodePaths: presence.searched,
    account: accountDto(displayed),
    quota: quotaDto(quota),
    lastFetchedAt: quota?.fetchedAt ?? null,
    quotaError,
    models,
    contextWindowOverrides: settings.contextWindowOverrides,
    maxTokensOverrides: settings.maxTokensOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort as ClaudeWebStatus['defaultReasoningEffort'],
    cacheTtl: settings.cacheTtl,
    subagentCacheTtl: settings.subagentCacheTtl,
    fastMode: settings.fastMode,
    cacheKeepalive: settings.cacheKeepalive,
    autoCompactSubagents: settings.autoCompactSubagents,
    autoCompactAfterTasks: settings.autoCompactAfterTasks,
    selectedAccountId: settings.selectedAccountId,
    accounts: poolAccounts.map((summary): PoolClaudeAccountSummaryDto => summary),
    rotationStrategy: poolData?.rotationStrategy ?? 'sequential',
    ...(poolData?.activeAccountId === undefined ? {} : { activeAccountId: poolData.activeAccountId }),
  }
}

/**
 * Register settings routes under /claude/api and return the disposer. Registration
 * is unconditional so the status poll still reports a competing adapter.
 */
export function registerClaudeRoutes(
  ctx: Context,
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: ClaudePreferenceStore,
  options: ClaudeStatusOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const pool = options.accountPool

  // One per registration: a background refresh belongs to the line this route
  // serves, and the flag it reports must not leak between instances.
  const quotaRefresh = new QuotaRefresh()

  /**
   * One quota controller per registration. Never abort in flight: AbortSignal is
   * one-shot, and a pre-aborted controller would make every later refresh look like
   * an Anthropic outage.
   */
  const quotaAbort = new AbortController()

  const settings = async (): Promise<ClaudeModelSettings> =>
    preferences ? preferences.status() : await modelSettings.read()

  const patchSettings = async (patch: ClaudeSettingsPatch): Promise<ClaudeModelSettings> =>
    preferences ? preferences.update(patch) : await modelSettings.updateSettings(patch)

  /** Active credential for quota, catalog and probes; with a pool it is the routing table's choice. */
  const activeAccount = async (): Promise<{ id: string | undefined; credentials: ClaudeCredentials | undefined }> => {
    const current = await settings()
    if (pool === undefined) {
      const document = await store.read().catch(() => null)
      if (document === null || document.accounts.length === 0) return { id: undefined, credentials: undefined }
      const pinned = current.selectedAccountId
      const chosen = (pinned === null ? undefined : document.accounts.find((a) => a.internalId === pinned))
        ?? document.accounts[0]
      return { id: chosen?.internalId, credentials: chosen?.credentials }
    }
    const data = await pool.read().catch(() => null)
    if (data === null || data.accounts.length === 0) return { id: undefined, credentials: undefined }
    const chosen = (data.activeAccountId === undefined
      ? undefined
      : data.accounts.find((account) => account.id === data.activeAccountId))
      ?? data.accounts.find((account) => account.isPrimary)
      ?? data.accounts[0]
    return { id: chosen?.id, credentials: chosen?.credentials }
  }

  /**
   * Credential the card should spend, renewed through the pool when present. Card
   * reads used a stored token, which died overnight; the pool renews and writes back.
   * Without a pool the single-credential store keeps its behavior; adoption is never refreshed.
   */
  const effectiveCredentials = async (
    target: { id: string | undefined; credentials: ClaudeCredentials | undefined },
  ): Promise<ClaudeCredentials | undefined> => {
    if (pool === undefined) return target.credentials
    if (target.id === undefined) return target.credentials
    try {
      return await pool.getFreshCredential(target.id, fetchFn)
    } catch {
      // Rendering the card must survive a credential it cannot renew: the
      // account list and the stored identity still have to be shown, and the
      // request the credential was for reports the real reason it failed.
      return target.credentials
    }
  }

  /**
   * Store the sign-in flow writes through. With a pool it must write through the
   * routing table and address the target account, so re-login repairs that row.
   */
  const loginStore = (accountId?: string): ClaudeTokenStore => ({
    read: async () => pool !== undefined && accountId !== undefined
      ? pool.credentialStoreFor(accountId).read()
      : (await activeAccount()).credentials ?? null,
    write: async (credentials) => {
      if (pool === undefined) {
        await store.saveAccount(credentials)
      } else {
        // THROUGH THE POOL, re-login included. The pool row is what routing
        // serves; `credentialStoreFor` writes only the pre-pool document, so a
        // re-login written there left the row on its dead token and the next
        // request failed it again. addAccount finds the row by the account's
        // identity, updates it in place, and mirrors the document.
        const landed = await pool.addAccount(credentials)
        // The marker goes only AFTER the new credential has landed, and only if
        // it landed on the account the user asked to repair: a browser signed in
        // as someone else adds that account instead, and must not put the dead
        // row back into rotation.
        if (accountId !== undefined && landed.id === accountId) {
          await pool.clearAuthFailed(accountId).catch(() => undefined)
        }
      }
      clearCachedQuota()
      clearCachedCatalog()
    },
  })

  /**
   * Sign-in options. The card opens the authorization page; the host must not open a
   * second one, and tests may inject their own opener.
   */
  const loginOptions: BeginLoginOptions = { openBrowser: () => undefined, ...(options.login ?? {}), fetchFn }

  const readStatus = (
    quotaError: string | null = null,
    /** Credential already resolved (and maybe renewed) by this request; omitted means read the active one. */
    resolved?: { id: string | undefined; credentials: ClaudeCredentials | undefined },
  ): Promise<ClaudeWebStatus> =>
    (resolved === undefined ? activeAccount() : Promise.resolve(resolved))
      .then((active) => getClaudeWebStatus(store, modelSettings, preferences, options, quotaError, active))

  return ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = url.pathname.replace(/^\/claude\/api\/?/, '')
      const method = request.method ?? 'GET'

      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          // Renewed FIRST: the meters below must not be the request that
          // discovers a dead access token, and the expiry this payload reports
          // comes from the pool rows, so the write-back has to have happened
          // before the payload is built.
          const stored = await activeAccount()
          const active = { id: stored.id, credentials: await effectiveCredentials(stored) }
          const cached = active.credentials === undefined ? null : cachedQuotaForPool(active.id, active.credentials)
          const stale = cached === null || Date.now() - (cached.fetchedAt || 0) > QUOTA_CACHE_TTL_MS
          // A failure is reported alongside the status rather than failing the
          // whole read, so the card can show why the meters are missing. A
          // snapshot of the same account that has merely aged answers now and
          // refreshes behind it; a missing one is fetched first, because the card
          // has nothing correct to render without it.
          if (active.credentials !== undefined && stale) {
            const credentials = active.credentials
            const refresh = (): Promise<unknown> =>
              fetchAccountQuota(credentials, { fetchFn, signal: quotaAbort.signal, accountId: active.id })
            if (cached === null) await quotaRefresh.run(refresh)
            else quotaRefresh.start(refresh)
          }
          const value = await readStatus(quotaRefresh.lastError(), active)
          return sendJson(response, 200, {
            ok: true,
            value: { ...value, quotaRefreshing: quotaRefresh.refreshing },
          })
        }

        if (path === 'login') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
          const target = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined
          // beginLogin returns IMMEDIATELY: the card polls 'login/status' while
          // the user is in the browser, so this request must not stay open.
          const value: LoginFlowStatus = await beginLogin(loginStore(target), loginOptions)
          return sendJson(response, 200, { ok: true, value: value as ClaudeLoginFlowDto })
        }

        if (path === 'login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: getLoginStatus() as ClaudeLoginFlowDto })
        }

        if (path === 'login/cancel') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          cancelLogin()
          return sendJson(response, 200, { ok: true, value: getLoginStatus() as ClaudeLoginFlowDto })
        }

        if (path === 'login/input') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const text = typeof body.input === 'string' ? body.input : typeof body.code === 'string' ? body.code : ''
          // 'resolveLoginInput' is consulted first so a value the parser rejects
          // is answered by the parser's own message rather than by a generic one;
          // 'submitLoginInput' re-runs it internally, which is deliberate — the
          // parse is pure and running it twice cannot disagree with itself.
          const parsed = resolveLoginInput(text)
          if (!parsed.ok) return sendJson(response, 400, { ok: false, error: parsed.error })
          const outcome = await submitLoginInput(text, { fetchFn })
          if (!outcome.ok) {
            return sendJson(response, outcome.httpStatus, { ok: false, error: outcome.error })
          }
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'connection/test') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const active = await activeAccount()
          // Renewed before the probe: a dead token answers 401, and the probe
          // would then report an authentication failure the card shows as "sign
          // in again" — about a sign-in that is still perfectly good.
          const credentials = active.credentials === undefined ? undefined : await effectiveCredentials(active)
          if (credentials === undefined) return sendJson(response, 400, { ok: false, error: 'Not signed in.' })
          // The probe RETURNS its verdict rather than throwing, so a refusal is
          // rendered by the card instead of being flattened into a 500.
          const probe = await probeConnection(credentials, {
            fetchFn,
            deviceId: await modelSettings.ensureDeviceId(),
            ...(options.version === undefined ? {} : { version: options.version.currentProfile() }),
          })
          const value: ClaudeConnectionDto = probe.ok
            ? {
                connected: true,
                model: probe.model,
                latencyMs: probe.latencyMs,
                status: probe.status,
                error: null,
                retryable: false,
                stopReason: probe.stopReason,
                checkedAt: Date.now(),
              }
            : {
                connected: false,
                model: probe.model,
                latencyMs: probe.latencyMs,
                status: probe.status,
                error: probe.failure.message,
                retryable: probe.failure.retryable,
                stopReason: null,
                checkedAt: Date.now(),
              }
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'quota') {
          if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
          if (method === 'POST' && !isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          const active = await activeAccount()
          const credentials = active.credentials === undefined ? undefined : await effectiveCredentials(active)
          if (credentials === undefined) return sendJson(response, 400, { ok: false, error: 'Not signed in to Claude.' })
          let quotaError: string | null = null
          try {
            await fetchAccountQuota(credentials, {
              fetchFn,
              force: method === 'POST',
              signal: quotaAbort.signal,
              accountId: active.id,
            })
          } catch (error) {
            // Reported as a field rather than as a failed request: the card's
            // job here is to explain why the meters are missing, and a 500 would
            // throw away the account row it can still render.
            quotaError = error instanceof Error ? error.message : String(error)
          }
          const value = await readStatus(quotaError)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'catalog/refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          clearCachedCatalog()
          const active = await activeAccount()
          // The listing is read with the same renewed credential the status poll
          // uses; a stale token here was answered 401 and the catalog silently
          // fell back to the shipped table.
          const credentials = active.credentials === undefined ? undefined : await effectiveCredentials(active)
          if (credentials !== undefined) {
            const load = options.loadCatalog ?? ((current: ClaudeCredentials) => loadCatalog(current, { fetchFn, force: true }))
            await load(credentials).catch(() => undefined)
          }
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'models' || path === 'settings') {
          if (method === 'GET') {
            const value = await readStatus()
            return sendJson(response, 200, { ok: true, value })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const patch: ClaudeSettingsPatch = {}
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
          if (Array.isArray(body.enabledModelIds)) {
            patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
          }
          if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
            const overrides: ContextWindowOverridePatch = {}
            for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
              // \`null\` is the card's "restore the catalog default". It has to
              // survive normalization, because it is the value the store reads as
              // "delete this key" — a guard that dropped it would turn a restore
              // into a no-op that looks like a save.
              if (raw === null) overrides[key] = null
              else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
            }
            patch.contextWindowOverrides = overrides
          }
          if (typeof body.maxTokensOverrides === 'object' && body.maxTokensOverrides !== null) {
            // Same shape and rules as the context window: `null` restores the default.
            const overrides: ContextWindowOverridePatch = {}
            for (const [key, raw] of Object.entries(body.maxTokensOverrides as Record<string, unknown>)) {
              if (raw === null) overrides[key] = null
              else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
            }
            patch.maxTokensOverrides = overrides
          }
          if (body.defaultReasoningEffort !== undefined) {
            const effort = body.defaultReasoningEffort
            // \`null\` clears the choice and lets the catalog default apply; a
            // named level must be one this route can actually send.
            if (effort === null || isClaudeReasoningEffort(effort)) patch.defaultReasoningEffort = effort
          }
          if (body.cacheTtl !== undefined) {
            // `null` restores the subscription default — the one-hour tier the
            // official client uses — so it is a real value, not "unset".
            const ttl = body.cacheTtl
            if (ttl === null || isClaudeCacheTtl(ttl)) {
              patch.cacheTtl = ttl
            }
          }
          if (body.subagentCacheTtl !== undefined) {
            const ttl = body.subagentCacheTtl
            if (ttl === null || isClaudeCacheTtl(ttl)) {
              patch.subagentCacheTtl = ttl
            }
          }
          if (body.fastMode !== undefined) {
            if (typeof body.fastMode !== 'boolean') return sendJson(response, 400, { ok: false, error: 'fastMode must be boolean.' })
            patch.fastMode = body.fastMode
          }
          if (body.cacheKeepalive !== undefined) {
            if (typeof body.cacheKeepalive !== 'boolean') return sendJson(response, 400, { ok: false, error: 'cacheKeepalive must be boolean.' })
            patch.cacheKeepalive = body.cacheKeepalive
          }
          if (body.autoCompactSubagents !== undefined) {
            if (typeof body.autoCompactSubagents !== 'boolean') return sendJson(response, 400, { ok: false, error: 'autoCompactSubagents must be boolean.' })
            patch.autoCompactSubagents = body.autoCompactSubagents
          }
          if (body.autoCompactAfterTasks !== undefined) {
            if (typeof body.autoCompactAfterTasks !== 'boolean') return sendJson(response, 400, { ok: false, error: 'autoCompactAfterTasks must be boolean.' })
            patch.autoCompactAfterTasks = body.autoCompactAfterTasks
          }
          if (body.selectedAccountId !== undefined) {
            const selected = body.selectedAccountId
            if (selected !== null && typeof selected !== 'string') {
              return sendJson(response, 400, { ok: false, error: 'The selected account id is invalid.' })
            }
            patch.selectedAccountId = selected
            clearCachedQuota()
            clearCachedCatalog()
          }
          await patchSettings(patch)
          if (patch.enabledModelIds !== undefined || patch.enabled !== undefined || patch.selectedAccountId !== undefined) {
            ctx.emit?.('llm/adapters-updated')
          }
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'accounts') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
          const body = await readRequestJson(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''

          if (action === 'relogin') {
            if (accountId === '') return sendJson(response, 400, { ok: false, error: 'An account id is required.' })
            const target = (await pool.listAccounts().catch(() => [])).find((account) => account.id === accountId)
            if (target === undefined) return sendJson(response, 404, { ok: false, error: 'The account was not found.' })
            // A new sign-in lands in THIS account: the flow writes through the
            // pool's own credential-store adapter for it, and the auth-failure
            // marker is cleared only once the credential has arrived.
            const value: LoginFlowStatus = await beginLogin(loginStore(accountId), loginOptions)
            return sendJson(response, 200, { ok: true, value: value as ClaudeLoginFlowDto })
          }

          if (accountId === '' && action !== 'strategy') {
            return sendJson(response, 400, { ok: false, error: 'An account id is required.' })
          }
          if (action === 'set-primary') {
            await pool.setPrimary(accountId)
            // The pool decides routing; the card's own pin has to name the same
            // account, or the catalog and quota routes would read a credential
            // the pool is not scheduling.
            await patchSettings({ selectedAccountId: accountId })
          } else if (action === 'set-alias') {
            const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
            if (alias === '') return sendJson(response, 400, { ok: false, error: 'An alias is required.' })
            await pool.setAlias(accountId, alias)
          } else if (action === 'delete') {
            await pool.deleteAccount(accountId)
          } else if (action === 'clear-cooldown') {
            await pool.clearCooldown(accountId)
          } else if (action === 'clear-auth-failed') {
            await pool.clearAuthFailed(accountId)
          } else if (action === 'strategy') {
            const strategy = body.strategy
            if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
              return sendJson(response, 400, { ok: false, error: 'Unsupported rotation strategy.' })
            }
            await pool.setStrategy(strategy)
          } else {
            return sendJson(response, 400, { ok: false, error: 'Unsupported account action.' })
          }
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'logout') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          cancelLogin()
          if (pool === undefined) {
            await store.delete()
          } else {
            // Without an explicit account, the one that would serve the next
            // request goes and the pool promotes another; that is what the card's
            // single sign-out button means once a pool exists.
            const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
            const data = await pool.read().catch(() => null)
            const target = typeof body.accountId === 'string' && body.accountId !== ''
              ? body.accountId
              : (data?.activeAccountId
                ?? data?.accounts.find((account) => account.isPrimary)?.id
                ?? data?.accounts[0]?.id)
            if (target === undefined) await store.delete()
            else await pool.deleteAccount(target)
          }
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'adopt') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          // This route is the ONLY one that opens the local Claude Code
          // credential file; the status route asks whether one exists and never
          // reads it. Keep it that way — see 'adopt.ts' Rule 2.
          if (pool === undefined) {
            // Refused rather than written to the credential document: the parser requires the
            // user:inference scope, and a record without the adopted marker would be refreshed,
            // creating the cross-process rotation race adoption exists to avoid.
            return sendJson(response, 400, {
              ok: false,
              error: 'Importing a local Claude Code sign-in needs the account pool, which is not installed.',
            })
          }
          const adopted = await readClaudeCodeCredentials(options.adoptPaths ?? claudeCodeCredentialPaths())
          if (adopted === undefined) {
            return sendJson(response, 400, {
              ok: false,
              error: 'No usable local Claude Code sign-in was found (unrecognised local sign-in format).',
            })
          }
          const pooled: ClaudePoolCredentials = {
            ...adopted.credentials,
            adopted: true,
            source: CLAUDE_CODE_CREDENTIAL_SOURCE,
            sourcePath: adopted.sourcePath,
          }
          await pool.addAccount(pooled)
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'adopt/disable') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
          const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
          const requested = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined
          const data = await pool.read().catch(() => null)
          const imported = (data?.accounts ?? []).filter((account) => account.adopted === true)
          if (requested !== undefined) {
            const target = imported.find((account) => account.id === requested)
            if (target === undefined) {
              return sendJson(response, 400, {
                ok: false,
                error: 'That account is not a sign-in imported from Claude Code.',
              })
            }
            await pool.removeImportedAccount(requested)
          } else {
            // No id means "remove the import", which is the card's single
            // remove-import button. Every imported row goes; nothing this plugin
            // signed in is touched, because only adopted rows are selected.
            for (const account of imported) await pool.removeImportedAccount(account.id)
          }
          // Claude Code's own file is NOT touched — not deleted, not rewritten,
          // not moved. This route only forgets the snapshot this plugin copied.
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        return sendJson(response, 404, { ok: false, error: 'not-found' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return sendJson(response, 500, { ok: false, error: message })
      }
    },
  })
}

/**
 * Compile-time equivalence with the host modules. The shared contract is built
 * by the client project, which cannot import src/host, so each assertion below
 * fails compilation if the two declarations diverge.
 */

/** Mutual assignability, as a type-level boolean. Divergence is 'never'. */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never

/** The pool module's own summary DTO, under an alias that keeps the import honest. */
type PoolSummaryDto = PoolClaudeAccountSummaryDto

/** Both directions, so a field added on either side fails here. */
const _summaryDtoMatchesPool =
  true satisfies MutuallyAssignable<ClaudeAccountSummaryDto, PoolSummaryDto>

/**
 * Unlike the reasoning ladder, thinkingMode survives the table's annotation and
 * can be checked directly.
 */
const _thinkingModeMatchesCatalog =
  true satisfies MutuallyAssignable<ClaudeThinkingMode, ClaudeModelEntry['thinkingMode']>

/**
 * Runtime check of the reasoning ladder against the catalog. The catalog annotation
 * widens the literal levels and the shared module cannot reach it. A mismatch means
 * the package was assembled wrong, so refuse to start rather than offer bad levels.
 */
function assertReasoningEffortsMatchCatalog(catalog: readonly ClaudeModelEntry[]): void {
  const present = new Set<string>()
  for (const model of catalog) for (const effort of model.reasoningEfforts) present.add(effort)
  const declared = new Set<string>(CLAUDE_REASONING_EFFORTS)
  const missing = [...present].filter((effort) => !declared.has(effort)).sort()
  const extra = [...declared].filter((effort) => !present.has(effort)).sort()
  if (missing.length === 0 && extra.length === 0) return
  throw new Error(
    'CLAUDE_REASONING_EFFORTS in src/shared/claude-contracts.ts has drifted from the model catalog'
    + (missing.length === 0 ? '' : ': the catalog uses ' + missing.join(', '))
    + (extra.length === 0 ? '' : ': the constant claims ' + extra.join(', '))
    + '. Update the constant so the settings card offers exactly the levels the wire accepts.',
  )
}

/** The same check, exposed so the test suite can assert it without importing order games. */
export function claudeReasoningEffortDrift(): { missing: string[]; extra: string[] } {
  const present = new Set<string>()
  for (const model of FALLBACK_MODELS) for (const effort of model.reasoningEfforts) present.add(effort)
  const declared = new Set<string>(CLAUDE_REASONING_EFFORTS)
  return {
    missing: [...present].filter((effort) => !declared.has(effort)).sort(),
    extra: [...declared].filter((effort) => !present.has(effort)).sort(),
  }
}

assertReasoningEffortsMatchCatalog(FALLBACK_MODELS)

export {
  DEFAULT_CONTEXT_WINDOW,
  PROVIDER_ID,
  PROVIDER_NAME,
  getCachedQuota,
  clearCachedQuota,
  clearCachedCatalog,
  claudeCodeCredentialPaths,
  claudeCodeCredentialPresence,
  type ClaudeAccountSummaryDto,
}
