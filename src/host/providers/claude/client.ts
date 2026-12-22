
import { asRecord, isRecord } from '../../common/json-utils.ts'
import { createHash } from 'node:crypto'
import {
  ANTHROPIC_VERSION,
  API_BASE,
  CATALOG_CACHE_TTL_MS,
  DISCOVERY_TIMEOUT_MS,
  ERROR_CODE_CLIENT_VERSION_TOO_OLD,
  ERROR_TYPE,
  INLINE_TOOLS_BETA,
  MESSAGES_PATH,
  MODELS_DISCOVERY_TIMEOUT_MS,
  MODELS_PATH,
  QUOTA_CACHE_TTL_MS,
  QUOTA_FULL_REFRESH_MS,
  USAGE_PATH,
  claudeCliVersion,
  isClaudeErrorType,
  type ClaudeCacheTtl,
  type ClaudeErrorType,
} from './types.ts'
import {
  CLAUDE_CODE_BETA_CACHE_KEEPALIVE,
  CLAUDE_CODE_BETA_CLEAR_AT,
  CLAUDE_CODE_BETA_FAST_MODE,
  CLAUDE_CODE_STAINLESS_HEADERS,
  buildClaudeCodeSystemBlocks,
  claudeCodeFirstPartyBetas,
  claudeCodeFirstPartyHeaders,
  claudeCodeMetadataUserId,
  claudeCodeSessionUuid,
  mergeClaudeCodeBetas,
  ClaudeCodeFirstPartyTracker,
  type ClaudeCodeFirstPartyContext,
} from '../_claude-shared/claude-code-first-party.ts'
import { FALLBACK_MODELS, resolveClaudeModel, type ClaudeModelEntry } from './model-catalog.ts'
import { ClaudeCodeVersionResolver, type ClaudeCodeVersionSelection } from '../_claude-shared/claude-code-version.ts'
import { signClaudeCodeRequest } from '../_claude-shared/claude-code-cch.ts'
import type { ClaudeCredentials } from './token-store.ts'

/**
 * Parsers are defensive by construction: wire payloads and several harness
 * generations mean an unexpected shape degrades to "not stated", never throws.
 */

/** A non-blank string, or undefined. Numeric values are NOT coerced here. */
function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** A finite number, or undefined. Numeric strings are accepted for header values. */
function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return signal === undefined ? AbortSignal.timeout(ms) : AbortSignal.any([signal, AbortSignal.timeout(ms)])
}

/** Cache key for one credential: the tail of the token, never the whole thing. */
function accountKeyFor(credentials: Pick<ClaudeCredentials, 'accessToken'>): string {
  return credentials.accessToken.slice(-8)
}

/** Epoch ms added to a monotonic-ish clock read; kept in one place for tests. */
function now(): number {
  return Date.now()
}

/** A flat, lower-cased header map, ready for `fetch`. */
export type ClaudeRequestHeaders = Record<string, string>

/**
 * `cli` is the Messages-API identity; the usage endpoint reports the Claude Code
 * product identity instead. Both are captured, not interchangeable.
 */
export type ClaudeUserAgentKind = 'cli' | 'code'

/** Options for {@link buildClaudeHeaders}. */
export interface ClaudeHeaderOptions {
  /** Exact model id; the first-party helper applies the captured Haiku beta order. */
  model?: string
  /**
   * Prompt-cache tier this request's body writes. `1h` adds the beta that
   * licenses it, so the header and the body cannot disagree.
   */
  cacheTtl?: ClaudeCacheTtl
  /**
   * Whether this request's body states a mid-conversation tool change; adds the
   * beta that licenses `tool_addition` / `tool_removal` blocks. Without it those
   * blocks are an unknown content type.
   */
  toolChanges?: boolean
  /** Whether the body carries clear_at messages; licenses them on Haiku, deduped on non-Haiku. */
  clearAt?: boolean
  /** HTTP method. `content-type` is emitted unless this is a GET. */
  method?: 'GET' | 'POST' | string
  /** Which product identity to report. Defaults to the Messages-API one. */
  userAgent?: ClaudeUserAgentKind
  /** Shared version selected for this request; defaults to the legacy accessor for auxiliary surfaces. */
  version?: string
  /** First-party Messages context. Auxiliary catalog/quota calls leave this absent. */
  firstParty?: ClaudeCodeFirstPartyContext
  /** Remembered refusal removes thinking-token-count before the request is sent. */
  thinkingTokenCount?: boolean
  /** Explicit subscription opt-in; meaningful only on a first-party 1h request. */
  cacheKeepalive?: boolean
  /** Runtime-corrected fast-mode wire requirement. */
  fastMode?: 'ga' | 'beta' | null
  /** Extra headers. `x-api-key` is stripped from the result regardless. */
  extra?: Record<string, string>
}

/** One request's beta set in capture order; a stable order makes reordering visible in fixtures. */
export function claudeBetas(options: Pick<ClaudeHeaderOptions, 'model' | 'cacheTtl' | 'toolChanges' | 'clearAt' | 'thinkingTokenCount' | 'cacheKeepalive' | 'fastMode'> = {}): string[] {
  const base = claudeCodeFirstPartyBetas({
    auth: 'oauth',
    ...(options.model === undefined ? {} : { model: options.model }),
    cacheTtl: options.cacheTtl ?? '5m',
    thinkingTokenCount: options.thinkingTokenCount !== false,
  })
  return mergeClaudeCodeBetas(base, [
    ...(options.clearAt === true ? [CLAUDE_CODE_BETA_CLEAR_AT] : []),
    ...(options.toolChanges === true ? [INLINE_TOOLS_BETA] : []),
    ...(options.cacheKeepalive === true && options.cacheTtl === '1h' ? [CLAUDE_CODE_BETA_CACHE_KEEPALIVE] : []),
    ...(options.fastMode === 'beta' ? [CLAUDE_CODE_BETA_FAST_MODE] : []),
  ])
}

