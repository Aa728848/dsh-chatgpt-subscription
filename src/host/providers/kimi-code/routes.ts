import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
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
import { KimiCodeAccountPool, isPlaceholderAlias } from './account-pool.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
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
import { evaluateCacheHint, sessionLastActiveAt } from './cache-hint.ts'
import { resolveSessionCacheView, sessionCacheState } from './session-cache-state.ts'
import {
  CACHE_WARMUP_DEFAULTS,
  cacheWarmupBudget,
  cacheWarmupUsageSessions,
} from '../../runtime/cache-warmup/index.ts'
import { beginWebLogin, getWebLoginStatus, isRefreshTokenRejected, resetWebLogin } from './oauth.ts'
import {
  KimiCodeApiKeyError,
  kimiCodeApiKeyCredentials,
  normalizeKimiCodeApiKey,
  verifyKimiCodeApiKey,
} from './api-key.ts'
import {
  KIMI_CODE_REASONING_EFFORTS,
  type KimiCodeAccount,
  type KimiCodeCacheHintDto,
  type KimiCodeCacheStatsDto,
  type KimiCodeReasoningEffort,
  type KimiCodeRegion,
  type KimiCodeWebStatus,
} from '../../../shared/kimi-code-contracts.ts'

/** Membership test for one posted reasoning level; the set is registry-wide, not per model. */
function isKimiCodeEffort(value: unknown): value is KimiCodeReasoningEffort {
  return typeof value === 'string' && (KIMI_CODE_REASONING_EFFORTS as readonly string[]).includes(value)
}

function isRegion(value: unknown): value is KimiCodeRegion {
  return value === 'mainland-cn' || value === 'global'
}

const MAX_BODY_BYTES = 64 * 1024
const ROUTE_PREFIX = '/kimi-code/api'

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

function fallbackCatalog(): KimiCodeCatalogModel[] {
  return FALLBACK_MODELS.map((model) => ({
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
  }))
}

/**
 * The selection the card should show.
 *
 * A stored list that still equals the shipped default has never been edited, so
 * it cannot know about models the live catalog has since added; treating it as
 * "everything currently offered" keeps a first run from hiding the whole
 * catalog behind an unedited default. Any explicit edit is honoured exactly.
 */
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
  /** Whether this plugin currently owns the provider route; re-read on every status. */
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  /**
   * Account pool to report on.
   *
   * Only the plugin entry installs one, because it owns the pool's storage; a
   * caller that passes none keeps the single-account behavior.
   */
  accountPool?: KimiCodeAccountPool
  /**
   * Session whose cache numbers the card should show.
   *
   * Omitted means "no particular conversation", which reports the process
   * aggregate. The cache is per conversation, so a card that names a session
   * is the only way its hit ratio describes something a reader can act on.
   */
  sessionId?: string
  /**
   * 打开授权页的方式；缺省用 oauth.ts 的平台实现。
   *
   * 这一栏只是给测试留的口子：/login 会走 beginWebLogin，而它的缺省分支会真的
   * spawn 浏览器（本文件的 /login 被十几条用例打中，将来只要有人补一条就会在
   * 跑测试的机器上弹出窗口，而写用例的人不会事先知道）。
   *
   * 生产装配（src/index.ts）不传这个字段，所以**生产行为一点没变**：该开还是开。
   */
  openBrowser?: (url: string) => void
}

