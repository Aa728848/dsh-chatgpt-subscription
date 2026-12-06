
import { createHash } from 'node:crypto'
import {
  ANTHROPIC_INTERLEAVED_THINKING_BETA,
  ANTHROPIC_VERSION,
  DEFAULT_DEVICE_INTERVAL_SECONDS,
  MESSAGES_PATH,
  agentBaseUrl,
  messagesUrl,
  quotaAttributionEnabled,
  quotaHostCandidates,
  tokenPlanRemainsUrl,
  TOKEN_PLAN_REMAINS_PATH,
  MINIMAX_CODE_BUILD_ENV,
  MINIMAX_AGENT_USER_AGENT,
  USER_AGENT,
  redactToken,
} from './types.ts'
import {
  MinimaxCodeCredentialStore,
  type MinimaxCodeCredentials,
} from './token-store.ts'
import { accountFromCredentials, ensureAccessToken, MinimaxCodeUnauthorizedError } from './oauth.ts'
import { MINIMAX_CODE_MODELS, minimaxCodeModelIds } from './model-catalog.ts'
import type {
  MinimaxCodeAccount,
  MinimaxCodeQuota,
  MinimaxCodeQuotaWindow,
  MinimaxCodeRegion,
} from '../../../shared/minimax-code-contracts.ts'

/** Timeout for the connection probe and any other one-shot call. */
const PROBE_TIMEOUT_MS = 30_000

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * Messages headers: bearer is the only credential. The token never appears in logs or errors;
 * session headers are sent only when a session exists.
 */
export function modelRequestHeaders(
  accessToken: string,
  context?: { sessionId?: string; agentId?: string; timezoneOffsetSec?: number },
): Record<string, string> {
  return {
    // REQUIRED. Measured: x-api-key answers 401 {"code":401,"message":"token is required"}.
    authorization: 'Bearer ' + accessToken,
    'anthropic-version': ANTHROPIC_VERSION,
    // The interleaved-thinking beta authorizes the signed thinking blocks this
    // route replays and the channel the service streams reasoning back in. The
    // official agent sends it on every Messages request.
    'anthropic-beta': ANTHROPIC_INTERLEAVED_THINKING_BETA,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    // The model request speaks with the protocol's own identifier; the
    // first-party surfaces further down keep USER_AGENT, the plugin's own
    // honest product token.
    'user-agent': MINIMAX_AGENT_USER_AGENT,
    ...(context?.sessionId
      ? {
          'x-mavis-session-id': context.sessionId,
          'x-mavis-agent-id': context.agentId || 'main',
          'x-mavis-timezone-offset': String(
            context.timezoneOffsetSec ?? new Date().getTimezoneOffset() * -60,
          ),
        }
      : {}),
  }
}

/** Headers for a non-streaming call (the probe). */
export function probeRequestHeaders(accessToken: string): Record<string, string> {
  return { ...modelRequestHeaders(accessToken), accept: 'application/json' }
}

/** One parsed Anthropic `usage` object. */
export interface MinimaxUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Read the four token counters the Messages response reports. */
export function parseAnthropicUsage(payload: unknown): MinimaxUsage | null {
  const usage = asRecord(asRecord(payload)?.usage)
  if (usage === undefined) return null
  return {
    inputTokens: numberOr(usage.input_tokens, 0),
    outputTokens: numberOr(usage.output_tokens, 0),
    cacheReadTokens: numberOr(usage.cache_read_input_tokens, 0),
    cacheWriteTokens: numberOr(usage.cache_creation_input_tokens, 0),
  }
}

/** Short, single-line excerpt of one error body, safe to show a user. */
export function summarizeFailureBody(raw: string): string {
  const text = raw.replace(/[\r\n\t]+/g, ' ').trim()
  if (text === '') return ''
  try {
    const parsed: unknown = JSON.parse(text)
    const record = asRecord(parsed)
    if (record !== undefined) {
      const message = record.message ?? record.error_description ?? record.errorReason ?? record.error
      if (typeof message === 'string') return message.slice(0, 400)
      const nested = asRecord(record.error)
      const nestedMessage = nested?.message
      if (typeof nestedMessage === 'string') return nestedMessage.slice(0, 400)
      // Read the platform envelope's own sentence from `base_resp.status_msg`;
      // without it the raw JSON hides the reason and defeats quota classification.
      const baseResp = asRecord(record.base_resp)?.status_msg
      if (typeof baseResp === 'string') return baseResp.slice(0, 400)
    }
  } catch {
  }
  return text.slice(0, 400)
}