/** The `User-Agent` value this line reports for one surface. */
export function claudeUserAgent(kind: ClaudeUserAgentKind = 'cli', version = claudeCliVersion()): string {
  return kind === 'code' ? 'claude-code/' + version : 'claude-cli/' + version + ' (external, cli)'
}

/**
 * Build headers for every surface in this module. `extra` is merged, lower-cased
 * and stripped of x-api-key: this line authenticates only with a bearer token.
 */
export function buildClaudeHeaders(accessToken: string, options: ClaudeHeaderOptions = {}): ClaudeRequestHeaders {
  const method = (options.method ?? 'POST').toUpperCase()
  const headers: ClaudeRequestHeaders = {
    authorization: 'Bearer ' + accessToken,
    'user-agent': claudeUserAgent(options.userAgent ?? 'cli', options.version),
    'x-app': 'cli',
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-beta': claudeBetas(options).join(','),
    ...(options.firstParty === undefined ? {} : {
      accept: 'application/json',
      'anthropic-dangerous-direct-browser-access': 'true',
      ...CLAUDE_CODE_STAINLESS_HEADERS,
      ...claudeCodeFirstPartyHeaders(options.firstParty),
    }),
  }
  // Emitted unless the caller explicitly says GET. The default is the
  // fail-safe direction: a stray content-type on a GET is ignored, while a
  // missing one on a POST is a 400 the caller has to debug.
  if (method !== 'GET') headers['content-type'] = 'application/json'
  return mergeHeaders(headers, options.extra)
}

/**
 * Merge extra headers, lower-casing keys and refusing x-api-key. Sending both
 * authorization and an API key would blur which credential the line used.
 */
function mergeHeaders(base: ClaudeRequestHeaders, extra: Record<string, string> | undefined): ClaudeRequestHeaders {
  const merged: ClaudeRequestHeaders = {}
  const put = (key: string, value: string): void => {
    const normalized = key.trim().toLowerCase()
    if (normalized === 'x-api-key') return
    merged[normalized] = value
  }
  for (const [key, value] of Object.entries(base)) put(key, value)
  for (const [key, value] of Object.entries(extra ?? {})) put(key, value)
  return merged
}

interface CatalogCache {
  at: number
  models: readonly ClaudeModelEntry[]
  key: string
  /**
   * Whether these entries came off the wire or are the shipped table standing
   * in for a failed call. Kept so the settings card can say which it is showing
   * rather than presenting the fallback as the account's entitlement.
   */
  live: boolean
}

let catalogCache: CatalogCache | null = null
const catalogInFlight = new Map<string, Promise<readonly ClaudeModelEntry[]>>()

/** Drop the cached listing, forcing the next load to hit the network. */
export function clearCachedCatalog(): void {
  catalogCache = null
}

/** The listing currently held, or an empty array before the first load. */
export function getCachedCatalog(): readonly ClaudeModelEntry[] {
  return catalogCache?.models ?? []
}

/** Whether the held listing is the shipped table standing in for a failed call. */
export function isCatalogFallback(): boolean {
  return catalogCache !== null && !catalogCache.live
}

/** One listing entry, reduced to the two fields this line reads from it. */
interface ListingEntry {
  id: string
  /** The window the listing stated, or null when it stated none. */
  contextWindow: number | null
}

/**
 * Read one listing entry. The window is accepted under four spellings because
 * the reference snapshot and documented listing disagree on the field name.
 */
function parseListingEntry(value: unknown): ListingEntry | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const id = asString(record.id)
  if (id === undefined) return undefined
  const window = asNumber(record.context_window)
    ?? asNumber(record.contextWindow)
    ?? asNumber(record.max_input_tokens)
    ?? asNumber(record.maxInputTokens)
  return { id, contextWindow: window !== undefined && window > 0 ? window : null }
}

/** Transcribed from official discovery: keep ids containing `claude` or `anthropic` anywhere. */
export function isClaudeModelId(id: string): boolean {
  const lowered = id.toLowerCase()
  return lowered.includes('claude') || lowered.includes('anthropic')
}

/**
 * Fold the live listing onto the frozen table. `contextWindow` is the only field
 * the listing may write; every capability stays catalog-owned.
 */
export function mergeListingIntoCatalog(listing: readonly ListingEntry[]): ClaudeModelEntry[] {
  const merged: ClaudeModelEntry[] = []
  const seen = new Set<string>()
  for (const entry of listing) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    if (!isClaudeModelId(entry.id)) continue
    const base = resolveClaudeModel(entry.id)
    // One written field. Every capability comes from `base` untouched.
    merged.push({ ...base, contextWindow: entry.contextWindow ?? base.contextWindow })
  }
  return merged
}

/** Options for {@link loadCatalog}. */
export interface CatalogLoadOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /** Bypass the cached listing and read the server again. */
  force?: boolean
}

/**
 * Read models the account can call, cached and single-flighted per credential:
 * the harness resolves every model of every provider on each refresh.
 */
