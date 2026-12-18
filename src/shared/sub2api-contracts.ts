import type { AccountRotationStrategy, PoolAccountSummaryDto } from './account-pool-contracts.ts'
import type { AccountProtocolMode } from './protocol-preference.ts'

/** Public host/client contract for the self-hosted Sub2API gateway line. No API key crosses this boundary. */
export const SUB2API_PROVIDER_ID = 'sub2api'
export const SUB2API_PROVIDER_NAME = 'Sub2API'
export const SUB2API_ROUTE_PREFIX = '/sub2api/api'
/** Sub2API's documented local default; every deployment can point elsewhere. */
export const SUB2API_DEFAULT_BASE_URL = 'http://127.0.0.1:8080'
export const SUB2API_IMAGE_TOOL_NAME = 'sub2api_generate_image'

export const SUB2API_PROTOCOLS = ['responses', 'chat', 'messages', 'gemini'] as const
export type Sub2ApiResolvedProtocol = typeof SUB2API_PROTOCOLS[number]
/** Line-wide default; `auto` routes every model by the protocol declared in its catalog row. */
export type Sub2ApiProtocol = 'auto' | Sub2ApiResolvedProtocol

/** Reasoning levels this line can send as a default; `persistent` stays a per-turn mode. */
export const SUB2API_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type Sub2ApiReasoningEffort = typeof SUB2API_REASONING_EFFORTS[number]
export function isSub2ApiReasoningEffort(value: unknown): value is Sub2ApiReasoningEffort {
  return typeof value === 'string' && (SUB2API_REASONING_EFFORTS as readonly string[]).includes(value)
}

export type Sub2ApiBaseUrlError = 'empty' | 'invalid' | 'scheme' | 'credentials' | 'query'
export type Sub2ApiBaseUrlResult = { ok: true; value: string } | { ok: false; reason: Sub2ApiBaseUrlError }

/** Normalize a Sub2API deployment URL to an origin plus optional path prefix. Sub2API exposes its
 * OpenAI-compatible gateway under `/v1`, so a user who copies that base URL is accepted and the
 * trailing `/v1` is dropped: every request this line builds appends the documented path itself. Plain
 * HTTP is allowed because a self-hosted LAN deployment is a legitimate setup; credentials, query
 * strings and fragments are refused because they would silently rewrite the request. */
export function normalizeSub2ApiBaseUrl(input: unknown): Sub2ApiBaseUrlResult {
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

/** Join a normalized deployment URL with one documented gateway path. */
export function sub2ApiUrl(baseUrl: string, pathname: string): string {
  return baseUrl.replace(/\/+$/, '') + pathname
}

/** One model as the settings card renders it. */
export interface Sub2ApiModelDto {
  id: string
  name: string
  /** Wire protocol this catalog row uses when the account is set to auto. */
  protocol: Sub2ApiResolvedProtocol
  /** One quiet line: context, image support and whether a reasoning ladder exists. */
  hint: string
  enabled: boolean
  contextWindow: number
  defaultContextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  reasoningEfforts: readonly string[]
  defaultReasoningEffort: string | null
  vendor: string | null
}

export interface Sub2ApiCatalogDto {
  state: 'idle' | 'ready' | 'stale' | 'error'
  fetchedAt: number | null
  error: string | null
  count: number
}

/** Process-local accounting; cache writes stay separate from cache reads. */
export interface Sub2ApiCacheStatsDto {
  requests: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  lastAt: number | null
}

/** One pooled key and the deployment it belongs to. Never carries the key. */
export interface Sub2ApiAccountSummaryDto extends PoolAccountSummaryDto {
  baseUrl: string
  /** Selected mode; `auto` routes every catalog model by its own protocol. */
  protocol: Sub2ApiProtocol
}

export interface Sub2ApiStatusDto {
  providerId: typeof SUB2API_PROVIDER_ID
  enabled: boolean
  authenticated: boolean
  storagePath: string
  accounts: Sub2ApiAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  /** Line default, merged with explicit per-account overrides below. */
  protocol: Sub2ApiProtocol
  /** Explicit account modes plus legacy credential protocol values not overridden by an explicit entry. */
  accountProtocols: Readonly<Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>>>
  /** Per-account opt-in for local video reading; missing means off. */
  accountVideoRead: Readonly<Record<string, boolean>>
  models: readonly Sub2ApiModelDto[]
  imageModel: string | null
  imageTools: boolean
  contextWindowOverrides: Readonly<Record<string, number>>
  defaultReasoningEffort: Sub2ApiReasoningEffort | null
  catalog: Sub2ApiCatalogDto
  cacheStats: Sub2ApiCacheStatsDto
  serving: boolean
  conflict: string | null
}

export interface Sub2ApiSettingsUpdateDto {
  enabled?: boolean
  protocol?: Sub2ApiProtocol
  accountProtocols?: Record<string, AccountProtocolMode<Sub2ApiResolvedProtocol>>
  accountVideoRead?: Record<string, boolean>
  /** An empty array is an explicit all-off selection; null is not accepted by a patch. */
  enabledModelIds?: string[]
  contextWindowOverrides?: Record<string, number | null>
  defaultReasoningEffort?: Sub2ApiReasoningEffort | null
  imageModel?: string | null
  imageTools?: boolean
}

export interface Sub2ApiConnectionDto {
  connected: boolean
  latencyMs: number
  checkedAt: number
  modelCount: number
  error?: string
}

export interface Sub2ApiAccountInputDto {
  accountId?: string
  alias?: string
  baseUrl: string
  /** Required for a new account; omitted preserves the current key when editing. */
  apiKey?: string
  /** Legacy inline selection: translated into the account override table and never persisted in credentials. */
  protocol?: Sub2ApiProtocol
}