export interface MinimaxProbeResult {
  ok: boolean
  /** Model the probe used, when it reached the service. */
  model?: string
  /** Failure sentence, already safe to render. */
  error?: string
  latencyMs: number
  account?: MinimaxCodeAccount | null
  usage?: MinimaxUsage
}

/**
 * Probe with the measured M3 model, which every account is entitled to.
 */
export const PROBE_MODEL = 'MiniMax-M3'

/**
 * Probe the real Messages endpoint with a tiny request; a 200 here is what "signed in" means.
 */
export async function testConnection(
  store: MinimaxCodeCredentialStore,
  options: { fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<MinimaxProbeResult> {
  const fetchFn = options.fetchFn ?? fetch
  const startedAt = Date.now()
  let credentials: MinimaxCodeCredentials
  try {
    credentials = await ensureAccessToken(store, { fetchFn, signal: options.signal })
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  const url = messagesUrl(credentials.region)
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: probeRequestHeaders(credentials.accessToken),
      body: JSON.stringify({
        model: PROBE_MODEL,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: withTimeout(options.signal, PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt
    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      const detail = summarizeFailureBody(raw)
      return {
        ok: false,
        model: PROBE_MODEL,
        latencyMs,
        error: 'MiniMax Code answered HTTP ' + response.status
          + (detail === '' ? '.' : ': ' + detail),
      }
    }
    const payload: unknown = await response.json().catch(() => undefined)
    return {
      ok: true,
      model: PROBE_MODEL,
      latencyMs,
      account: accountFromCredentials(credentials),
      ...(parseAnthropicUsage(payload) === null ? {} : { usage: parseAnthropicUsage(payload) as MinimaxUsage }),
    }
  } catch (error) {
    return {
      ok: false,
      model: PROBE_MODEL,
      latencyMs: Date.now() - startedAt,
      error: 'MiniMax Code could not be reached: ' + (error instanceof Error ? error.message : String(error)),
    }
  }
}

/**
 * Non-streaming Messages call sharing the same headers and URL builder as the streaming path.
 */
export async function createMessage(
  store: MinimaxCodeCredentialStore,
  request: { model: string; maxTokens: number; prompt: string },
  options: { fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; status: number; payload?: unknown; error?: string; latencyMs: number }> {
  const fetchFn = options.fetchFn ?? fetch
  const startedAt = Date.now()
  let credentials: MinimaxCodeCredentials
  try {
    credentials = await ensureAccessToken(store, { fetchFn, signal: options.signal })
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  try {
    const response = await fetchFn(messagesUrl(credentials.region), {
      method: 'POST',
      headers: probeRequestHeaders(credentials.accessToken),
      body: JSON.stringify({
        model: request.model,
        max_tokens: request.maxTokens,
        messages: [{ role: 'user', content: request.prompt }],
      }),
      signal: withTimeout(options.signal, PROBE_TIMEOUT_MS),
    })
    const payload: unknown = await response.json().catch(() => undefined)
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - startedAt,
      ...(payload === undefined ? {} : { payload }),
      ...(response.ok ? {} : { error: summarizeFailureBody(JSON.stringify(payload ?? '')) }),
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Usage-read headers: JSON response, same bearer, not the streaming Messages headers.
 */
export function quotaRequestHeaders(
  accessToken: string,
  pathWithSearch: string,
  requestTime: number = Date.now(),
): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + accessToken,
    accept: 'application/json',
    'user-agent': USER_AGENT,
  }
  // First-party attribution is off by default; opt in only after accepting the identity trade.
  if (quotaAttributionEnabled()) {
    const second = Math.floor(requestTime / 1_000)
    const md5 = (value: string): string => createHash('md5').update(value).digest('hex')
    headers['content-type'] = 'application/json'
    headers['user-agent'] = 'MiniMaxCode'
    headers.yy = md5(encodeURIComponent(pathWithSearch) + '_{}' + md5(String(requestTime)) + 'ooui')
    headers['x-timestamp'] = String(second)
    headers['x-signature'] = md5(String(second) + FIRST_PARTY_ATTRIBUTION_SECRET)
  }
  return headers
}

/**
 * First-party signature literal used only when attribution is explicitly enabled;
 * changing it requires a coordinated server rollout.
 */
const FIRST_PARTY_ATTRIBUTION_SECRET = 'I*7Cf%WZ#S&%1RlZJ&C2'

/** How long a successful usage snapshot is reused. */
const QUOTA_CACHE_MS = 60_000
/**
 * Failed usage reads are cached longer than successes, so a wrong host is not probed on every card poll.
 */
const QUOTA_FAILURE_CACHE_MS = 10 * 60_000
/** Local timeout for one usage read. */
const QUOTA_TIMEOUT_MS = 8_000

/**
 * The host that last answered; remembered and probed first.
 */
/**
 * Why quota is absent: credential-not-accepted, unreachable, token-expired or stale.
 * token-expired means the access token aged out, not that the user signed out.
 */
export type MinimaxCodeQuotaUnavailable = 'credential-not-accepted' | 'unreachable' | 'token-expired' | 'stale'

let quotaHostInForce: string | null = null

/**
 * Cached usage read plus the account it belongs to; a failed read keeps the last good value.
 * No account id is used only for the single-credential path.
 */
interface QuotaSnapshotEntry {
  accountId: string | undefined
  at: number
  value: MinimaxCodeQuota | null
  reason: MinimaxCodeQuotaUnavailable | null
}

/**
 * Bound on remembered account snapshots; evict the oldest write.
 */
const QUOTA_SNAPSHOT_ACCOUNT_LIMIT = 20

/**
 * Newest usage read across accounts, used by page-level queries.
 */
let quotaSnapshot: QuotaSnapshotEntry | null = null
/** Per-account snapshots, so an account is never shown the numbers read for another. */
const quotaByAccount = new Map<string, QuotaSnapshotEntry>()

/** How long a refused credential is remembered before asking again. */
const QUOTA_REJECTED_CACHE_MS = 30 * 60_000

/** Forget the cached usage snapshot (a sign-out, a sign-in, a test). */
export function clearCachedQuota(): void {
  quotaSnapshot = null
  quotaByAccount.clear()
  quotaHostInForce = null
}

/** The last usage snapshot without touching the network. */
export function getCachedQuota(): MinimaxCodeQuota | null {
  return quotaSnapshot?.value ?? null
}

/**
 * Cached snapshot only when it belongs to this account; never touches the network.
 */
export function getCachedQuotaFor(accountId?: string | null): MinimaxCodeQuota | null {
  if (accountId === undefined || accountId === null || accountId === '') return getCachedQuota()
  return quotaByAccount.get(accountId)?.value ?? null
}

/** The entry a read for this account should consult, when there is one. */
function quotaEntryFor(accountId: string | undefined): QuotaSnapshotEntry | null {
  if (accountId === undefined || accountId === '') return quotaSnapshot
  return quotaByAccount.get(accountId) ?? null
}

/**
 * Remember a read against its account; reinserting moves it to newest for eviction.
 */
function rememberQuotaSnapshot(entry: QuotaSnapshotEntry): void {
  quotaSnapshot = entry
  const accountId = entry.accountId
  if (accountId === undefined || accountId === '') return
  quotaByAccount.delete(accountId)
  quotaByAccount.set(accountId, entry)
  while (quotaByAccount.size > QUOTA_SNAPSHOT_ACCOUNT_LIMIT) {
    const oldest = quotaByAccount.keys().next().value
    if (oldest === undefined) break
    quotaByAccount.delete(oldest)
  }
}

/** Why the last read produced no snapshot, or null when it produced one. */
export function getQuotaUnavailable(): MinimaxCodeQuotaUnavailable | null {
  return quotaSnapshot?.reason ?? null
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Disambiguate usage counts that older responses report as remaining and newer ones as consumed.
 * The explicit percentage selects the reading; disagreement yields undefined rather than inventing a number.
 */
export function resolveQuotaCounts(
  reportedCount: number,
  total: number,
  remainingPercent: number | undefined,
): { used: number; remaining: number; total: number } | undefined {
  if (!Number.isFinite(reportedCount) || !Number.isFinite(total) || total <= 0
    || reportedCount < 0 || reportedCount > total) {
    return undefined
  }
  let remaining = reportedCount
  if (remainingPercent !== undefined && Number.isFinite(remainingPercent)) {
    const asRemaining = (reportedCount / total) * 100
    const asUsed = ((total - reportedCount) / total) * 100
    const closest = Math.min(Math.abs(asRemaining - remainingPercent), Math.abs(asUsed - remainingPercent))
    if (closest > 1) return undefined
    if (Math.abs(asUsed - remainingPercent) < Math.abs(asRemaining - remainingPercent)) {
      remaining = total - reportedCount
    }
  }
  return { used: total - remaining, remaining, total }
}

/** The display multiplier the weekly window carries and the chat window does not. */
function quotaBoostFactor(permille: unknown): number {
  return typeof permille === 'number' && Number.isFinite(permille) && permille > 0 ? permille / 1000 : 1
}

function quotaWindow(input: {
  key: MinimaxCodeQuotaWindow['key']
  reportedCount: number
  total: number
  percent: number | undefined
  resetsAtMs: number | undefined
  boost: number
  unlimited: boolean
}): MinimaxCodeQuotaWindow {
  const resets = input.resetsAtMs === undefined ? {} : { resetsAtMs: input.resetsAtMs }
  if (input.unlimited) return { key: input.key, remainingPercent: null, unlimited: true, ...resets }
  // The service caps a boosted weekly window above 100%, so the ceiling here is
  // 200 rather than 100; clamping at 100 would understate a boosted plan.
  const remainingPercent = input.percent === undefined
    ? (input.total > 0 ? Math.min(200, (input.reportedCount / input.total) * 100 * input.boost) : null)
    : Math.min(200, input.percent * input.boost)
  const counts = resolveQuotaCounts(input.reportedCount, input.total, input.percent)
  return {
    key: input.key,
    remainingPercent,
    ...(counts === undefined ? {} : { used: counts.used, total: counts.total }),
    ...(remainingPercent === null ? {} : { usedPercent: Math.max(0, 100 - remainingPercent) }),
    ...resets,
  }
}

/**
 * Map a usage document to the card shape; null when nothing usable is present.
 */
export function parseTokenPlanQuota(payload: unknown, now: number = Date.now()): MinimaxCodeQuota | null {
  const rows = asRecord(payload)?.model_remains
  if (!Array.isArray(rows)) return null
  const entries: Array<{ name: string; windows: MinimaxCodeQuotaWindow[] }> = []
  for (const raw of rows) {
    const row = asRecord(raw)
    if (row === undefined) continue
    const name = typeof row.model_name === 'string' && row.model_name !== '' ? row.model_name : 'quota'
    const intervalTotal = numberOr(row.current_interval_total_count, 0)
    const weeklyTotal = numberOr(row.current_weekly_total_count, 0)
    const intervalStatus = numberOr(row.current_interval_status, 0)
    const weeklyStatus = numberOr(row.current_weekly_status, 0)
    // Status 3 means unlimited only when a real quota bucket exists; zero totals mean no bucket in this plan.
    if (intervalTotal === 0 && weeklyTotal === 0 && intervalStatus === 3 && weeklyStatus === 3) continue
    entries.push({
      name,
      windows: [
        quotaWindow({
          key: 'interval',
          reportedCount: numberOr(row.current_interval_usage_count, 0),
          total: intervalTotal,
          percent: optionalNumber(row.current_interval_remaining_percent),
          resetsAtMs: optionalNumber(row.end_time),
          boost: 1,
          unlimited: intervalStatus === 3,
        }),
        quotaWindow({
          key: 'weekly',
          reportedCount: numberOr(row.current_weekly_usage_count, 0),
          total: weeklyTotal,
          percent: optionalNumber(row.current_weekly_remaining_percent),
          resetsAtMs: optionalNumber(row.weekly_end_time),
          boost: quotaBoostFactor(row.weekly_boost_permille),
          unlimited: weeklyStatus === 3,
        }),
      ],
    })
  }
  if (entries.length === 0) return null
  // The endpoint currently reports one `general` row. No video bucket exists here, so video spend cannot be inferred.
  const primary = entries.find((entry) => entry.name === 'general') ?? entries[0]!
  const head = primary.windows[0]!
  return {
    label: 'Token Plan',
    ...(head.usedPercent === undefined ? {} : { usedPercent: head.usedPercent }),
    ...(head.resetsAtMs === undefined ? {} : { resetsAtMs: head.resetsAtMs }),
    windows: primary.windows,
    fetchedAtMs: now,
  }
}

/**
 * Read the Token Plan snapshot, trying candidate hosts and remembering the winner;
 * any failure yields null so quota can never break the connection card.
 */
export async function fetchTokenPlanQuota(
  credentials: MinimaxCodeCredentials,
  options: {
    fetchFn?: typeof fetch
    signal?: AbortSignal
    force?: boolean
    /**
     * Pooled account this read belongs to; tokens rotate and cannot identify it.
     */
    accountId?: string
    /**
     * Renew the credential for the caller to retry once; null means still expired, not signed out.
     */
    renewCredential?: () => Promise<MinimaxCodeCredentials | null>
    /**
     * Whether the presented credential has already been replaced; a late 401 is then not an account verdict.
     */
    isCredentialStale?: () => Promise<boolean>
  } = {},
): Promise<MinimaxCodeQuota | null> {
  const fetchFn = options.fetchFn ?? fetch
  const now = Date.now()
  // Consult the cache per account so one row never shows another account numbers.
  const cached = quotaEntryFor(options.accountId)
  if (options.force !== true && cached !== null) {
    // Do not retry a refused credential on the success cadence; retry token expiry promptly.
    const ttl = cached.reason === 'credential-not-accepted'
      ? QUOTA_REJECTED_CACHE_MS
      : cached.reason === 'token-expired' && cached.value === null
        ? QUOTA_FAILURE_CACHE_MS
        : cached.value === null ? QUOTA_FAILURE_CACHE_MS : QUOTA_CACHE_MS
    if (now - cached.at < ttl) return cached.value
  }
  const candidates = quotaHostCandidates(credentials.region)
  const ordered = quotaHostInForce === null
    ? candidates
    : [quotaHostInForce, ...candidates.filter((host) => host !== quotaHostInForce)]
  let value: MinimaxCodeQuota | null = null
  let reason: MinimaxCodeQuotaUnavailable | null = null
  // Set when a candidate refused the BEARER rather than the host. That verdict is
  // about the credential and is identical on every candidate, so it must not be
  // answered by walking the rest of the list.
  let authRefused = false
  for (const host of ordered) {
    try {
      const remainsPath = TOKEN_PLAN_REMAINS_PATH
      const response = await fetchFn(tokenPlanRemainsUrl(host), {
        method: 'GET',
        headers: quotaRequestHeaders(credentials.accessToken, remainsPath),
        signal: withTimeout(options.signal, QUOTA_TIMEOUT_MS),
      })
      // 401/403 means the access token aged out, not a wrong host; renew once and retry.
      if (response.status === 401 || response.status === 403) {
        // A late 401 for a credential already rotated away means "no numbers", not "sign in again".
        if ((await options.isCredentialStale?.()) === true) return null
        authRefused = true
        break
      }
      if (!response.ok) continue
      const payload: unknown = await response.json().catch(() => undefined)
      // Platform refusals arrive as HTTP 200 with a `base_resp` verdict, so check it before treating the call as success.
      const base = asRecord(asRecord(payload)?.base_resp)
      if (numberOr(base?.status_code, 0) !== 0) {
        reason = 'credential-not-accepted'
        break
      }
      const parsed = parseTokenPlanQuota(payload)
      if (parsed === null) continue
      quotaHostInForce = host
      value = parsed
      reason = null
      break
    } catch {
    }
  }

  // The one thing a refused bearer earns is a fresh token and a second attempt.
  // `renewQuotaCredential` is injected rather than called directly so this
  // function keeps its signature for the sibling quota tests.
  if (value === null && authRefused && options.renewCredential !== undefined) {
    const renewed = await options.renewCredential().catch(() => null)
    if (renewed !== null && renewed.accessToken !== credentials.accessToken) {
      return fetchTokenPlanQuota(renewed, { ...options, force: true })
    }
  }

  if (value === null && reason === null) reason = authRefused ? 'token-expired' : 'unreachable'
  if (value === null) {
    // Keep the last good snapshot for this account and mark it stale rather than making the quota box vanish.
    const previous = quotaEntryFor(options.accountId)
    if (previous !== null && previous.value !== null) {
      value = previous.value
      reason = 'stale'
    }
  }
  rememberQuotaSnapshot({ accountId: options.accountId, at: Date.now(), value, reason })
  return value
}

/**
 * List shipped model ids; exposed as a function so callers cannot mistake the catalog for live data.
 */
export function listModelIds(): string[] {
  return minimaxCodeModelIds()
}

/** The catalog entry count, for a status line that reports what is shipped. */
export function catalogSize(): number {
  return MINIMAX_CODE_MODELS.length
}

/**
 * Report a stored credential as signed in even if its token expired; refresh repairs it.
 */
export function describeCredentials(credentials: MinimaxCodeCredentials | null): MinimaxCodeAccount | null {
  return credentials === null ? null : accountFromCredentials(credentials)
}

export { MinimaxCodeUnauthorizedError, agentBaseUrl, MESSAGES_PATH, DEFAULT_DEVICE_INTERVAL_SECONDS, MINIMAX_CODE_BUILD_ENV, redactToken }
export type { MinimaxCodeRegion }
