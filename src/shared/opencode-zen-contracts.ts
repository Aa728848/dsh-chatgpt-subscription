// Wire contract for the OpenCode Zen line: one provider id, one optional key,
// and a catalog that the public listing serves without credentials.
import type { ProtocolMode } from './protocol-preference.ts'

export const OPENCODE_ZEN_PROVIDER_ID = 'opencode-zen'
export const OPENCODE_ZEN_PROVIDER_NAME = 'OpenCode Zen'
export const OPENCODE_ZEN_ROUTE_PREFIX = '/opencode-zen/api'

export const OPENCODE_ZEN_PROTOCOLS = ['chat-completions', 'responses', 'messages'] as const
export type OpenCodeZenProtocol = (typeof OPENCODE_ZEN_PROTOCOLS)[number]
export function isOpenCodeZenProtocol(value: unknown): value is OpenCodeZenProtocol {
  return typeof value === 'string' && (OPENCODE_ZEN_PROTOCOLS as readonly string[]).includes(value)
}

// The listing itself marks which efforts a model accepts; these are the only ids
// this line forwards, so an unknown upstream label is dropped rather than sent.
export const OPENCODE_ZEN_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type OpenCodeZenReasoningEffort = (typeof OPENCODE_ZEN_REASONING_EFFORTS)[number]
export function isOpenCodeZenReasoningEffort(value: unknown): value is OpenCodeZenReasoningEffort {
  return typeof value === 'string' && (OPENCODE_ZEN_REASONING_EFFORTS as readonly string[]).includes(value)
}

export interface OpenCodeZenModelOption {
  id: string
  name: string
  hint: string
  enabled: boolean
  defaultContextWindow: number
  contextWindow: number
  defaultMaxTokens: number
  reasoningEfforts: readonly OpenCodeZenReasoningEffort[]
  supportsTools: boolean
  supportsImages: boolean
  description: string | null
  canonicalId: string | null
  /** Free models are served without any credential; the card says so instead of asking for a key. */
  free: boolean
  protocol: OpenCodeZenProtocol
}

export interface OpenCodeZenSettingsDto {
  enabled: boolean
  enabledModelIds: string[] | null
  selectionVersion: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: OpenCodeZenReasoningEffort | null
  protocol?: ProtocolMode<OpenCodeZenProtocol>
}

export interface OpenCodeZenSettingsPatchDto {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: OpenCodeZenReasoningEffort | null
  protocol?: ProtocolMode<OpenCodeZenProtocol>
}

export interface OpenCodeZenCacheStatsDto {
  requests: number
  missedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
}

export interface OpenCodeZenCacheHintDto {
  idleMs: number
  totalTokens: number
}

export interface OpenCodeZenStatusDto {
  providerId: string
  enabled: boolean
  /** Always true: a keyless install still drives this line through its free models. */
  authenticated: boolean
  /** True whenever a key is stored. Free models keep working when it is false. */
  hasCredentials: boolean
  /** Always true: the line is usable without any credential, for the free models. */
  keyless: boolean
  storagePath: string
  models: OpenCodeZenModelOption[]
  freeModelCount: number
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: OpenCodeZenReasoningEffort | null
  protocol: ProtocolMode<OpenCodeZenProtocol>
  /** Absent until a request has been measured; absent is unknown, never a zero. */
  cacheStats?: OpenCodeZenCacheStatsDto
  cacheHint?: OpenCodeZenCacheHintDto
  serving: boolean
  conflict: string | null
}

export interface OpenCodeZenConnectionDto {
  connected: boolean
  latencyMs: number
  model: string | null
  checkedAt: number
  error?: string
}