function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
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

  // A pool that cannot be read must not fail the whole card: the connection
  // section is still worth rendering, just with an empty account list.
  const poolData = accountPool === undefined ? null : await accountPool.read().catch(() => null)
  // Derived from the SAME document as `activeAccountId`: `listAccounts` reads the
  // pool again, and two reads can straddle a write, so one answer could name one
  // account beside another generation's rows.
  const accounts = accountPool === undefined || poolData === null ? [] : accountPool.summariesOf(poolData)
  const activeAccount = accounts.find((entry) => entry.id === poolData?.activeAccountId)
    ?? accounts.find((entry) => entry.isPrimary)
    ?? accounts[0]
  const activePoolAccount = poolData === null
    ? undefined
    : (poolData.accounts.find((entry) => entry.id === poolData.activeAccountId)
      ?? poolData.accounts.find((entry) => entry.isPrimary)
      ?? poolData.accounts[0])
  // A pool may hold accounts from more than one region, so everything host-level
  // follows the account that would actually serve the next request. Its
  // credential is renewed here as well: a card path that presents the stored
  // access token unchanged reports an expired token as a rejected one, which is
  // what sent users to sign in again for no reason.
  const poolCredential = accountPool === undefined || activePoolAccount === undefined
    ? undefined
    : await accountPool
      .getFreshCredential(activePoolAccount.id, options.fetchFn ?? fetch)
      .catch(() => undefined)
  const active = poolCredential ?? activePoolAccount?.credentials ?? credentials
  const region = active?.region ?? await resolveRegion()

  const live = await loadProviderModels({
    fetchFn: options.fetchFn,
    store,
    region,
    // Always supplied, so the loader never falls back to the single-credential
    // mirror: that file is a copy of one pooled account, and refreshing it
    // rotates the very refresh token the pool is about to present.
    accessToken: active?.accessToken,
  }).catch(() => [])
  const catalog = live.length > 0 ? live : fallbackCatalog()
  const enabled = settings.enabled !== false
  const enabledModelIds = resolveEnabledModelIds(settings.enabledModelIds, catalog, enabled)
  const models = buildModelOptions(catalog, enabledModelIds, settings.contextWindowOverrides)
  // Only a snapshot that belongs to the displayed account may be rendered.
  const quota = getCachedQuotaFor(activeAccount?.id ?? null)

  // The quota snapshot is the richest source, but on a first load (or when the
  // usage call is failing) the account is still known from the credential's own
  // token claims — so the card shows who is signed in rather than a blank row.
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

/**
 * Rolling cache totals for one session, or null while nothing has reported usage.
 *
 * The session is a query parameter because the numbers are now per session: a
 * host running several conversations at once cannot present one merged hit
 * ratio as if it described any of them. With no session named the route still
 * answers with the process aggregate, which is the right answer for a settings
 * card that is not showing a specific conversation.
 */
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

/**
 * How much of this conversation's first prompt was served from cache.
 *
 * Read from the durable record on BOTH paths, because the in-memory totals carry
 * rolling sums only: the first request's own numbers exist exactly once, at the
 * turn that closed it, and the record is where the adapter filed them. A record
 * written before this field existed simply has nothing to say, which is the
 * honest answer for a conversation that started under an older build.
 */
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

/**
 * Latest request's continuity against the previous prompt's observed 256-token
 * alignment baseline. Raw counts travel with the ratio so an above-baseline
 * reading stays visible instead of being hidden by clamping.
 */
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

function lastRequestDiagnosticOf(sessionId?: string): KimiCodeCacheStatsDto['lastRequest'] {
  return sessionCacheState.read(sessionId)?.recentRequests?.at(-1)
}

