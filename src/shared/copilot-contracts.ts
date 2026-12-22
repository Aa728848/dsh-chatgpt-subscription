import type { AccountRotationStrategy, PoolAccountQuotaDto, PoolAccountSummaryDto } from './account-pool-contracts.ts'

/** Public settings contracts for the GitHub Copilot subscription line. No secret ever crosses this
 * module: the GitHub token and the Copilot session token stay host-only (see
 * `host/providers/copilot/token-store.ts`). */
export const COPILOT_PROVIDER_ID = 'copilot'
export const COPILOT_PROVIDER_NAME = 'GitHub Copilot（订阅）'
export const COPILOT_ROUTE_PREFIX = '/copilot/api'
export const COPILOT_DEVICE_LOGIN_URL = 'https://github.com/login/device'

/** Reasoning efforts Copilot's OpenAI-shaped chat endpoint accepts, least to greatest. */
export const COPILOT_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type CopilotReasoningEffort = typeof COPILOT_REASONING_EFFORTS[number]
export function isCopilotReasoningEffort(value: unknown): value is CopilotReasoningEffort {
  return typeof value === 'string' && (COPILOT_REASONING_EFFORTS as readonly string[]).includes(value)
}

/** One model as the settings card renders it; capabilities come from the host. */
export interface CopilotModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  reasoningEfforts: readonly CopilotReasoningEffort[]
  supportsTools: boolean
  supportsImages: boolean
  /** Where the row's metadata came from: the live `/models` listing or a snapshot. */
  source: 'live' | 'snapshot' | 'fallback'
}

export interface CopilotAccountSummaryDto extends PoolAccountSummaryDto {
  authKind: 'oauth'
  /** GitHub login the account signed in as. */
  login?: string
  /** Plan label derived from `copilot_plan` / `access_type_sku`. */
  copilotPlan?: string
}

/** One login flow as the card renders it. The three resting states are all real: `idle` with a
 * populated pool means a previous host process signed in (a flow is process-local), `idle` with an
 * empty pool means nobody ever signed in, and only `complete` is a live win. */
export interface CopilotLoginFlowDto {
  status: 'idle' | 'pending' | 'complete' | 'error'
  userCode: string | null
  verificationUri: string | null
  /** Unix milliseconds the device code stops being accepted. */
  expiresAt: number | null
  /** Consecutive transport misses tolerated before the flow fails. */
  misses: number
  login: string | null
  plan: string | null
  error: string | null
}

export interface CopilotWebStatus {
  enabled: boolean
  providerId: string
  serving: boolean
  conflict: string | null
  /** True when the pool holds at least one routable account. */
  authenticated: boolean
  accounts: CopilotAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  selectedAccountId: string | null
  models: CopilotModelOption[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CopilotReasoningEffort | null
  catalogCount: number
  /** Which catalog the rows came from, or null before the first read. */
  catalogSource: 'live' | 'snapshot' | 'fallback' | null
  login: CopilotLoginFlowDto
  quotaError: string | null
}

/** Settings patch. `enabledModelIds` is tri-state on purpose: `null` means "the user never chose", `[]`
 * means "everything off", and a list means exactly that list. A schema default of `[]` would erase the
 * first state (see the line plan). */
export interface CopilotSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: string[] | null
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: CopilotReasoningEffort | null
  selectedAccountId?: string | null
}

export type CopilotAccountAction = 'set-primary' | 'delete' | 'relogin' | 'clear-cooldown'

export interface CopilotAuthResult {
  ok: boolean
  login?: string
  plan?: string
  error?: string
}

export type { AccountRotationStrategy, PoolAccountQuotaDto }