export function loadCatalog(
  credentials: ClaudeCredentials,
  options: CatalogLoadOptions = {},
): Promise<readonly ClaudeModelEntry[]> {
  const key = accountKeyFor(credentials)
  if (options.force !== true) {
    const cached = catalogCache
    if (cached !== null && cached.key === key && now() - cached.at < CATALOG_CACHE_TTL_MS) {
      return Promise.resolve(cached.models)
    }
  }
  const pending = catalogInFlight.get(key)
  if (pending !== undefined) return pending

  const run = performCatalogLoad(credentials, options).then(
    (models) => {
      catalogInFlight.delete(key)
      return models
    },
    (error: unknown) => {
      catalogInFlight.delete(key)
      // `performCatalogLoad` absorbs every failure, so reaching this branch
      // means a bug rather than an outage. Still not cached, so the next call
      // retries instead of pinning the process to the fallback table.
      throw error
    },
  )
  catalogInFlight.set(key, run)
  return run
}

async function performCatalogLoad(
  credentials: ClaudeCredentials,
  options: CatalogLoadOptions,
): Promise<readonly ClaudeModelEntry[]> {
  const key = accountKeyFor(credentials)
  // Capture before awaiting: another account may replace the singleton while
  // this request is in flight, but it must not erase THIS account's last success.
  const previous = catalogCache
  const fetchFn = options.fetchFn ?? fetch
  let models: readonly ClaudeModelEntry[]
  let live = false
  try {
    // limit=1000 (the documented maximum): the default page is 20, and this
    // listing is the authority on what the picker offers, so a truncated page
    // silently hid every model after the twentieth.
    const response = await fetchFn(API_BASE + MODELS_PATH + '?limit=1000', {
      method: 'GET',
      headers: buildClaudeHeaders(credentials.accessToken, { method: 'GET' }),
      signal: timeoutSignal(options.signal, MODELS_DISCOVERY_TIMEOUT_MS),
      // A REDIRECT IS A FAILURE, not a hop. The official client's own
      // model-discovery request refuses to follow one, so that the credential
      // cannot be handed to a redirect target; and a listing that answers with
      // a 3xx is not the documented listing either way.
      redirect: 'manual',
    })
    if (response.status >= 300 && response.status < 400) {
      throw new Error('Claude model listing redirected (' + response.status + '); a redirect is treated as a failure.')
    }
    if (!response.ok) throw new Error('Claude model listing failed (' + response.status + ').')
    const payload: unknown = await response.json().catch(() => undefined)
    // Both documented shapes: the paginated envelope and a bare array.
    const data = Array.isArray(payload) ? payload : asRecord(payload)?.data
    if (!Array.isArray(data)) throw new Error('Claude model listing was not in the documented shape.')
    const listing = data.map(parseListingEntry).filter((entry): entry is ListingEntry => entry !== undefined)
    const merged = mergeListingIntoCatalog(listing)
    if (merged.length === 0) {
      // A successful call that names nothing is the empty-catalog gate in
      // disguise; the shipped table is the only answer that keeps the line
      // usable, and it is strictly better than blocking model switching.
      throw new Error('Claude model listing named no models this line understands.')
    }
    models = merged
    live = true
  } catch {
    const lastLive = previous?.key === key && previous.live ? previous.models : undefined
    models = lastLive ?? FALLBACK_MODELS
    live = lastLive !== undefined
  }
  catalogCache = { at: now(), models, key, live }
  return models
}

/**
 * One normalized window. The numeric fields are null together; null means the
 * source did not say, not zero. Percent division happens exactly once.
 */
export interface ClaudeUsageWindow {
  id: string
  label: string
  windowMinutes: number | null
  /** Fraction of the window consumed, 0-1. Percent divided by 100 at this boundary. */
  usedFraction: number | null
  usedPercent: number | null
  remainingPercent: number | null
  resetsAt: string | null
  source: 'usage' | 'headers'
}

export interface ClaudeExtraUsage {
  isEnabled: boolean
  monthlyLimit: number | null
  usedCredits: number | null
  /** Percent of the monthly limit consumed, 0-100 — same unit as the windows. */
  utilization: number | null
}

export interface ClaudeAccountQuota {
  windows: ClaudeUsageWindow[]
  extraUsage: ClaudeExtraUsage | null
  /** Epoch ms of the last FULL usage read; decides whether headers alone may answer. */
  fetchedAt: number | null
  observedAt: number
  status: string | null
  representativeClaim: string | null
}

/** Window descriptors for the payload's own keys, in card order: shortest first. */
const PAYLOAD_WINDOWS: readonly { key: string; label: string; minutes: number | null }[] = [
  { key: 'five_hour', label: '5-hour', minutes: 300 },
  { key: 'seven_day', label: 'Weekly (7 days)', minutes: 10_080 },
  { key: 'seven_day_sonnet', label: 'Weekly (Sonnet)', minutes: 10_080 },
]

/** Build a window from percent-used; divide by 100 here and nowhere downstream. */
function windowFromPercent(
  id: string,
  label: string,
  minutes: number | null,
  utilization: number | undefined,
  resetsAt: string | null,
  source: 'usage' | 'headers',
): ClaudeUsageWindow {
  if (utilization === undefined) {
    return { id, label, windowMinutes: minutes, usedFraction: null, usedPercent: null, remainingPercent: null, resetsAt, source }
  }
  const percent = clamp(utilization, 0, 100)
  return {
    id,
    label,
    windowMinutes: minutes,
    usedFraction: percent / 100,
    usedPercent: percent,
    remainingPercent: 100 - percent,
    resetsAt,
    source,
  }
}