function cacheStatsOrNull(sessionId?: string): KimiCodeCacheStatsDto | null {
  const stats = getCacheStats(sessionId)
  // A process that just started has no totals, and answering "nothing yet" for
  // a conversation that ran for hours is exactly the blank card a restart used
  // to produce. The durable record describes the last run on this machine.
  if (stats.requests === 0) return durableCacheStats(sessionId)
  const lastDrift = getLastDriftCause(sessionId)
  const warmup = warmupStatusOf(sessionId)
  const opening = openingInheritanceOf(sessionId)
  const continuation = continuationOf(sessionId)
  const lastRequest = lastRequestDiagnosticOf(sessionId)
  // Whether a write was ever stated is an input to the card's wording, not a
  // field of its own: the DTO says it as `cacheWriteTokens: null`.
  const { cacheWriteReported, ...totals } = stats
  return {
    ...totals,
    ...(lastDrift === undefined ? {} : { lastDrift }),
    ...(warmup === undefined ? {} : { warmup }),
    ...(opening === undefined ? {} : { opening }),
    ...(continuation === undefined ? {} : { continuation }),
    ...(lastRequest === undefined ? {} : { lastRequest }),
    // What the image budget did on the last turn, next to the ceiling it
    // enforces: a card that shows the budget without showing what it cost
    // cannot say whether the conversation is close to losing a picture.
    imageBudget: imageBudgetOf(sessionId),
    // The three write counters are real values now, from two places the mapper
    // owns: the TOTAL comes from the wire's own usage field
    // (cache_creation_input_tokens on Anthropic, prompt_tokens_details.
    // cache_write_tokens on chat-completions), and the 5m/1h SPLIT comes from
    // the Msh-Usage-Cache-Write-Tokens-5m / -1h response headers — the body
    // never states the split. All three are already rolling totals in `stats`;
    // they are named here so the DTO's write counters stay visible in one place
    // instead of two of them hiding in a spread.
    //
    // The total is null when no request behind it stated the field, because 0
    // then describes silence rather than a reading: this line's chat wire has no
    // write field at all, and a card that prints 0 for it claims a measurement
    // the service never made. The tier splits stay numbers — the contract
    // defines an absent header as silence and they are never drawn alone.
    cacheWriteTokens: cacheWriteReported ? stats.cacheWriteTokens : null,
    cacheWrite5mTokens: stats.cacheWrite5mTokens,
    cacheWrite1hTokens: stats.cacheWrite1hTokens,
  }
}

/**
 * Whether this conversation's cache has expired, or null when there is nothing
 * to say.
 *
 * The context size comes from the same running totals the hit ratio uses, so
 * the hint describes the conversation the card is actually showing rather than
 * some global figure.
 */
function cacheHintOrNull(sessionId: string | undefined): KimiCodeCacheHintDto | null {
  // Both inputs must survive a restart, or the hint is silent exactly when it
  // matters: the process forgets when this conversation last ran (and answers
  // "no data") the moment the app is closed and reopened.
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
  if (decision.kind !== 'hint') return null
  return { idleMs: decision.idleMs, totalTokens: decision.totalTokens }
}

/**
 * The card built from the durable record, for a process that has served nothing.
 *
 * Only reached when the in-memory totals are empty, which after a restart is the
 * normal case rather than an error: the previous run wrote this record at every
 * turn close, so it still describes the conversation the card was showing.
 */
function durableCacheStats(sessionId?: string): KimiCodeCacheStatsDto | null {
  const durable = sessionCacheState.read(sessionId)
  if (durable === undefined || (durable.requests === 0 && durable.recentRequests === undefined)) return null
  const lastDrift = driftCauseOf(durable.lastDrift)
  const warmup = warmupStatusOf(sessionId)
  const opening = openingInheritanceOf(sessionId)
  const continuation = continuationOf(sessionId)
  const lastRequest = lastRequestDiagnosticOf(sessionId)
  return {
    requests: durable.requests,
    cachedTokens: durable.cachedTokens,
    freshTokens: durable.freshTokens,
    outputTokens: durable.outputTokens,
    hitRatio: hitRatioOf(durable.cachedTokens, durable.freshTokens),
    // Same distinction the live path draws, read off the durable flag: older
    // records carry none, and "unknown" must not become "zero writes".
    cacheWriteTokens: durable.cacheWriteReported === true ? durable.cacheWriteTokens : null,
    cacheWrite5mTokens: durable.cacheWrite5mTokens,
    cacheWrite1hTokens: durable.cacheWrite1hTokens,
    ...(lastDrift === undefined ? {} : { lastDrift }),
    ...(warmup === undefined ? {} : { warmup }),
    ...(opening === undefined ? {} : { opening }),
    ...(continuation === undefined ? {} : { continuation }),
    ...(lastRequest === undefined ? {} : { lastRequest }),
    imageBudget: imageBudgetOf(sessionId),
  }
}

