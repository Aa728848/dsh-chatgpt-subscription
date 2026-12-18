import type { AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'

export const CHATGPT_API_PROVIDER_ID = 'chatgpt-api'
export const CHATGPT_API_PROVIDER_NAME = 'ChatGPT API'
export const CHATGPT_API_ROUTE_PREFIX = '/chatgpt-api/api'
/** Official endpoint; every request path appends /v1 below this origin. */
export const CHATGPT_API_DEFAULT_BASE_URL = 'https://api.openai.com'

export type ChatGptApiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent'
export const CHATGPT_API_REASONING_EFFORTS: readonly ChatGptApiReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export function isChatGptApiReasoningEffort(value: unknown): value is ChatGptApiReasoningEffort {
  return value === 'persistent'
    || (typeof value === 'string' && (CHATGPT_API_REASONING_EFFORTS as readonly string[]).includes(value))
}

export type ChatGptApiReasoningSummary = 'auto' | 'concise' | 'detailed'
export const CHATGPT_API_REASONING_SUMMARIES: readonly ChatGptApiReasoningSummary[] = ['auto', 'concise', 'detailed']
export function isChatGptApiReasoningSummary(value: unknown): value is ChatGptApiReasoningSummary {
  return value === 'auto' || value === 'concise' || value === 'detailed'
}

export type ChatGptApiCacheTtl = 'auto' | '30m' | '12h' | '24h'
export const CHATGPT_API_CACHE_TTLS: readonly ChatGptApiCacheTtl[] = ['auto', '30m', '12h', '24h']
export function isChatGptApiCacheTtl(value: unknown): value is ChatGptApiCacheTtl {
  return value === 'auto' || value === '30m' || value === '12h' || value === '24h'
}

export type ChatGptApiVerbosity = 'low' | 'medium' | 'high'
export const CHATGPT_API_VERBOSITIES: readonly ChatGptApiVerbosity[] = ['low', 'medium', 'high']
export function isChatGptApiVerbosity(value: unknown): value is ChatGptApiVerbosity {
  return value === 'low' || value === 'medium' || value === 'high'
}

export interface ChatGptApiModelDto {
  id: string
  name: string
  hint: string
  enabled: boolean
  contextWindow: number
  defaultContextWindow: number
  maxOutputTokens: number
  reasoningEfforts: readonly ChatGptApiReasoningEffort[]
  supportsImages: boolean
  supportsAudio: boolean
  supportsVideo: boolean
  supportsReasoningSummary: boolean
  supportsVerbosity: boolean
  supportsServerCompaction: boolean
}

export interface ChatGptApiCacheStatsDto {
  requests: number
  measuredRequests: number
  inputTokens: number
  measuredInputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  lastAt: number | null
}

export interface ChatGptApiCatalogDto {
  state: 'idle' | 'ready' | 'stale' | 'error'
  fetchedAt: number | null
  error: string | null
}

export interface ChatGptApiAccountSummaryDto extends PoolAccountSummaryDto {
  baseUrl: string
}

export interface ChatGptApiAccountInputDto {
  accountId?: string
  alias?: string
  baseUrl: string
  /** Required for a new account; omitted preserves the current key when editing. */
  apiKey?: string
}

export interface ChatGptApiStatusDto {
  providerId: typeof CHATGPT_API_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  storagePath: string
  baseUrl: string
  defaultBaseUrl: string
  accounts: ChatGptApiAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  models: readonly ChatGptApiModelDto[]
  contextWindowOverrides: Readonly<Record<string, number>>
  defaultReasoningEffort: ChatGptApiReasoningEffort | null
  reasoningSummary: ChatGptApiReasoningSummary | null
  verbosity: ChatGptApiVerbosity | null
  fastMode: boolean
  serverCompaction: boolean
  cacheTtl: ChatGptApiCacheTtl
  videoRead: boolean
  cacheStats: ChatGptApiCacheStatsDto
  catalog: ChatGptApiCatalogDto
  serving: boolean
  conflict: string | null
}

export interface ChatGptApiSettingsUpdateDto {
  enabled?: boolean
  /** null restores the default endpoint. */
  baseUrl?: string | null
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: ChatGptApiReasoningEffort | null
  reasoningSummary?: ChatGptApiReasoningSummary | null
  verbosity?: ChatGptApiVerbosity | null
  fastMode?: boolean
  serverCompaction?: boolean
  cacheTtl?: ChatGptApiCacheTtl
  videoRead?: boolean
}

export interface ChatGptApiConnectionDto {
  connected: boolean
  latencyMs: number
  checkedAt: number
  modelCount: number
  error?: string
}

export type ChatGptApiBaseUrlError = 'empty' | 'invalid' | 'scheme' | 'credentials' | 'query'
export type ChatGptApiBaseUrlResult = { ok: true; value: string } | { ok: false; reason: ChatGptApiBaseUrlError }

/**
 * Normalize a user endpoint to an origin plus optional path prefix. The request
 * layer appends /v1 itself, so a trailing /v1 is removed here.
 */
export function normalizeChatGptApiBaseUrl(input: unknown): ChatGptApiBaseUrlResult {
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'empty' }
  let url: URL
  try { url = new URL(input.trim()) } catch { return { ok: false, reason: 'invalid' } }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: 'scheme' }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' }
  if (url.search !== '' || url.hash !== '') return { ok: false, reason: 'query' }
  let pathname = url.pathname.replace(/\/+$/, '')
  if (/\/v1$/i.test(pathname)) pathname = pathname.slice(0, -3).replace(/\/+$/, '')
  return { ok: true, value: url.origin + pathname }
}

/** Join a normalized endpoint with a versioned API path. */
export function chatGptApiUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path
}
