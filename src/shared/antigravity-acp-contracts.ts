/**
 * Wire contracts for Antigravity (ACP) over the official `agy acp` stdio JSON-RPC server.
 * These are display/DTO shapes only: the official process owns networking, OAuth, signatures,
 * prompt cache, and credentials; none of those cross this boundary.
 */

/** Route prefix every host route of this line is mounted under. */
export const ANTIGRAVITY_ACP_ROUTE_PREFIX = '/antigravity-acp/api'

/** Settings path, equivalent spelling of {@link ANTIGRAVITY_ACP_SETTINGS_PATH}. */
export const ANTIGRAVITY_ACP_MODELS_PATH = '/antigravity-acp/api/models'

/** Settings path: read or update the line's own preferences. */
export const ANTIGRAVITY_ACP_SETTINGS_PATH = '/antigravity-acp/api/settings'

/** How the line obtained the `agy` executable it runs. */
export type AntigravityAcpBinaryKind = 'local-cli' | 'configured' | 'downloaded' | 'missing'

/** One resolved executable, as the settings card reports it. */
export interface AntigravityAcpBinaryDto {
  kind: AntigravityAcpBinaryKind
  /** Absolute path when `kind` is not `missing`. */
  path?: string
  /** `agy --version` output when the binary answered. */
  version?: string
  /** Why the binary is unavailable or unusable; present only for a failure. */
  error?: string
}

/** Sign-in state, as far as the official process exposes it. */
export interface AntigravityAcpAuthDto {
  authenticated: boolean
  /**
   * The ACP auth method that produced the current state, when known. One of the
   * ids the server advertises in `initialize` (`oauth-personal`,
   * `oauth-business`, `gemini-api-key`, `agent-platform`).
   */
  method?: string
  /** Subscription tier the server reports for this account, when it reports one. */
  tier?: { id: string; name: string }
}

/** Optional mode requested when starting official Antigravity sign-in. */
export type AntigravityAcpLoginMode = 'auto' | 'terminal'

/** Request payload accepted by `POST /antigravity-acp/api/login/start`. */
export interface AntigravityAcpLoginStartRequestDto {
  /** `'terminal'` requests the official `terminal-login` link + code flow. */
  mode?: AntigravityAcpLoginMode
  /** True when the user clicked "sign in again" while already signed in. */
  relogin?: boolean
}

/** Response payload returned by `POST /antigravity-acp/api/login/start`. */
export interface AntigravityAcpLoginStartDto {
  started: boolean
  /** Official `https://` authorization URL emitted by `agy`, when available. */
  authUrl?: string
  /** True when the official CLI process is waiting for an authorization code or callback URL on stdin. */
  needsCode?: boolean
  /** Which official flow handled this start request. */
  mode?: 'protocol' | 'terminal'
  /** True when `authenticate` resolved immediately using an existing local sign-in. */
  alreadyAuthenticated?: boolean
}

/** Response payload returned by `GET /antigravity-acp/api/login/status`. */
export interface AntigravityAcpLoginStatusDto extends AntigravityAcpAuthDto {
  /** True while an official sign-in child process is still waiting for completion. */
  pending?: boolean
  /** Official `https://` authorization URL emitted by the active sign-in process, when available. */
  authUrl?: string
  /** True when the active sign-in process is waiting for an authorization code or callback URL. */
  needsCode?: boolean
  /** Asynchronous error reported by the last sign-in attempt after the start-up window. */
  error?: string
  /** Which official flow is active or just finished. */
  mode?: 'protocol' | 'terminal'
  /** True when the last sign-in reused an existing local credential immediately. */
  alreadyAuthenticated?: boolean
}

/** One selectable model, already collapsed across its thinking tiers. */
export interface AntigravityAcpModelDto {
  id: string
  name: string
  /** Thinking levels this exact model accepts, least to greatest. Empty means none are published. */
  efforts: string[]
  /** Server-published context window, when the server publishes one. */
  contextWindow?: number
}

/**
 * The latest raw token sample ACP reported, for the status card and badge.
 *
 * `inputTokens` and `outputTokens` are kept exactly as ACP sent them; the
 * adapter normalizes its own DSH `TokenUsage` separately. Cache counters are
 * display-only: ACP may report them cumulatively, so feeding them into the token
 * meter would inflate context pressure.
 */
export interface AntigravityAcpUsageDto {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Wall-clock milliseconds of the last completed request. */
  durationMs?: number
  /** Unix milliseconds the sample settled. */
  at: number
}