/** The window with the least headroom, or null when no window states one. */
export function tightestQuotaWindow(windows: readonly ClaudeUsageWindow[]): ClaudeUsageWindow | null {
  let tightest: ClaudeUsageWindow | null = null
  for (const window of windows) {
    if (window.usedFraction === null) continue
    if (tightest === null || window.usedFraction > (tightest.usedFraction as number)) tightest = window
  }
  return tightest
}

/**
 * Read only known keys. The payload varies by account type and carries churning
 * feature-flag codenames; unknown keys are ignored.
 */
export function parseUsagePayload(payload: unknown): {
  windows: ClaudeUsageWindow[]
  extraUsage: ClaudeExtraUsage | null
} {
  const root = asRecord(payload)
  if (root === undefined) return { windows: [], extraUsage: null }

  const windows: ClaudeUsageWindow[] = []
  for (const descriptor of PAYLOAD_WINDOWS) {
    const record = asRecord(root[descriptor.key])
    if (record === undefined) continue
    const utilization = asNumber(record.utilization)
    const resetsAt = asString(record.resets_at) ?? asString(record.resetsAt) ?? null
    windows.push(windowFromPercent(descriptor.key, descriptor.label, descriptor.minutes, utilization, resetsAt, 'usage'))
  }

  // `limits[]` is secondary and unfixtured: accept only a recognized kind plus a
  // literal `percent`; drop `utilization` because this shape does not state its unit.
  const limits = Array.isArray(root.limits) ? root.limits : []
  const seen = new Set(windows.map((window) => window.id))
  for (const entry of limits) {
    const record = asRecord(entry)
    if (record === undefined) continue
    const kind = asString(record.kind) ?? asString(record.type) ?? asString(record.group)
    if (kind === undefined) continue
    const percent = asNumber(record.percent)
    if (percent === undefined) continue
    const id = kind.toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    const resetsAt = asString(record.resets_at) ?? asString(record.resetsAt) ?? null
    const descriptor = PAYLOAD_WINDOWS.find((candidate) => candidate.key === id)
    windows.push(windowFromPercent(id, descriptor?.label ?? kind, descriptor?.minutes ?? null, percent, resetsAt, 'usage'))
  }

  const extra = asRecord(root.extra_usage)
  const extraUsage: ClaudeExtraUsage | null = extra === undefined ? null : {
    isEnabled: extra.is_enabled === true,
    monthlyLimit: asNumber(extra.monthly_limit) ?? null,
    usedCredits: asNumber(extra.used_credits) ?? null,
    utilization: asNumber(extra.utilization) ?? null,
  }
  return { windows, extraUsage }
}

/** Prefix every unified rate-limit header shares. */
export const QUOTA_HEADER_PREFIX = 'anthropic-ratelimit-unified-'

/**
 * Accept a `Headers` or plain map, case-insensitively. HTTP header names are
 * case-insensitive and both shapes occur in production and tests.
 */
export type ClaudeHeaderSource = Headers | Record<string, string | readonly string[] | undefined>

interface HeaderGetter {
  get(name: string): string | null
}

function hasHeaderGetter(value: unknown): value is HeaderGetter {
  return typeof value === 'object' && value !== null && typeof (value as HeaderGetter).get === 'function'
}

function readHeader(headers: ClaudeHeaderSource, name: string): string | null {
  if (hasHeaderGetter(headers)) {
    const value = headers.get(name)
    return value === null || value.trim() === '' ? null : value.trim()
  }
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue
    if (typeof value === 'string') return value.trim() === '' ? null : value.trim()
    if (Array.isArray(value)) {
      const joined = value.join(', ').trim()
      return joined === '' ? null : joined
    }
  }
  return null
}

/**
 * Epoch-SECONDS sanity ceiling (2100-01-01). A millisecond value would land tens
 * of thousands of years out, so out-of-range resets become "not stated".
 */
const MAX_RESET_EPOCH_SECONDS = 4_102_444_800

