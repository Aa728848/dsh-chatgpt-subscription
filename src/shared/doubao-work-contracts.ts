/**
 * Public host/client contract for the Doubao Work (`doubao-work`) Cookie line.
 *
 * Only non-secret account metadata and model facts may cross this boundary. A
 * session Cookie, its parsed pairs, a Cookie fingerprint, and any generated
 * credential payload are host-only. Protocol evidence lives in
 * docs/doubao-work-line-plan.md and in the source comments on the frozen
 * constants below.
 */

import type {
  AccountPoolStatusDto,
  AccountRotationStrategy,
  PoolAccountQuotaDto,
  PoolAccountQuotaWindowDto,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const DOUBAO_WORK_PROVIDER_ID = 'doubao-work'
export const DOUBAO_WORK_PROVIDER_NAME = '豆包工作'
export const DOUBAO_WORK_ROUTE_PREFIX = '/doubao-work/api'
export const DOUBAO_WORK_ORIGIN = 'https://www.doubao.com'

/**
 * Canonical settings/control-plane route suffixes. The integration worker owns
 * the actual registration; clients and tests import these names instead of
 * spelling the suffixes again.
 */
export const DOUBAO_WORK_ROUTES = {
  status: 'status',
  settings: 'settings',
  accounts: 'accounts',
  accountsImport: 'accounts/import',
  accountsAction: 'accounts/action',
  quotaRefresh: 'quota/refresh',
  checkinRun: 'checkin/run',
  catalogRefresh: 'catalog/refresh',
  connectionTest: 'connection/test',
} as const

/** Explicit local-browser scan/confirm endpoints, kept outside the frozen manual route table. */
export const DOUBAO_WORK_BROWSER_COOKIE_ROUTES = {
  candidates: 'accounts/browser/candidates',
  import: 'accounts/browser/import',
} as const

/** Absolute control-plane path for one local-browser route suffix. */
export function doubaoWorkBrowserCookieApiPath(route: keyof typeof DOUBAO_WORK_BROWSER_COOKIE_ROUTES): string {
  return DOUBAO_WORK_ROUTE_PREFIX + '/' + DOUBAO_WORK_BROWSER_COOKIE_ROUTES[route]
}

/** Absolute control-plane path for one frozen route suffix. */
export function doubaoWorkApiPath(route: keyof typeof DOUBAO_WORK_ROUTES): string {
  return DOUBAO_WORK_ROUTE_PREFIX + '/' + DOUBAO_WORK_ROUTES[route]
}

/**
 * Reasoning levels exposed by the Work menu. `自动` is a routing choice, not a
 * strength, so it is deliberately absent from this vocabulary. A model may
 * accept only a prefix of this set; the exact ladder is on each model entry.
 */
export type DoubaoWorkReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const DOUBAO_WORK_REASONING_EFFORTS: readonly DoubaoWorkReasoningEffort[] = [
  'low', 'medium', 'high', 'xhigh', 'max',
]
export function isDoubaoWorkReasoningEffort(value: unknown): value is DoubaoWorkReasoningEffort {
  return typeof value === 'string' && (DOUBAO_WORK_REASONING_EFFORTS as readonly string[]).includes(value)
}

/** Menu level carried by `reasoning_effort_config.option_list` for this client. */
export const DOUBAO_WORK_REASONING_EFFORT_LEVELS: Readonly<Record<DoubaoWorkReasoningEffort, number>> = Object.freeze({
  low: 3, medium: 4, high: 5, xhigh: 6, max: 7,
})

/**
 * Local safety budgets, not vendor-published limits.
 *
 * The public implementation sends no `max_tokens` (the output ceiling is not
 * disclosed and its metadata uses `limit.output: 0`), so 32,768 is a request
 * budget DSH can reserve. Unknown/auto models use 128,000 context for the same
 * reason. A menu fact must replace these only when that exact model advertised it.
 */
export const DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS = 32_768
export const DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW = 128_000

/** Where the model catalog's current list came from, in descending authority. */
export type DoubaoWorkCatalogSource = 'live' | 'snapshot' | 'bundled'

export type DoubaoWorkModelIdentity = 'exact' | 'dynamic-route' | 'unknown'
export type DoubaoWorkModelAvailability = 'bundled' | 'upgrade-required' | 'live-discovered' | 'unknown'
export type DoubaoWorkContextEvidence = 'menu-snapshot' | 'local-budget'
/** Per-row provenance; never infer this from the whole catalog source. */
export type DoubaoWorkContextWindowSource =
  | 'official-live-menu'
  | 'saved-account-menu'
  | 'third-party-menu-snapshot'
  | 'local-budget'
export type DoubaoWorkReasoningEvidence = 'menu-snapshot' | 'official-help' | 'not-disclosed'

/** Non-secret model facts shared by the catalog, adapter, routes and settings UI. */
export interface DoubaoWorkModelFactsDto {
  /** Stable line-local id used in settings and model requests. */
  id: string
  /** Exact upstream `model_item_key`; never inferred from `id` on lookup. */
  wireId: string
  name: string
  identity: DoubaoWorkModelIdentity
  availability: DoubaoWorkModelAvailability
  automaticRouting: boolean
  /**
   * Safe default window in tokens. For the documented 1m-capable rows this is
   * the 256k menu default; the larger window is opt-in through maxContextWindow.
   */
  defaultContextWindow: number
  /** Largest window the evidence supports, not a promise the account has it. */
  maxContextWindow: number
  /** Menu keys such as `256k`, `300k`, `1m`; empty when the list was not captured. */
  contextWindowOptionKeys: readonly string[]
  contextWindowDefaultKey: string | null
  /** The explicit profile that must be sent before claiming maxContextWindow. */
  contextMemoryProfileKey: string | null
  /**
   * Captured upstream/menu model_extra_params, preserved verbatim. Empty means
   * no extra was evidenced; the line must not invent total_window_size or
   * memory_profile values from local context budgets.
   */
  modelExtraParams: Readonly<Record<string, unknown>>
  contextWindowEvidence: DoubaoWorkContextEvidence
  /** Exact provenance of this row's context values, preserved through snapshots. */
  contextWindowSource: DoubaoWorkContextWindowSource
  /** Local output reservation / request budget. Never an upstream hard cap. */
  defaultMaxTokens: number
  maxOutputTokens: number
  upstreamMaxOutputTokens: null
  maxOutputEvidence: 'local-budget'
  /** Proven accepted strengths. Empty means the ladder was not captured. */
  reasoningEfforts: readonly DoubaoWorkReasoningEffort[]
  defaultReasoningEffort: DoubaoWorkReasoningEffort | null
  reasoningEvidence: DoubaoWorkReasoningEvidence
  /** No request form that disables thinking is established for this route. */
  thinkingDisableable: false
  /** Image transport is not implemented on this line and is never advertised. */
  supportsImages: false
  nativeInputModalities: 'not-disclosed'
  /** Native function calling is not documented; the reference prompt-bridges it. */
  supportsTools: false
  toolCalling: 'prompt-simulated'
  supportsReasoningStream: true
  /** Historical thinking replay is not established and stays disabled. */
  historicalReasoningReplay: 'disabled-unverified'
  promptCache: 'unverified'
  structuredOutput: 'not-disclosed'
  /** One honest quiet line; the client never infers capability from a name. */
  description: string
  /** Evidence source for the frozen row (URL/commit/file) and capture date if known. */
  source: string
  sourceDate: string | null
}

/** One model row the settings picker and status response render. */
export interface DoubaoWorkModelOptionDto extends DoubaoWorkModelFactsDto {
  hint: string
  enabled: boolean
  /** Effective context after the user's override. */
  contextWindow: number
}

/** Non-secret account facts rendered by the shared pool card. */
export interface DoubaoWorkAccountSummaryDto extends PoolAccountSummaryDto {
  /** Credentials are plugin-owned Cookie sessions; there is no desktop account to adopt. */
  source: 'cookie'
  createdAt: number
  updatedAt: number
  uid?: string
  nickname?: string
}

/** One quota window. `usedPercent` is a bounded 0..100 percentage. */
export interface DoubaoWorkQuotaWindowDto extends PoolAccountQuotaWindowDto {
  remainingPercent: number
  usedAmount: number | null
  totalAmount: number | null
  /** Section reported exhausted, even when no numeric percentage was supplied. */
  exhausted: boolean
}

/** Per-account allowance snapshot; never carries Cookie material. */
export interface DoubaoWorkQuotaDto extends PoolAccountQuotaDto {
  windows: DoubaoWorkQuotaWindowDto[]
  planLabel: string | null
  /** Quota sections that contributed, e.g. the plan and campaign allowances. */
  sources: string[]
}

export interface DoubaoWorkCheckinSettings {
  /** Whether the in-process scheduler may claim the account's daily check-in. */
  enabled: boolean
}

export type DoubaoWorkCheckinOutcome = 'done' | 'claimed' | 'inactive' | 'failed'

/** Result of one account's check-in; messages are already localised/plain text. */
export interface DoubaoWorkCheckinResultDto {
  outcome: DoubaoWorkCheckinOutcome
  message?: string
  streakDays?: number
  claimedAmount?: number
}

/** Aggregate state the line card renders without exposing account ids. */
export interface DoubaoWorkCheckinSummaryDto {
  enabled: boolean
  totalAccounts: number
  doneToday: number
  skippedToday: number
  failedToday: number
  lastRunAt: number | null
  /** Highest current streak among accounts, when one was reported. */
  streakDays?: number
  /** Amount newly claimed by the latest run, when one was reported. */
  claimedAmount?: number
}

export interface DoubaoWorkSettingsDto {
  enabled: boolean
  /** null = all catalog rows; [] is an explicit all-off user selection. */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: DoubaoWorkReasoningEffort | null
  checkin: DoubaoWorkCheckinSettings
}

export type DoubaoWorkLocalBrowser = 'chrome' | 'edge'

/** How the selected browser profile stores the Cookie values this line needs. */
export type DoubaoWorkBrowserCookieEncryption =
  | 'plaintext'
  | 'v10'
  | 'v11'
  | 'mixed'
  | 'v20-app-bound'
  | 'unknown'

export type DoubaoWorkBrowserCookieCandidateReason =
  | 'ready'
  | 'session-missing'
  | 'app-bound'
  | 'unknown-encryption'
  | 'local-state-unavailable'
  | 'key-unavailable'
  | 'decryption-failed'
  | 'invalid-cookie'
  | 'database-locked'
  | 'database-unavailable'

/**
 * Safe metadata for one host-enumerated browser profile. The id is a selection
 * token derived by the Host, never a filesystem path.
 */
export interface DoubaoWorkBrowserCookieCandidateDto {
  id: string
  browser: DoubaoWorkLocalBrowser
  profile: string
  /** Relevant, unexpired doubao.com Cookies; null when the database cannot be read. */
  cookieCount: number | null
  /** Whether a sessionid/sessionid_ss name is present; its value is checked only after confirmation. */
  hasSessionCookie: boolean
  encryption: DoubaoWorkBrowserCookieEncryption
  locked: boolean
  importable: boolean
  reason: DoubaoWorkBrowserCookieCandidateReason
  /** Localised, value-free explanation of the importable state. */
  message: string
}

/** Explicit scan result; importing requires a second, confirmed request. */
export interface DoubaoWorkBrowserCookieCandidatesDto {
  supported: boolean
  candidates: DoubaoWorkBrowserCookieCandidateDto[]
}

/**
 * The credential is durable once `imported` is true. `status` may be null when
 * post-commit synchronization failed; callers must not report that as an import failure.
 */
export interface DoubaoWorkBrowserCookieImportResultDto {
  imported: true
  status: DoubaoWorkStatusDto | null
}

export interface DoubaoWorkSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[] | null
  /** null deletes one override and restores the catalog default. */
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: DoubaoWorkReasoningEffort | null
  checkin?: Partial<DoubaoWorkCheckinSettings>
}

/** Everything the settings card and composer badge render. */
export interface DoubaoWorkStatusDto extends Partial<AccountPoolStatusDto> {
  providerId: typeof DOUBAO_WORK_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  poolInstalled: boolean
  serving: boolean
  conflict: string | null
  accounts: DoubaoWorkAccountSummaryDto[]
  rotationStrategy: AccountRotationStrategy
  /** Host-side storage description; never a Cookie value. */
  storagePath: string
  models: DoubaoWorkModelOptionDto[]
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: DoubaoWorkReasoningEffort | null
  /** The HTTP implementation reads quota; absence is 'not read', never zero. */
  quotaSupported: true
  /** Newest active-account snapshot, when one exists. */
  quota?: DoubaoWorkQuotaDto
  quotaRefreshing?: boolean
  quotaError?: string
  catalogSource: DoubaoWorkCatalogSource
  catalogFetchedAt: number | null
  catalogRefreshing: boolean
  catalogError?: string
  checkin?: DoubaoWorkCheckinSummaryDto | null
}