/**
 * The image budget this route enforces and what the last turn of one session
 * spent of it.
 *
 * The live numbers win over the durable ones, because the durable record
 * describes the last run of this machine and the live numbers describe the
 * request that actually went out. The ceilings are read from the environment
 * every time, so a deployment that pinned a different budget sees its own
 * number rather than the built-in one.
 */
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

/**
 * The drift cause a durable record names, when it is one the DTO can carry.
 *
 * The record stores the cause as a string because it outlives the module that
 * produced it; an unrecognized value is dropped rather than forwarded, so a
 * downgraded plugin cannot render a cause this build has no label for.
 */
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

/** Cached / (cached + fresh), or null before any prompt token was counted. */
function hitRatioOf(cached: number, fresh: number): number | null {
  const total = cached + fresh
  return total > 0 ? cached / total : null
}

/**
 * Name the account a re-authorization has to sign back in as.
 *
 * `relogin` on the card clears one row's failure marker and then runs an ordinary
 * device-code sign-in, which authorizes whichever account the browser already
 * is. Without this check the pool could accept a DIFFERENT account, replace that
 * account's row and move the rotation with it, while the row the user clicked
 * stayed broken — the card then looked like the pool had switched on its own.
 *
 * The comparison is over identity, never tokens: the account id the token
 * carries, and only when neither side carries one, the address.
 */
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
        // Nothing to compare: an account that names itself nowhere (a
        // phone-signed-in row whose token carries no id) cannot be told apart,
        // and refusing every such sign-in would lock those users out.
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
      // The cache numbers are per conversation, so the status follows the
      // session the caller asks about rather than always reporting an aggregate.
      { ...options, ...(sessionId === undefined ? {} : { sessionId }) },
      accountPool,
    )
  /**
   * The account that would serve the next request, or undefined without a pool.
   *
   * Quota and connection probes belong to one account's token; with a pool that
   * is the active account, not whatever the single-credential file holds.
   */
  const activeAccount = async (): Promise<{ id: string | undefined; credentials: KimiCodeCredentials | undefined }> => {
    if (accountPool === undefined) {
      const credentials = await store.read()
      return { id: undefined, credentials: credentials ?? undefined }
    }
    const data = await accountPool.read().catch(() => null)
    const target = data?.activeAccountId === undefined
      ? (data?.accounts.find((account) => account.isPrimary) ?? data?.accounts[0])
      : data.accounts.find((account) => account.id === data.activeAccountId)
    return { id: target?.id, credentials: target?.credentials }
  }

  /** Renewal seam for the quota fetch, bound to one pool account. */
  const renewFor = (accountId: string | undefined) => {
    const pool = accountPool
    if (pool === undefined || accountId === undefined) return undefined
    // Unconditional: the service refused this token, so a local expiry check is
    // not evidence that it is still good.
    return (_credentials: KimiCodeCredentials) => pool.renewCredential(accountId, fetchFn)
  }

  /**
   * Learning seam for the quota fetch, bound to one pool account.
   *
   * The reading is the only thing that asks `/me`, so it is also the only place
   * the account's nickname can be found. The pool owns the row, so the facts go
   * there: without this the card stayed titled `账号 N` forever, because nothing
   * ever carried the profile back to the account it describes.
   */
  const learnFor = (accountId: string | undefined) => {
    const pool = accountPool
    if (pool === undefined || accountId === undefined) return undefined
    return (account: KimiCodeAccount) => pool.learnAccount(accountId, account)
  }

  /**
   * Accounts whose name has already been asked for, once per process.
   *
   * A row titled `账号 N` needs exactly one `/me`; retrying on every status poll
   * (the card asks every minute) would spend a request a minute on an account
   * whose profile simply has no nickname to give.
   */
  const nameProbes = new Set<string>()

  /**
   * One profile read for a row still carrying the sign-in placeholder.
   *
   * The quota read is the natural place to learn a name, but it happens only
   * when the snapshot is stale — and not at all while the usage call is failing
   * — so a fresh cache could hold the card at `账号 N` for as long as the TTL
   * lasts. This reads `/me` with the token the status call already holds, once
   * per account, and reports whether the row was renamed.
   */
  const probeName = async (
    target: { id: string | undefined; credentials: KimiCodeCredentials | undefined },
    rows: readonly { id: string; alias: string }[],
  ): Promise<boolean> => {
    const pool = accountPool
    if (pool === undefined || target.id === undefined) return false
    const row = rows.find((entry) => entry.id === target.id)
    if (row === undefined || !isPlaceholderAlias(row.alias)) return false
    if (nameProbes.has(target.id)) return false
    nameProbes.add(target.id)
    try {
      const credentials = await effectiveCredentials(target)
      if (credentials === undefined) return false
      const profile = await fetchProfile(store, { fetchFn, credentials })
      if (profile === null) return false
      await pool.learnAccount(target.id, accountFromCredentials(credentials, undefined, profile))
      return true
    } catch {
      // A profile is enrichment: an unreachable `/me` leaves the row as it was.
      return false
    }
  }

  /**
   * The credential the active account should be used with right now.
   *
   * Every card path goes through the pool here. A pool owns both the rotation
   * and the write-back, so handing out {@link activeAccount}'s stored value
   * meant the card kept presenting an access token that expired fifteen minutes
   * after the last model request, and read the 401 it earned as a credential the
   * user had to replace by signing in again.
   *
   * Without a pool there is no rotation to consult: the single-credential store
   * renews itself while the quota is fetched.
   */
  const effectiveCredentials = async (
    target: { id: string | undefined; credentials: KimiCodeCredentials | undefined },
  ): Promise<KimiCodeCredentials | undefined> => {
    if (accountPool === undefined) return target.credentials
    if (target.id === undefined) return target.credentials
    try {
      return await accountPool.getFreshCredential(target.id, fetchFn)
    } catch {
      // Routed status must still render the account list and the stored
      // identity; the request the credential was for reports the real reason.
      return target.credentials
    }
  }

  // One per registration: a background refresh belongs to the line this route
  // serves, and the flag it reports must not leak between instances.
  const quotaRefresh = new QuotaRefresh()

  return ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = url.pathname.replace(/^\/kimi-code\/api\/?/, '')
      const method = request.method ?? 'GET'

      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          const poolActive = await activeAccount()
          const cached = getCachedQuotaFor(poolActive.id ?? null)
          // A failed refresh must not fail the status call, but it must not
          // vanish either: the reason travels with the status so the card can
          // show why the quota is missing instead of an empty panel. A snapshot
          // that exists answers now and refreshes behind it; only a missing one
          // is worth waiting for, because the card has nothing to render without
          // it.
          if (poolActive.credentials !== undefined
            && (cached === null || Date.now() - (cached.fetchedAt || 0) > QUOTA_CACHE_TTL_MS)) {
            const refresh = async (): Promise<unknown> => {
              const credentials = await effectiveCredentials(poolActive)
              return fetchAccountQuota(store, {
                fetchFn,
                ...(accountPool === undefined
                  ? {}
                  : {
                      credentials,
                      accountId: poolActive.id,
                      renewFn: renewFor(poolActive.id),
                      onAccount: learnFor(poolActive.id),
                    }),
              })
            }
            if (cached === null) await quotaRefresh.run(refresh)
            else quotaRefresh.start(refresh)
          }
          let value = await readStatus(url.searchParams.get('sessionId') ?? undefined)
          // A row can be named the moment the profile answers, and neither the
          // quota cache nor a failing usage call may gate that: ask once, then
          // re-read so the answer carries the name instead of the placeholder.
          if (await probeName(poolActive, value.accounts ?? [])) {
            value = await readStatus(url.searchParams.get('sessionId') ?? undefined)
          }
          return sendJson(response, 200, {
            ok: true,
            value: {
              ...value,
              quotaError: quotaRefresh.lastError(),
              quotaRefreshing: quotaRefresh.refreshing,
            },
          })
        }

        if (path === 'login') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const requested = isRegion(body.region) ? body.region : undefined
          // A re-authorization names the row it belongs to, so a browser that is
          // signed in to a different account cannot silently replace it. The
          // refusal is decided before anything is stored and reported through
          // the login flow the card already polls.
          const expectAccountId = typeof body.accountId === 'string' ? body.accountId : undefined
          const accept = accountPool === undefined || expectAccountId === undefined
            ? undefined
            : await signInGuard(accountPool, expectAccountId)
          const value = await beginWebLogin(store, {
            fetchFn,
            region: requested,
            openBrowser: options.openBrowser,
            ...(accept === undefined ? {} : { accept }),
            // The token pair names an id and, at best, an address; the name
            // the account goes by is served by `/me`. Read it once here so the
            // pool titles the new row immediately, instead of `账号 N` until
            // the first quota refresh happens to correct it.
            enrich: async (credentials) => {
              const profile = await fetchProfile(store, { fetchFn, credentials }).catch(() => null)
              return profile === null ? credentials : credentialsWithProfile(credentials, profile)
            },
            // 显式注入了就用注入的那一份；没注入就是 undefined，oauth.ts 那边
            // 「注入的 ?? 平台默认」取到的还是平台默认——与改动之前逐字一样。
            ...(accountPool === undefined ? {} : { onSave: (credentials) => accountPool.addAccount(credentials) }),
          })
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: getWebLoginStatus() })
        }

        if (path === 'login/cancel') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          resetWebLogin()
          return sendJson(response, 200, { ok: true, value: getWebLoginStatus() })
        }

        if (path === 'login/api-key') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          // The body carries a secret, so it is read here and nowhere else: the
          // key lives in this handler's locals until it is verified and stored,
          // and it never appears in an answer or a log line.
          const body = await readRequestJson(request)
          let apiKey: string
          try {
            apiKey = normalizeKimiCodeApiKey(body.apiKey)
          } catch (error) {
            if (error instanceof KimiCodeApiKeyError) return sendJson(response, error.status, { ok: false, error: error.message })
            throw error
          }
          // Replacing a revoked key names its row, so the account keeps its alias
          // and its place in the rotation. Only an API-key row can be replaced
          // this way: a device-code account is restored by signing in again.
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
          // A key names nobody; `/me` may, and it also names the plan. Read once
          // so the row is titled at once — a refusal here costs only the name.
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
          // The replaced key's readings and catalog belong to a credential that
          // is gone; a new account has none yet either way.
          clearCachedQuota()
          clearCachedCatalog()
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }

        if (path === 'connection/test') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const poolActive = await activeAccount()
          if (poolActive.credentials === undefined) return sendJson(response, 400, { ok: false, error: 'Not signed in.' })
          const { account, latencyMs } = await testConnection(store, {
            fetchFn,
            ...(accountPool === undefined
              ? {}
              : {
                  credentials: await effectiveCredentials(poolActive),
                  accountId: poolActive.id,
                  renewFn: renewFor(poolActive.id),
                  onAccount: learnFor(poolActive.id),
                }),
          })
          // A reachable service with no usable account still means the request
          // did not authenticate, so the verdict is "not connected".
          return sendJson(response, 200, {
            ok: true,
            value: { connected: account !== null, latencyMs, account },
          })
        }

        if (path === 'quota') {
          if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
          if (method === 'POST' && !isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          const quotaActive = await activeAccount()
          if (quotaActive.credentials === undefined) {
            return sendJson(response, 400, { ok: false, error: 'Not signed in to Kimi Code.' })
          }
          // An explicit refresh must report the real outcome: swallowing the
          // failure produced a 200 that looked like success while the panel
          // stayed empty, which is exactly the wrong thing to show a user who
          // just pressed the button.
          try {
            const quota = await fetchAccountQuota(store, {
              fetchFn,
              force: true,
              ...(accountPool === undefined
                ? {}
                : {
                    credentials: await effectiveCredentials(quotaActive),
                    accountId: quotaActive.id,
                    renewFn: renewFor(quotaActive.id),
                    onAccount: learnFor(quotaActive.id),
                  }),
            })
            if (quota === null) {
              return sendJson(response, 502, { ok: false, error: 'Kimi Code returned no usage data. The subscription may not include the coding quota.' })
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return sendJson(response, 502, { ok: false, error: message })
          }
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value: { ...value, quotaError: null } })
        }

        if (path === 'models' || path === 'settings') {
          if (method === 'GET') {
            const value = await readStatus()
            return sendJson(response, 200, { ok: true, value })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const patch: Parameters<KimiCodePreferenceStore['update']>[0] = {}
          if (typeof body.enabled === 'boolean') {
            patch.enabled = body.enabled
          }
          if (Array.isArray(body.enabledModelIds)) {
            patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
          }
          if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
            const overrides: ContextWindowOverridePatch = {}
            for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
              // `null` is the card's "restore the catalog default": it has to
              // survive normalization so the store can delete the key.
              if (raw === null) overrides[key] = null
              else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
            }
            patch.contextWindowOverrides = overrides
          }
          if (body.defaultReasoningEffort !== undefined) {
            const effort = body.defaultReasoningEffort
            if (effort === null || isKimiCodeEffort(effort)) {
              patch.defaultReasoningEffort = effort
            }
          }
          if (typeof body.autoCompactAfterTasks === 'boolean') {
            patch.autoCompactAfterTasks = body.autoCompactAfterTasks
          }
          if (preferences) await preferences.update(patch)
          else await modelSettings.updateSettings(patch)
          if (patch.enabledModelIds !== undefined || patch.enabled !== undefined) ctx.emit?.('llm/adapters-updated')
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'catalog/refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          clearCachedCatalog()
          // The catalog is per account: refreshing it must ask the active
          // account's region and token, not the single-credential file's.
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
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'accounts') {
          if (method === 'GET') {
            const data = accountPool === undefined ? null : await accountPool.read().catch(() => null)
            const accounts = accountPool === undefined ? [] : await accountPool.listAccounts().catch(() => [])
            return sendJson(response, 200, { ok: true, value: {
              accounts,
              ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
              rotationStrategy: data?.rotationStrategy ?? 'sequential',
            } })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          if (accountPool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
          const body = await readRequestJson(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          if (action === 'set-primary' && accountId !== undefined) {
            await accountPool.setPrimary(accountId)
          } else if (action === 'set-alias' && accountId !== undefined && typeof body.alias === 'string') {
            await accountPool.setAlias(accountId, body.alias)
          } else if (action === 'delete' && accountId !== undefined) {
            await accountPool.deleteAccount(accountId)
          } else if (action === 'clear-cooldown' && accountId !== undefined) {
            await accountPool.clearCooldown(accountId)
          } else if (action === 'strategy'
            && (body.strategy === 'sequential' || body.strategy === 'round-robin' || body.strategy === 'sticky')) {
            await accountPool.setStrategy(body.strategy)
          } else if (action === 'relogin' && accountId !== undefined) {
            // Re-signing in is what restores an account whose refresh token was
            // rejected, so the marker is cleared and nothing is deleted.
            await accountPool.clearAuthFailed(accountId)
          }
          // The quota and catalog belong to the account that just changed.
          clearCachedQuota()
          clearCachedCatalog()
          const value = await readStatus()
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'logout') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          resetWebLogin()
          if (accountPool === undefined) {
            await store.delete()
          } else {
            // Without an explicit account, the one that would serve the next
            // request goes and the pool promotes another; that is what the
            // card's single sign-out button means once a pool exists.
            const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
            const data = await accountPool.read().catch(() => null)
            const target = typeof body.accountId === 'string'
              ? body.accountId
              : (data?.activeAccountId
                ?? data?.accounts.find((account) => account.isPrimary)?.id
                ?? data?.accounts[0]?.id)
            if (target === undefined) await store.delete()
            else await accountPool.deleteAccount(target)
          }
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

export { PROVIDER_ID, PROVIDER_NAME }