/** Convert the headers' epoch-SECONDS reset instant to the ISO form the card uses. */
export function epochSecondsToIso(value: number | undefined): string | null {
  if (value === undefined || value <= 0 || value > MAX_RESET_EPOCH_SECONDS) return null
  const date = new Date(value * 1000)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export interface ClaudeHeaderQuotaWindow {
  id: string
  label: string
  windowMinutes: number | null
  /** The header's own unit: a FRACTION, 0-1. */
  usedFraction: number
  usedPercent: number
  remainingPercent: number
  /** ISO 8601, converted from the header's epoch SECONDS. */
  resetsAt: string | null
  source: 'headers'
}

export interface ClaudeQuotaHeaderReading {
  windows: ClaudeHeaderQuotaWindow[]
  /** `anthropic-ratelimit-unified-status` — e.g. a rejected/allowed verdict. */
  status: string | null
  /** `anthropic-ratelimit-unified-representative-claim` — the window that speaks for the response. */
  representativeClaim: string | null
  overage: { status: string | null; utilization: number | null } | null
}

/** Which named payload window each header suffix describes. */
const HEADER_WINDOW_SUFFIXES: readonly { suffix: string; id: string; label: string; minutes: number | null }[] = [
  { suffix: '5h', id: 'five_hour', label: '5-hour', minutes: 300 },
  { suffix: '7d', id: 'seven_day', label: 'Weekly (7 days)', minutes: 10_080 },
]

/**
 * Read unified rate-limit headers. The header FRACTION becomes a fraction in the
 * DTO here and is never scaled again downstream.
 */
export function parseQuotaHeaders(headers: ClaudeHeaderSource): ClaudeQuotaHeaderReading {
  const windows: ClaudeHeaderQuotaWindow[] = []
  for (const descriptor of HEADER_WINDOW_SUFFIXES) {
    const raw = asNumber(readHeader(headers, QUOTA_HEADER_PREFIX + descriptor.suffix + '-utilization'))
    if (raw === undefined) continue
    const fraction = clamp(raw, 0, 1)
    windows.push({
      id: descriptor.id,
      label: descriptor.label,
      windowMinutes: descriptor.minutes,
      usedFraction: fraction,
      usedPercent: fraction * 100,
      remainingPercent: 100 - fraction * 100,
      resetsAt: epochSecondsToIso(asNumber(readHeader(headers, QUOTA_HEADER_PREFIX + descriptor.suffix + '-reset'))),
      source: 'headers',
    })
  }
  const overageStatus = readHeader(headers, QUOTA_HEADER_PREFIX + 'overage-status')
  const overageUtilization = asNumber(readHeader(headers, QUOTA_HEADER_PREFIX + 'overage-utilization'))
  return {
    windows,
    status: readHeader(headers, QUOTA_HEADER_PREFIX + 'status'),
    representativeClaim: readHeader(headers, QUOTA_HEADER_PREFIX + 'representative-claim'),
    overage: overageStatus === null && overageUtilization === undefined
      ? null
      : { status: overageStatus, utilization: overageUtilization === undefined ? null : clamp(overageUtilization, 0, 1) },
  }
}

interface QuotaCacheEntry {
  quota: ClaudeAccountQuota
  key: string
  /** Epoch ms of the last successful FULL usage read; null if there has never been one. */
  fullReadAt: number | null
  /** Epoch ms of the last write from any source. */
  observedAt: number
}

/**
 * Cache key for one account snapshot: the pool row id when known, otherwise the
 * credential tail. The row id survives token rotation.
 */
function quotaEntryKey(accountId: string | undefined, credentials: Pick<ClaudeCredentials, 'accessToken'>): string {
  return accountId === undefined || accountId === '' ? accountKeyFor(credentials) : `acc:${accountId}`
}

/** Bound on remembered accounts, mirroring the ChatGPT usage service; prevents per-token growth. */
const QUOTA_ACCOUNT_LIMIT = 20

/**
 * Newest snapshot per account, keyed by {@link quotaEntryKey}. Quota follows the
 * account, not the last read; this is memory only and never fetches for the card.
 */
const quotaCache = new Map<string, QuotaCacheEntry>()

/** Key of the most recent write, for the pre-pool "last read" and unnamed header merges. */
let quotaLastKey: string | null = null

const quotaInFlight = new Map<string, Promise<ClaudeAccountQuota>>()

/** Drop every cached snapshot. Called on sign-out and after a credential change. */
export function clearCachedQuota(): void {
  quotaCache.clear()
  quotaLastKey = null
}

/** The entry written most recently, whichever account it belongs to. */
function newestQuotaEntry(): QuotaCacheEntry | null {
  return quotaLastKey === null ? null : quotaCache.get(quotaLastKey) ?? null
}

/** Remember an account's newest snapshot; evict by observedAt, not fetchedAt. */
function rememberQuota(entry: QuotaCacheEntry): void {
  quotaCache.set(entry.key, entry)
  quotaLastKey = entry.key
  while (quotaCache.size > QUOTA_ACCOUNT_LIMIT) {
    const oldest = [...quotaCache.entries()].sort((left, right) => left[1].observedAt - right[1].observedAt)[0]
    if (oldest === undefined) break
    quotaCache.delete(oldest[0])
    if (quotaLastKey === oldest[0]) quotaLastKey = null
  }
}

/**
 * Cached snapshot, optionally scoped to a credential. The pool asks by row id so
 * accounts cannot borrow each other's usage; no key returns the last written entry.
 */
export function getCachedQuota(credentials?: Pick<ClaudeCredentials, 'accessToken'>): ClaudeAccountQuota | null {
  if (credentials === undefined) return newestQuotaEntry()?.quota ?? null
  return cachedQuotaFor(credentials)
}

/**
 * Newest snapshot for a credential tail, display only. Pool callers use the row id
 * because every refresh rotates the token tail.
 */
export function cachedQuotaFor(credentials: Pick<ClaudeCredentials, 'accessToken'>): ClaudeAccountQuota | null {
  return quotaCache.get(accountKeyFor(credentials))?.quota ?? null
}

/**
 * Newest snapshot for a pool row, memory only. Null means never read, not zero
 * usage; an undefined row falls back to the credential tail.
 */
export function cachedQuotaForPool(
  accountId: string | undefined,
  credentials: Pick<ClaudeCredentials, 'accessToken'>,
): ClaudeAccountQuota | null {
  return quotaCache.get(quotaEntryKey(accountId, credentials))?.quota ?? null
}

/** Options for {@link fetchAccountQuota}. */
export interface QuotaFetchOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /** Bypass the cache and read the usage endpoint now. */
  force?: boolean
  /** Pool row this read belongs to; storing by row id keeps meters across token rotations. */
  accountId?: string
}

/**
 * Read usage meters, cached and single-flighted. Serve cache only while both clocks
 * are valid; a header-warmed entry still forces a full read after the refresh TTL.
 * A failure returns the same account's snapshot; credential failures are surfaced.
 */
