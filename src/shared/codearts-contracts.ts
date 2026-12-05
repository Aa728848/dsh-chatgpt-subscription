/**
 * Public host/client contract for the Huawei Cloud CodeArts line.
 *
 * Only non-secret account facts, login progress and model metadata cross this boundary.
 * The STS temporary AK/SK, security token, refresh token and DPoP private key stay host-side.
 * Protocol sources are recorded in docs/codearts-line-plan.md.
 */

import type {
  AccountPoolStatusDto,
  PoolAccountQuotaDto,
  PoolAccountSummaryDto,
} from './account-pool-contracts.ts'

export const CODEARTS_PROVIDER_ID = 'codearts'
export const CODEARTS_PROVIDER_NAME = '华为云 CodeArts（码道）'
export const CODEARTS_ROUTE_PREFIX = '/codearts/api'

/** `strengths` values returned by `/v1/model/thinking-variants` for this route. */
export type CodeartsReasoningEffort = 'low' | 'medium' | 'high' | 'max'
export const CODEARTS_REASONING_EFFORTS: readonly CodeartsReasoningEffort[] = ['low', 'medium', 'high', 'max']
export function isCodeartsReasoningEffort(value: unknown): value is CodeartsReasoningEffort {
  return typeof value === 'string' && (CODEARTS_REASONING_EFFORTS as readonly string[]).includes(value)
}

export interface CodeartsModelOption {
  id: string
  name: string
  /** One quiet capability line. Host owns it; the client never infers from the model name. */
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  reasoningEfforts: readonly CodeartsReasoningEffort[]
  /** Upstream `credit[].ratio_display`, e.g. `x0.18`; null when the source did not state one. */
  ratio: string | null
  /** Discovered through the limited-time benefit gateway. */
  benefit: boolean
}

export interface CodeartsAccountSummaryDto extends PoolAccountSummaryDto {
  userId?: string
  userName?: string
  domainId?: string
  planName?: string
}

export type CodeartsLoginStatus = 'idle' | 'pending' | 'complete' | 'error'

export interface CodeartsLoginFlowStatus {
  status: CodeartsLoginStatus
  flowId?: string
  /** Always handed to the card so a blocked popup still has a clickable fallback. */
  authorizeUrl?: string
  error?: string
  retryable?: boolean
  accountId?: string
  startedAt?: number
  expiresAt?: number
  completedAt?: number
  userName?: string
}

export interface CodeartsSettingsUpdateDto {
  enabled?: boolean
  /** Null means the full catalog; [] is an explicit all-off selection. */
  enabledModelIds?: string[] | null
  /** Null removes one override and restores the catalog value. */
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: CodeartsReasoningEffort | null
}

export interface CodeartsConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}

export interface CodeartsStatusDto extends Partial<AccountPoolStatusDto> {
  /** Narrowed from the shared account summary with the CodeArts display facts. */
  accounts: CodeartsAccountSummaryDto[]
  providerId: typeof CODEARTS_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  poolInstalled: boolean
  storagePath: string
  models: CodeartsModelOption[]
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: CodeartsReasoningEffort | null
  login: CodeartsLoginFlowStatus
  /** Newest quota snapshot for the active account, when one was read. */
  quota?: PoolAccountQuotaDto
  quotaError?: string
  catalogError?: string
  catalogRefreshing: boolean
  serving: boolean
  conflict: string | null
}

