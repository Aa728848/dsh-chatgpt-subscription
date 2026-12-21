/**
 * Frozen shared contract for the Dia subscription line. These constants and DTOs are
 * side-effect-free so the host and Web client can share one vocabulary without exposing
 * credentials or device signatures across the boundary.
 */

export const DIA_PROVIDER_ID = 'dia'
export const DIA_PROVIDER_NAME = 'Dia'
export const DIA_ROUTE_PREFIX = '/dia/api'
export const DIA_DASHBOARD_URL = 'https://www.diabrowser.com/forwork'

/** Static fallback catalog mirrored from magpie-dia src/constants.mjs MODELS. */
export const DIA_MODELS = Object.freeze([
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', context: 200000, output: 32000, reasoning: true },
  { id: 'claude-opus-5', name: 'Claude Opus 5', context: 200000, output: 32000, reasoning: true },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', context: 200000, output: 32000, reasoning: true },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', context: 200000, output: 32000, reasoning: true },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', context: 200000, output: 16384, reasoning: true },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', context: 200000, output: 16384, reasoning: true },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', context: 200000, output: 8192, reasoning: false },
] as const)

export type DiaModelId = (typeof DIA_MODELS)[number]['id']

/** Effort values accepted by the installed Dia client's effort-capable Claude models; online serving may vary by account. */
export const DIA_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'] as const)
export type DiaReasoningEffort = (typeof DIA_REASONING_EFFORTS)[number]
export const DIA_DEFAULT_REASONING_EFFORT: DiaReasoningEffort = 'medium'
export function isDiaReasoningEffort(value: unknown): value is DiaReasoningEffort {
  return typeof value === 'string' && (DIA_REASONING_EFFORTS as readonly string[]).includes(value)
}

export interface DiaModelOption {
  id: DiaModelId
  name: string
  enabled: boolean
  contextWindow: number
  maxOutputTokens: number
  reasoning: boolean
  reasoningEfforts: readonly DiaReasoningEffort[]
}

export interface DiaQuotaWindow {
  name: string
  used: number
  limit: number
  unit?: string
  display?: string
  resetsAt?: number
}

export interface DiaQuotaDto {
  plan?: string
  windows: DiaQuotaWindow[]
  error?: string
  fetchedAt: number
}

export interface DiaStatusDto {
  providerId: typeof DIA_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  hasCredentials: boolean
  email: string | null
  expiresAt: number | null
  storagePath: string
  models: DiaModelOption[]
  defaultReasoningEffort: DiaReasoningEffort | null
  contextWindowOverrides: Record<string, number>
  /** Epoch milliseconds until upstream-risk cooldown expires; no upstream request is sent before then. */
  cooldownUntil?: number
  quota: DiaQuotaDto | null
  quotaSupported: true
  serving: boolean
  conflict: string | null
}

export interface DiaSettingsUpdateDto {
  enabled?: boolean
  enabledModelIds?: DiaModelId[]
  defaultReasoningEffort?: DiaReasoningEffort | null
  contextWindowOverrides?: Record<string, number | null>
}

export interface DiaLoginBeginDto {
  email: string
  redirectUrl: string
  state: string
}

export interface DiaLoginCompleteDto {
  email: string
  state?: string
  input: string
}

export interface DiaConnectionDto {
  ok: boolean
  message: string
  model?: string
}

export type DiaQuotaRefreshDto = DiaStatusDto