export function fetchAccountQuota(
  credentials: ClaudeCredentials,
  options: QuotaFetchOptions = {},
): Promise<ClaudeAccountQuota> {
  const key = quotaEntryKey(options.accountId, credentials)
  const at = now()
  const cached = quotaCache.get(key)
  if (options.force !== true && cached !== undefined) {
    const warm = at - cached.observedAt < QUOTA_CACHE_TTL_MS
    const freshFullRead = cached.fullReadAt !== null && at - cached.fullReadAt < QUOTA_FULL_REFRESH_MS
    if (warm && freshFullRead) return Promise.resolve(cached.quota)
  }
  const pending = quotaInFlight.get(key)
  if (pending !== undefined) return pending

  const run = performQuotaFetch(credentials, options).then(
    (quota) => {
      quotaInFlight.delete(key)
      return quota
    },
    (error: unknown) => {
      quotaInFlight.delete(key)
      throw error
    },
  )
  quotaInFlight.set(key, run)
  return run
}

async function performQuotaFetch(
  credentials: ClaudeCredentials,
  options: QuotaFetchOptions,
): Promise<ClaudeAccountQuota> {
  const key = quotaEntryKey(options.accountId, credentials)
  const fetchFn = options.fetchFn ?? fetch
  // Only a snapshot of the SAME account may answer a failed read: another
  // account's numbers are not this account's, and a stale reading of the right
  // account still beats a confident wrong one. The key is this read's own, so a
  // row-keyed read is answered by a row-keyed snapshot.
  const previous = quotaCache.get(key)?.quota ?? null

  let response: Response
  try {
    response = await fetchFn(API_BASE + USAGE_PATH, {
      method: 'GET',
      // The usage route requires the Claude Code user-agent identity.
      headers: buildClaudeHeaders(credentials.accessToken, { method: 'GET', userAgent: 'code' }),
      signal: timeoutSignal(options.signal, DISCOVERY_TIMEOUT_MS),
    })
  } catch (error) {
    if (previous !== null) return previous
    throw new ClaudeRequestError(networkFailure(error))
  }

  const bodyText = await response.text().catch(() => '')
  if (!response.ok) {
    const failure = classifyFailure(response.status, bodyText, response.headers)
    if (failure.kind === 'credential') throw new ClaudeRequestError(failure)
    if (previous !== null) return previous
    throw new ClaudeRequestError(failure)
  }

  let payload: unknown
  try {
    payload = JSON.parse(bodyText) as unknown
  } catch {
    payload = undefined
  }
  const parsed = parseUsagePayload(payload)
  const at = now()
  const quota: ClaudeAccountQuota = {
    windows: parsed.windows,
    extraUsage: parsed.extraUsage,
    fetchedAt: at,
    observedAt: at,
    // The usage payload's own response headers are NOT fed into the unified
    // reader: this surface reports the meters in the body, and reading the same
    // numbers from a second place would let the two disagree in the cache.
    status: null,
    representativeClaim: null,
  }
  rememberQuota({ quota, key, fullReadAt: at, observedAt: at })
  return quota
}

/**
 * Fold unified headers into the cached snapshot. Headers advance observedAt, not
 * fullReadAt, so a full read is still due after the TTL. An explicit account key
 * that disagrees with the latest snapshot is discarded rather than merged.
 */
export function recordQuotaFromHeaders(
  headers: ClaudeHeaderSource,
  accountKey?: string,
): ClaudeAccountQuota | null {
  const reading = parseQuotaHeaders(headers)
  if (reading.windows.length === 0) return null
  const previous = newestQuotaEntry()
  if (previous !== null && accountKey !== undefined && previous.key !== '' && previous.key !== accountKey) {
    return null
  }
  const byId = new Map<string, ClaudeUsageWindow>()
  for (const window of previous?.quota.windows ?? []) byId.set(window.id, window)
  for (const window of reading.windows) {
    const existing = byId.get(window.id)
    byId.set(window.id, {
      ...(existing ?? {}),
      id: window.id,
      label: existing?.label ?? window.label,
      windowMinutes: window.windowMinutes,
      usedFraction: window.usedFraction,
      usedPercent: window.usedPercent,
      remainingPercent: window.remainingPercent,
      resetsAt: window.resetsAt ?? existing?.resetsAt ?? null,
      source: 'headers',
    })
  }
  const at = now()
  const priorWindows = previous?.quota.windows ?? []
  const updatedIds = new Set(reading.windows.map((update) => update.id))
  const quota: ClaudeAccountQuota = {
    // Order is preserved rather than rebuilt: the card renders windows in the
    // order the payload stated them, so a header update must not reshuffle the
    // list under the user. A window the headers INTRODUCED is appended.
    windows: [
      ...priorWindows.map((window) => (updatedIds.has(window.id) ? (byId.get(window.id) as ClaudeUsageWindow) : window)),
      ...reading.windows
        .filter((update) => !priorWindows.some((window) => window.id === update.id))
        .map((update) => byId.get(update.id) as ClaudeUsageWindow),
    ],
    extraUsage: previous?.quota.extraUsage ?? null,
    fetchedAt: previous?.fullReadAt ?? null,
    observedAt: at,
    status: reading.status,
    representativeClaim: reading.representativeClaim,
  }
  rememberQuota({
    quota,
    key: previous?.key === undefined || previous.key === '' ? (accountKey ?? '') : previous.key,
    fullReadAt: previous?.fullReadAt ?? null,
    observedAt: at,
  })
  return quota
}

// ---------------------------------------------------------------------------
// Connectivity probe
// ---------------------------------------------------------------------------

/** A probe that reached the Messages API and was answered. */
export interface ClaudeProbeSuccess {
  ok: true
  model: string
  status: number
  latencyMs: number
  /** `stop_reason` of the one-token answer, when the body carried one. */
  stopReason: string | null
}

