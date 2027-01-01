import type { AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'
import type { CompactionRoutes, CompactionRoutesPatch, CompactionRouteTarget } from './compaction-route.ts'
import type { OrchestrationSettings } from './orchestration.ts'

export interface SanitizedAccountDto {
  email: string | null
  planType: string | null
  accountIdSuffix: string | null
  tokenExpiresAt: number
}

export type CredentialStorageKind =
  | 'windows-dpapi'
  | 'macos-keychain'
  | 'linux-file'
  | 'memory'

export interface CredentialStorageDto {
  kind: CredentialStorageKind
  encrypted: boolean
  available: boolean
}

/**
 * No automatic mode: the store is a deployment fact, and inferring it from the
 * host can silently move a pool between backends.
 */
export type PoolStorageMode = 'keyring' | 'credentials'

/**
 * `keyring` resolves to DPAPI or Keychain, so the card must name the backend
 * the user actually got.
 */
export type PoolStorageBackend = 'keyring' | 'credentials' | 'dpapi' | 'keychain'

export interface PoolStorageDto {
  mode: PoolStorageMode
  backend: PoolStorageBackend
  encrypted: boolean
  /**
   * Reason code for a backend that cannot be used here; the card translates it.
   * Absent means it works.
   */
  unavailable?: PoolStorageUnavailableReason
}

/**
 * `keyring-unreachable`: no desktop keyring; `no-credentials-service`: host
 * predates the seam; `store-unreadable`: configured store failed. Never render a
 * failed read as "no accounts".
 */
export type PoolStorageUnavailableReason = 'keyring-unreachable' | 'no-credentials-service' | 'store-unreadable'

export interface FetchConfigurationDto {
  fetchProvider: 'auto' | 'plugin' | 'dsh'
  fetchMaxBodyChars: number
  fetchMaxResponseBytes: number
}

export interface PluginStatusDto {
  fetchConfiguration?: FetchConfigurationDto
  switcher?: {
    state: 'idle' | 'applying' | 'applied' | 'missing' | 'failed'
    configuredSearchProvider: string | null
    configuredFetchProvider: string | null
  } | null
  authenticated: boolean
  account: SanitizedAccountDto | null
  storage: CredentialStorageDto
  login: {
    active: boolean
    loginId: string | null
    expiresAt: number | null
    /**
     * In-progress device code, carried on status so a card reloaded mid-flow can
     * still show it; losing it would strand a waiting sign-in.
     */
    device?: DeviceLoginDto | null
  }
  quota: QuotaStatusDto
  /**
   * A quota refresh is running behind this answer; the card keeps its snapshot
   * and asks again shortly instead of waiting upstream.
   */
  quotaRefreshing?: boolean
  preferences: SubscriptionPreferencesDto
  accounts?: PoolAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy?: AccountRotationStrategy
  /**
   * Pool storage, separate from the single-credential `storage` above; absent
   * when no pool is installed or the backend is unresolved.
   */
  poolStorage?: PoolStorageDto
  /**
   * Whether a local Codex CLI sign-in is available to import. A stat only: the
   * card must offer import before the user agrees, and validity is checked by
   * the adopt route after opt-in.
   */
  codexCliSignInAvailable?: boolean
  /**
   * Exact file consulted for `codexCliSignInAvailable`, so "nothing found" can
   * be explained. A path, never a credential; one candidate by design.
   */
  codexCliSignInPath?: string
  /** Codex CLI release this line reports on the wire; follows the verified npm release. */
  clientVersion?: CodexClientVersionDto
  detectedProxy?: string | null
  activeProxy?: string | null
  /**
   * Per-line proxy in use, keyed by provider id. Credentials are stripped because
   * a custom URL may carry `user:pass@`.
   */
  activeProxies?: Partial<Record<LineProxyProviderId, string | null>>
  error?: PublicErrorDto
}

export interface CodexCredentialImportResultDto {
  status: PluginStatusDto
  format: 'cpa' | 'sub2api'
  imported: number
  skipped: number
}

export type OAuthStatusDto = Omit<PluginStatusDto, 'quota' | 'preferences'>

export type SearchProviderPreference = 'dsh' | 'codex'
export type CodexOutputVerbosity = 'low' | 'medium' | 'high'
export type CodexReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none'

export type CodexContextWindowOverridesDto = Record<string, number>

/** A number sets an override; null restores the catalog default. */
export type CodexContextWindowOverridesUpdateDto = Record<string, number | null>

/** Where the reported Codex CLI version came from: operator pin, npm, cached npm, shipped default. */
export type CodexClientVersionSource = 'env' | 'npm' | 'cached' | 'default'
export interface CodexClientVersionDto {
  value: string
  source: CodexClientVersionSource
  fetchedAt: number | null
  /** A verified npm version waiting for the line to become idle before it is adopted. */
  pending: string | null
}

export type ProxyMode = 'auto' | 'custom' | 'direct'

/** Patch sentinel telling the host to keep its stored customProxyUrl (used instead of sending masked URLs back). */
export const KEEP_PROXY_CREDENTIALS = '__dsh_keep_proxy_credentials__'

export interface LineProxyConfigDto {
  mode: ProxyMode
  customProxyUrl: string | null
  /** HTTP DTO marker only: customProxyUrl had credentials stripped. Never persisted. */
  customProxyUrlRedacted?: boolean
}

/**
 * All route ids a proxy choice can be stored for. One list keeps the card,
 * store and fetch wiring from drifting; model request control uses different
 * shorthand for some lines.
 */
export const LINE_PROXY_PROVIDER_IDS = [
  'codex-chatgpt',
  'claude-subscription',
  'kimi-code',
  'minimax-code',
  'command-code',
  'ollama',
  'glm-coding-plan',
  'step-code',
  'cline-pass',
  'qoder',
  'opendesign',
  'workbuddy-subscription',
  'antigravity-acp',
  'qianwen-token-plan',
  'relayone',
  'claude-api',
  'opencode-go',
  'copilot',
  'volcengine-ark',
  'qianfan-token-plan',
  'longcat',
  'xiaomi-mimo',
  'tencent-tokenhub',
  'alibaba-token-plan',
  'opencode-zen',
  'grok',
  'sub2api',
  'chatgpt-api',
  'codearts',
  'vercel-token-pass',
  'composio',
] as const

export type LineProxyProviderId = typeof LINE_PROXY_PROVIDER_IDS[number]

export type LineProxiesDto = Partial<Record<LineProxyProviderId, LineProxyConfigDto>>

export interface SubagentModelRouteDto {
  provider: string
  model: string
}

export const SUBAGENT_ROLE_IDS = ['executor', 'uiux', 'architect', 'optimizer', 'reviewer'] as const
export type SubagentRole = typeof SUBAGENT_ROLE_IDS[number]
export type SubagentRoleModelsDto = Partial<Record<SubagentRole, SubagentModelRouteDto>>
export type SubagentRoleModelsUpdateDto = Partial<Record<SubagentRole, SubagentModelRouteDto | null>>

/**
 * Child routes keyed by the MAIN model's `provider/model`; a session whose
 * main route matches no entry uses `subagentDefaultModels`.
 */
export type SubagentModelsByMainModelDto = Record<string, SubagentModelRouteDto[]>

/** An array replaces a key's routes; null or [] clears it. */
export type SubagentModelsByMainModelUpdateDto = Record<string, SubagentModelRouteDto[] | null>

/** Absent falls back to `subagentDefaultAllowParentFork`. */
export type SubagentAllowParentForkByMainModelDto = Record<string, boolean>

/** A boolean sets a key; null clears it to the global default. */
export type SubagentAllowParentForkByMainModelUpdateDto = Record<string, boolean | null>

export interface SubscriptionPreferencesDto {
  enabled?: boolean
  quickQuotaVisible: boolean
  fastMode: boolean
  /** Opt-in gate for the ChatGPT Dots tool family. Default off: the tools start real work in the user's account. */
  dotsEnabled: boolean
  /** Opt-in gate for this line's image generation tool. Default off. */
  imageTools: boolean
  /** Offer the local video reader to GPT-6.3 Astra while this line is selected. */
  videoRead?: boolean
  /** Codex request image budget in bytes; null uses the shipped default. */
  maxImageBytes?: number | null
  /** Codex main-turn requests over WebSocket, sending only what the connection does not hold. Absent means on. */
  responsesWebSocket?: boolean
  outputVerbosity: CodexOutputVerbosity | null
  reasoningSummary: CodexReasoningSummary | null
  visibleModelIds: string[]
  searchProvider: SearchProviderPreference
  contextWindowOverrides: CodexContextWindowOverridesDto
  proxyMode: ProxyMode
  customProxyUrl: string | null
  /**
   * NO_PROXY list kept here so the settings card can expose it; the host merges
   * it with the environment/file list, so neither source replaces the other.
   */
  noProxy?: string | null
  /** Per-line choice; absent means `auto`, so untouched lines follow the machine. */
  lineProxies?: LineProxiesDto
  /** Kimi Code only; other local sources have their own entries. */
  compactionRoute?: CompactionRouteTarget | null
  compactionRoutes?: CompactionRoutes
  subagentDefaultModels?: SubagentModelRouteDto[]
  subagentModelsByMainModel?: SubagentModelsByMainModelDto
  subagentRoleModels?: SubagentRoleModelsDto
  orchestration?: OrchestrationSettings
  subagentDefaultAllowParentFork?: boolean
  subagentAllowParentForkByMainModel?: SubagentAllowParentForkByMainModelDto
  /** Swarm/honeycomb limits; independent of the host-wide subagent limits. */
  swarmMaxActiveMembers?: number
  swarmMaxDepth?: number
  writable: boolean
}

export type CompactionPreferencesDto = Pick<SubscriptionPreferencesDto, 'compactionRoute' | 'compactionRoutes' | 'writable'>

export interface SubscriptionPreferencesUpdateDto {
  enabled?: boolean
  quickQuotaVisible?: boolean
  fastMode?: boolean
  dotsEnabled?: boolean
  imageTools?: boolean
  videoRead?: boolean
  /** Set the Codex request image budget; null restores the shipped default. */
  maxImageBytes?: number | null
  responsesWebSocket?: boolean
  outputVerbosity?: CodexOutputVerbosity | null
  reasoningSummary?: CodexReasoningSummary | null
  visibleModelIds?: string[]
  searchProvider?: SearchProviderPreference
  contextWindowOverrides?: CodexContextWindowOverridesUpdateDto
  proxyMode?: ProxyMode
  customProxyUrl?: string | null
  /** Replace the bypass list; null or empty clears it. */
  noProxy?: string | null
  /**
   * Merge one line's choice; null resets it to `auto`, and saving one card never
   * rewrites the others.
   */
  lineProxies?: Partial<Record<LineProxyProviderId, Partial<LineProxyConfigDto> | null>>
  /** Set or clear the Kimi target without changing other lines. */
  compactionRoute?: CompactionRouteTarget | null
  /** Patch only the specified sources. Null removes one override. */
  compactionRoutes?: CompactionRoutesPatch
  subagentDefaultModels?: SubagentModelRouteDto[]
  subagentModelsByMainModel?: SubagentModelsByMainModelUpdateDto
  /** Patch one role; null restores the normal dispatch-time model choice. */
  subagentRoleModels?: SubagentRoleModelsUpdateDto
  orchestration?: OrchestrationSettings
  subagentDefaultAllowParentFork?: boolean
  subagentAllowParentForkByMainModel?: SubagentAllowParentForkByMainModelUpdateDto
  swarmMaxActiveMembers?: number
  swarmMaxDepth?: number
}

export interface CompactionCandidateModelDto {
  id: string
  name: string
  modalities: string[]
}

export interface CompactionCandidateProviderDto {
  id: string
  name: string
  models: CompactionCandidateModelDto[]
}

export interface CompactionCandidatesDto {
  providers: CompactionCandidateProviderDto[]
}

export interface QuotaWindowDto {
  usedPercent: number
  windowDurationMins: number | null
  resetsAt: number | null
}

export interface QuotaBucketDto {
  id: string
  name: string
  planType: string | null
  primary: QuotaWindowDto | null
  secondary: QuotaWindowDto | null
  windows: QuotaWindowDto[]
}

export interface QuotaCreditDto {
  hasCredits: boolean
  unlimited: boolean
  balance: string | null
}

export interface QuotaIndividualLimitDto {
  limit: string | null
  used: string | null
  remainingPercent: number | null
  resetsAt: number | null
}

export interface QuotaResetCreditsDto {
  availableCount: number
  /** Earliest expiration among available reset credits, Unix seconds. */
  expiresAt: number | null
}

export interface QuotaUsageDto {
  buckets: QuotaBucketDto[]
  credits: QuotaCreditDto | null
  individualLimit: QuotaIndividualLimitDto | null
  spendControlReached: boolean | null
  resetCredits: QuotaResetCreditsDto | null
}

export interface QuotaStatusDto {
  state: 'signed-out' | 'empty' | 'ready' | 'stale' | 'error'
  buckets: QuotaBucketDto[]
  credits: QuotaCreditDto | null
  individualLimit: QuotaIndividualLimitDto | null
  spendControlReached: boolean | null
  resetCredits: QuotaResetCreditsDto | null
  fetchedAt: number | null
  stale: boolean
  error?: PublicErrorDto
}

export interface ConnectionTestDto {
  connected: true
  latencyMs: number
  checkedAt: number
}

export interface LoginStartDto {
  loginId: string
  authUrl: string
  expiresAt: number
}

/**
 * Device-code sign-in: the card needs only code, URL and countdown; grant
 * identifiers and the PKCE verifier stay on the host.
 */
export interface DeviceLoginDto {
  userCode: string
  verificationUrl: string
  /** Grant deadline, Unix seconds. */
  expiresAt: number
  /**
   * Host clock at answer time, Unix seconds. The countdown uses browser elapsed
   * time because wall clocks disagree, especially for remote hosts.
   */
  now: number
}

export interface DeviceLoginStartDto extends DeviceLoginDto {
  loginId: string
}

export type LoginEventDto =
  | { type: 'pending'; loginId: string }
  | { type: 'completed'; loginId: string }
  | { type: 'cancelled'; loginId: string }
  | { type: 'failed'; loginId: string; error: PublicErrorDto }

export interface SubagentRouteViolationDto {
  childId: string
  parentId: string | null
  provider: string | null
  label: string | null
  routeProvider: string | null
  routeModel: string | null
  sameAsParent: boolean
}

export interface SubagentRouteAuditDto {
  sessionId: string
  allowedModels: { provider: string; model: string }[]
  violations: SubagentRouteViolationDto[]
}

export interface PublicErrorDto {
  code:
    | 'bad-request'
    | 'csrf-rejected'
    | 'login-active'
    | 'login-cancelled'
    | 'login-expired'
    | 'oauth-callback-invalid'
    | 'oauth-token-exchange-failed'
    | 'not-authenticated'
    | 'refresh-failed'
    | 'storage-failed'
    | 'connection-failed'
    | 'quota-failed'
    | 'preference-failed'
    | 'rate-limited'
    | 'route-audit-failed'
    | 'internal'
  message: string
}

export type ApiEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: PublicErrorDto }