/** How the latest conversation recovery obtained its context. */
export type AntigravityAcpRecoverySource = 'parked' | 'resume' | 'load' | 'replay'

/** What the latest conversation recovery means for the user. */
export type AntigravityAcpRecoveryOutcome = 'restored' | 'replayed' | 'interrupted'

/**
 * The latest conversation recovery, reduced to facts that change what the user
 * should do. Session ids, prompts, tool payloads and raw protocol errors never
 * cross this boundary.
 */
export interface AntigravityAcpRecoveryDto {
  source: AntigravityAcpRecoverySource
  outcome: AntigravityAcpRecoveryOutcome
  /** Unix milliseconds the recovery path was chosen. */
  at: number
}

/** Line-wide last main turn. No session ids, filenames, commands or raw arguments. */
export interface AntigravityAcpToolActivityDto {
  /** Calls actually handed to DSH, not ACP notifications. */
  bridge: number
  /** Reported calls, not proof of successful execution. */
  native: number
  unknown: number
  /** Subsets of non-bridge reports; not additional calls. */
  reads: number
  denied: number
  truncated?: boolean
  autoMode?: 'active' | 'unavailable' | 'rejected'
}

/** Everything the settings card renders for this line. */
export interface AntigravityAcpStatusDto {
  /** Whether the line serves its route at all; false only because the user switched it off. */
  enabled: boolean
  binary: AntigravityAcpBinaryDto
  auth: AntigravityAcpAuthDto
  models: AntigravityAcpModelDto[]
  /**
   * `null` follows every model in the current catalog; an array is an explicit whitelist,
   * and `[]` disables every model. These states stay distinct so an unfiltered card
   * exposes newly served models without changing stored settings.
   */
  enabledModelIds: string[] | null
  /** Which effort new turns use when the caller states none; `null` keeps the server's own default. */
  defaultReasoningEffort: string | null
  /** Applies to non-bridge permission requests, including requests still raised in Auto. */
  permissionPolicy: AntigravityAcpPermissionPolicy
  /** What happens when the agent bypasses the bridge and uses its own tool. */
  nativeToolPolicy: AntigravityAcpNativeToolPolicy
  /** Request official Auto by default on compatible, native-enabled main sessions. */
  autoMode?: boolean
  toolActivity?: AntigravityAcpToolActivityDto
  /** Milliseconds a DSH stream may stay idle before its retry reattaches to the native turn. */
  streamIdleTimeoutMs: number
  /** False until at least one live catalog read has succeeded. */
  catalogSynced: boolean
  usage?: AntigravityAcpUsageDto
  /**
   * How full the live context window is, when the server reports it.
   *
   * Kept separate from {@link usage}: occupancy is `used/size` of the window, not
   * a billable token count, and a card that merged them would show a cost the
   * upstream never measured.
   */
  occupancy?: { used: number; size: number; at: number }
  /** Latest durable-session recovery decision, when this process made one. */
  recovery?: AntigravityAcpRecoveryDto
  /** Set when another adapter owns the route, with the reason the harness gave. */
  routeConflict?: string
  /** Human-readable paragraph for a state the card must explain; localized per language. */
  notice?: string
}

/** How one permission request from the agent is answered. */
export type AntigravityAcpPermissionPolicy = 'reject' | 'allow'

/**
 * What happens when the agent uses one of its *own* tools instead of the bridge.
 *
 * `allow` (default) defers to the permission policy. Native execution is outside DSH.
 * `cancel` declines native permission requests, not the whole turn.
 */
export type AntigravityAcpNativeToolPolicy = 'allow' | 'cancel'

/** The settings body the card submits. Every field is optional; omitted fields keep their value. */
export interface AntigravityAcpSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[] | null
  defaultReasoningEffort?: string | null
  permissionPolicy?: AntigravityAcpPermissionPolicy
  nativeToolPolicy?: AntigravityAcpNativeToolPolicy
  autoMode?: boolean
  streamIdleTimeoutMs?: number
  /** Absolute path to an `agy` executable; `null` returns to auto-resolution. */
  binaryPath?: string | null
}

/** One reasoning level a model accepts, in the order the server publishes them. */
export interface AntigravityAcpEffortDto {
  id: string
  name: string
}

/** Result of one explicit connection test. */
export interface AntigravityAcpProbeDto {
  ok: boolean
  /** Human-readable outcome; never carries a token or a raw protocol frame. */
  detail: string
}