/** A probe that did not succeed, with the reason rather than an exception. */
export interface ClaudeProbeFailure {
  ok: false
  model: string
  /** HTTP status, or 0 when no response arrived at all. */
  status: number
  latencyMs: number
  failure: ClaudeFailure
}

export type ClaudeProbeResult = ClaudeProbeSuccess | ClaudeProbeFailure

/** Options for {@link probeConnection}. */
export interface ProbeOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /**
   * Probe model; defaults to the cheapest shipped id. Callers can name a selected
   * model to prove that model's entitlement and exact header set.
   */
  model?: string
  /** Shared first-party version and host-only install id. */
  version?: ClaudeCodeVersionSelection
  deviceId?: string
  /** Deadline for the probe. Defaults to the discovery ceiling. */
  timeoutMs?: number
}

/** The model a probe uses when the caller names none. */
export const PROBE_DEFAULT_MODEL = 'claude-haiku-4-5'

/**
 * Prove the credential with one non-streaming one-token request. A rejection is
 * returned, not thrown, so the card can render the reason.
 */
export async function probeConnection(
  credentials: ClaudeCredentials,
  options: ProbeOptions = {},
): Promise<ClaudeProbeResult> {
  const model = options.model ?? PROBE_DEFAULT_MODEL
  const fetchFn = options.fetchFn ?? fetch
  const startedAt = now()
  let response: Response
  try {
    const version = options.version ?? new ClaudeCodeVersionResolver().currentProfile()
    const account = credentials.account?.uuid ?? ''
    const sessionUuid = claudeCodeSessionUuid(account || 'anonymous', 'dsh-claude-probe-session:')
    const firstParty = new ClaudeCodeFirstPartyTracker().begin(sessionUuid)
    const deviceId = options.deviceId ?? createHash('sha256').update('claude-probe:' + account).digest('hex')
    const payload = {
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      system: buildClaudeCodeSystemBlocks({
        version: version.value, entrypoint: 'cli', firstUserText: 'ping', context: firstParty,
        identityText: "You are Claude Code, Anthropic's official CLI for Claude.", cacheTtl: '1h',
      }),
      metadata: { user_id: claudeCodeMetadataUserId(deviceId, account, sessionUuid) },
      max_tokens: 1,
      diagnostics: { previous_message_id: null },
    }
    response = await fetchFn(API_BASE + MESSAGES_PATH, {
      method: 'POST',
      headers: buildClaudeHeaders(credentials.accessToken, { method: 'POST', model, version: version.value, firstParty, cacheTtl: '1h' }),
      body: signClaudeCodeRequest(payload, version.seed),
      signal: timeoutSignal(options.signal, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
    })
  } catch (error) {
    return { ok: false, model, status: 0, latencyMs: now() - startedAt, failure: networkFailure(error) }
  }
  const latencyMs = now() - startedAt
  const bodyText = await response.text().catch(() => '')
  if (!response.ok) {
    return { ok: false, model, status: response.status, latencyMs, failure: classifyFailure(response.status, bodyText, response.headers) }
  }
  let stopReason: string | null = null
  try {
    stopReason = asString((JSON.parse(bodyText) as Record<string, unknown>).stop_reason) ?? null
  } catch {
    stopReason = null
  }
  return { ok: true, model, status: response.status, latencyMs, stopReason }
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

/**
 * Failure taxonomy: credential, request, account/global rate limit, overloaded,
 * server or network. Only account rate-limit allows switching accounts.
 */
export type ClaudeFailureKind =
  | 'credential'
  | 'request'
  | 'rate_limit_account'
  | 'rate_limit_global'
  | 'overloaded'
  | 'server'
  | 'network'

/** A classified failure, in the shape the adapter and the settings card consume. */
export interface ClaudeFailure {
  kind: ClaudeFailureKind
  /** Wire `error.type`, when the body named one this line recognizes. */
  type: ClaudeErrorType | null
  /** HTTP status, or 0 for a transport failure. */
  status: number
  /** Human-readable reason, from the body when it gave one. */
  message: string
  /** Whether repeating the SAME request could succeed. */
  retryable: boolean
  /** True only for `rate_limit_account`; this is the field a pool switches on. */
  accountScoped: boolean
  /** Whether the body's code was the reported-client-version floor. */
  clientVersionTooOld: boolean
  /** ISO 8601 reset instant, when the body or the headers named one. */
  resetsAt: string | null
  /** `retry-after`, in milliseconds, when the response carried it. */
  retryAfterMs: number | null
}

/** Error carrying a classified failure, for the paths that must signal instead of return. */
export class ClaudeRequestError extends Error {
  readonly failure: ClaudeFailure

  constructor(failure: ClaudeFailure) {
    super(failure.message)
    this.name = 'ClaudeRequestError'
    this.failure = failure
  }
}

/** A transport failure: nothing came back, so there is no status and no body. */
export function networkFailure(error: unknown): ClaudeFailure {
  const reason = error instanceof Error ? error.message : String(error)
  return {
    kind: 'network',
    type: null,
    status: 0,
    message: 'Claude request failed before a response arrived: ' + reason,
    retryable: true,
    accountScoped: false,
    clientVersionTooOld: false,
    resetsAt: null,
    retryAfterMs: null,
  }
}

/** The `{ error: { type, message } }` envelope, read defensively. */
function readErrorEnvelope(bodyText: string): { type: ClaudeErrorType | null; message: string | null } {
  try {
    const root = asRecord(JSON.parse(bodyText) as unknown)
    const error = asRecord(root?.error)
    const raw = error?.type
    return {
      type: isClaudeErrorType(raw) ? raw : null,
      message: asString(error?.message) ?? null,
    }
  } catch {
    return { type: null, message: null }
  }
}

/** Extract a full ISO instant from rate-limit prose; absent date, time or zone yields null. */
const ISO_INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/

function retryAfterMs(value: string | null): number | null {
  if (value === null) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now()) : null
}

/**
 * A 429 is account-scoped only when headers name a spent/100% window or `rejected`;
 * no unified header means global, and rotating would burn the pool against a wall.
 */
function rateLimitIsAccountScoped(reading: ClaudeQuotaHeaderReading): boolean {
  if (reading.status !== null && reading.status.toLowerCase() === 'rejected') return true
  return reading.windows.some((window) => window.usedFraction >= 1)
}

/**
 * Classify a failed response: body `error.type` is authoritative, status is the
 * fallback. An unparseable body costs precision, not correctness.
 */
export function classifyFailure(
  status: number,
  bodyText: string,
  headers: ClaudeHeaderSource = {},
): ClaudeFailure {
  const envelope = readErrorEnvelope(bodyText)
  const reading = parseQuotaHeaders(headers)
  // The code is looked for in the RAW text as well as in the parsed envelope:
  // it arrives inside `invalid_request_error`'s details, whose nesting is not
  // pinned, and a substring scan of the body cannot miss it.
  const clientVersionTooOld = bodyText.includes(ERROR_CODE_CLIENT_VERSION_TOO_OLD)
  const retryAfter = retryAfterMs(readHeader(headers, 'retry-after'))

  const base = {
    type: envelope.type,
    status,
    clientVersionTooOld,
    retryAfterMs: retryAfter,
  }

  switch (envelope.type) {
    case ERROR_TYPE.PERMISSION:
      // NOT a credential verdict. The vendor defines 403 permission_error as
      // "does not have permission to use the specified resource" - an
      // entitlement answer (a model the plan does not include), which signing in
      // again cannot change. Classified as credential it marked a working account
      // auth-failed, took it out of rotation, and told the user to sign in again.
      return {
        ...base,
        kind: 'request',
        message: envelope.message ?? 'This Claude account is not permitted to use the requested resource.',
        retryable: false,
        accountScoped: false,
        resetsAt: null,
      }
    case ERROR_TYPE.AUTHENTICATION:
      return {
        ...base,
        kind: 'credential',
        message: envelope.message ?? 'Claude rejected the stored credential. Sign in again.',
        retryable: false,
        accountScoped: false,
        resetsAt: null,
      }
    case ERROR_TYPE.RATE_LIMIT: {
      const accountScoped = rateLimitIsAccountScoped(reading)
      const named = envelope.message?.match(ISO_INSTANT)?.[0] ?? null
      return {
        ...base,
        kind: accountScoped ? 'rate_limit_account' : 'rate_limit_global',
        message: envelope.message ?? 'Claude rate limited this request.',
        retryable: true,
        accountScoped,
        resetsAt: named ?? reading.windows.find((window) => window.resetsAt !== null)?.resetsAt ?? null,
      }
    }
    case ERROR_TYPE.OVERLOADED:
      return {
        ...base,
        kind: 'overloaded',
        message: envelope.message ?? 'Claude is temporarily overloaded.',
        retryable: true,
        accountScoped: false,
        resetsAt: null,
      }
    case ERROR_TYPE.INVALID_REQUEST:
    case ERROR_TYPE.REQUEST_TOO_LARGE:
      return {
        ...base,
        kind: 'request',
        message: envelope.message ?? 'Claude rejected the request itself.',
        retryable: false,
        accountScoped: false,
        resetsAt: null,
      }
    case ERROR_TYPE.NOT_FOUND:
      return {
        ...base,
        kind: 'request',
        message: envelope.message ?? 'Claude does not recognize the requested resource.',
        retryable: false,
        accountScoped: false,
        resetsAt: null,
      }
    case ERROR_TYPE.API:
      return {
        ...base,
        kind: 'server',
        message: envelope.message ?? 'Claude reported a server-side failure.',
        retryable: true,
        accountScoped: false,
        resetsAt: null,
      }
    default:
      break
  }

  // No recognized `error.type`: fall back to the status line alone.
  const message = envelope.message ?? (bodyText.trim() === '' ? 'Claude request failed (' + status + ').' : bodyText.trim())
  if (status === 401 || status === 403) {
    return { ...base, kind: 'credential', message, retryable: false, accountScoped: false, resetsAt: null }
  }
  if (status === 429) {
    const accountScoped = rateLimitIsAccountScoped(reading)
    return {
      ...base,
      kind: accountScoped ? 'rate_limit_account' : 'rate_limit_global',
      message,
      retryable: true,
      accountScoped,
      resetsAt: message.match(ISO_INSTANT)?.[0] ?? null,
    }
  }
  if (status === 529) {
    // 529 is Anthropic's documented overload status; it is > 500, so without
    // this branch an overload with an unreadable body would be filed as a
    // generic server error and lose the "retry is the whole remedy" signal.
    return { ...base, kind: 'overloaded', message, retryable: true, accountScoped: false, resetsAt: null }
  }
  if (status >= 500) {
    return { ...base, kind: 'server', message, retryable: true, accountScoped: false, resetsAt: null }
  }
  if (status >= 400) {
    return { ...base, kind: 'request', message, retryable: false, accountScoped: false, resetsAt: null }
  }
  return { ...base, kind: 'server', message, retryable: true, accountScoped: false, resetsAt: null }
}
