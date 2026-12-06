/**
 * Public wire contracts between the Claude host routes and the browser card.
 * No credential ever crosses this boundary.
 */

import type { AccountPoolStatusDto, AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'

/**
 * Wire shape of a thinking block. These are not quality levels; `mid-convo` is
 * checked first because it needs `block_binding` and `output_config` or upstream
 * answers with persistent 400s. Kept in step with the catalog by routes.ts.
 */
export type ClaudeThinkingMode = 'mid-convo' | 'adaptive' | 'budget' | 'none'

/**
 * Wire effort values across the shipped catalog, lowest first. `minimal` and
 * `low` both send `low`, so the union advertises no distinction the wire lacks.
 * `off` is the absence of a thinking block, reported by `canDisableThinking`.
 */
export const CLAUDE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type ClaudeReasoningEffort = (typeof CLAUDE_REASONING_EFFORTS)[number]

/** Reject unknown levels at the wire boundary instead of persisting them. */
export function isClaudeReasoningEffort(value: unknown): value is ClaudeReasoningEffort {
  return typeof value === 'string' && (CLAUDE_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * Cache tier the route can request. `null` follows the official client: 1h while
 * the plan draws on included usage.
 */
export type ClaudeCacheTtl = '5m' | '1h'

/** 1h is a licensed capability; reject values that would reach the body without its beta. */
export function isClaudeCacheTtl(value: unknown): value is ClaudeCacheTtl {
  return value === '5m' || value === '1h'
}

export interface ClaudeModelOption {
  id: string
  name: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  reasoningEfforts: string[]
  /**
   * Not derivable from {@link reasoningEfforts}: a model with `off: null` has a
   * full ladder but would reject a disable request.
   */
  canDisableThinking: boolean
  thinkingMode: ClaudeThinkingMode
  supportsImage: boolean
  supportsTemperature: boolean
}

/**
 * One quota window. The numeric fields are null together; null means the source
 * did not report a value, which is different from zero.
 */
export interface ClaudeQuotaWindow {
  /** Wire key: `five_hour`, `seven_day`, `seven_day_sonnet`. */
  id: string
  label: string
  windowMinutes: number | null
  usedFraction: number | null
  usedPercent: number | null
  remainingPercent: number | null
  resetsAt: string | null
  /** Which source these numbers came from, for the card's footnote. */
  source: 'usage' | 'headers'
}

/** One allowance meter. Its numeric fields are null when the source said nothing. */
export interface ClaudeMeter {
  id: string
  label: string
  usedPercent: number | null
  remainingPercent: number | null
  limit: number | null
  used: number | null
  enabled: boolean
}

export interface ClaudeAccountQuota {
  /** Every window the account currently has, shortest first. */
  windows: ClaudeQuotaWindow[]
  extraUsage: ClaudeMeter | null
  /** Unix milliseconds of the last successful FULL usage read; null if none. */
  fetchedAt: number | null
  /** Unix milliseconds of the most recent update from any source. */
  observedAt: number
  /** Unified rate-limit verdict the headers last reported, when they did. */
  status: string | null
  /** Window the headers last named as representative, when they did. */
  representativeClaim: string | null
}

/** Account identity rendered by the card. There is deliberately no token field. */
export interface ClaudeAccount {
  email: string | null
  subscriptionType: string | null
}

/**
 * Pooled account row rendered by the card; never carries a token. Declared here
 * because the shared contract cannot import the host's host-only module.
 */
export interface ClaudeAccountSummaryDto extends PoolAccountSummaryDto {
  source?: 'managed' | 'claude-code'
  adopted?: boolean
  sourcePath?: string
  subscriptionType?: string
}

export interface ClaudeWebStatus extends Partial<AccountPoolStatusDto> {
  enabled?: boolean
  authenticated: boolean
  hasCredentials: boolean
  storagePath: string
  serving: boolean
  conflict: string | null
  /**
   * Answered by a stat, not a read, so the card can offer adoption before reading
   * the local Claude Code file.
   */
  claudeCodeSignInAvailable: boolean
  claudeCodePaths: string[]
  account: ClaudeAccount | null
  quota: ClaudeAccountQuota | null
  lastFetchedAt: number | null
  /**
   * The card keeps showing its current snapshot while a refresh runs and polls
   * again shortly, so a slow upstream read never blanks the UI.
   */
  quotaRefreshing?: boolean
  /** Why the last quota read failed, when it did. Reported BESIDE the snapshot. */
  quotaError?: string | null
  models: ClaudeModelOption[]
  contextWindowOverrides: Record<string, number>
  /** Saved max_tokens per model; absent means the model's own limit. */
  maxTokensOverrides?: Record<string, number>
  defaultReasoningEffort: ClaudeReasoningEffort | null
  /** `null` follows the official subscription default. */
  cacheTtl: ClaudeCacheTtl | null
  /** `null` follows the official five-minute default outside the main conversation. */
  subagentCacheTtl?: ClaudeCacheTtl | null
  fastMode?: boolean
  cacheKeepalive?: boolean
  autoCompactSubagents?: boolean
  autoCompactAfterTasks?: boolean
  selectedAccountId: string | null
  accounts?: ClaudeAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy?: AccountRotationStrategy
}

export interface ClaudeSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[]
  /** A number overrides; `null` restores the default. */
  contextWindowOverrides?: Record<string, number | null>
  /** A number overrides; `null` restores the model's own limit. */
  maxTokensOverrides?: Record<string, number | null>
  defaultReasoningEffort?: ClaudeReasoningEffort | null
  /** `null` restores the subscription default. */
  cacheTtl?: ClaudeCacheTtl | null
  /** `null` restores the official default outside the main conversation. */
  subagentCacheTtl?: ClaudeCacheTtl | null
  fastMode?: boolean
  cacheKeepalive?: boolean
  autoCompactSubagents?: boolean
  autoCompactAfterTasks?: boolean
  selectedAccountId?: string | null
}

export type ClaudeAccountAction =
  | 'set-primary'
  | 'set-alias'
  | 'delete'
  | 'clear-cooldown'
  | 'clear-auth-failed'
  | 'relogin'
  | 'strategy'

export interface ClaudeAccountActionDto {
  action: ClaudeAccountAction
  accountId?: string
  alias?: string
  strategy?: AccountRotationStrategy
}

/**
 * Connection probe result. Failure is a value, not a thrown error, because the
 * card must render the reason and a refusal is a fact about the credential.
 */
export interface ClaudeConnectionDto {
  connected: boolean
  model: string
  latencyMs: number
  /** HTTP status; 0 when no response arrived. */
  status: number
  error: string | null
  retryable: boolean
  stopReason: string | null
  checkedAt: number
}

/**
 * Sign-in flow state polled by the card. Deliberately restates the host's
 * `LoginFlowStatus`: a field rename here silently breaks the card, so the two
 * are kept in step by the real-flow tests.
 */
export interface ClaudeLoginFlowDto {
  status: 'idle' | 'pending' | 'exchanging' | 'complete' | 'error'
  flowId?: string
  /** Public browser URL, not a secret. */
  authUrl?: string
  mode?: 'manual' | 'loopback'
  redirectUri?: string
  hint?: string
  error?: string
  /** Why a loopback attempt degraded to manual entry. */
  fallbackReason?: string
  createdAt?: number
  completedAt?: number
}
