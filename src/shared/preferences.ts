import { DEFAULT_VISIBLE_CODEX_MODEL_IDS } from './model-catalog.ts'
import { KEEP_PROXY_CREDENTIALS, LINE_PROXY_PROVIDER_IDS, SUBAGENT_ROLE_IDS } from './contracts.ts'
export { KEEP_PROXY_CREDENTIALS } from './contracts.ts'
import type {
  CodexOutputVerbosity,
  CodexReasoningSummary,
  LineProxyConfigDto,
  LineProxiesDto,
  LineProxyProviderId,
  ProxyMode,
  SearchProviderPreference,
  SubagentAllowParentForkByMainModelDto,
  SubagentRole,
  SubagentRoleModelsDto,
  SubagentModelRouteDto,
  SubagentModelsByMainModelDto,
  SubscriptionPreferencesDto,
} from './contracts.ts'

export { LINE_PROXY_PROVIDER_IDS } from './contracts.ts'
export type { LineProxiesDto, LineProxyConfigDto, LineProxyProviderId } from './contracts.ts'

export const PREFERENCES_NAMESPACE = 'dsh-chatgpt-subscription'

export const DEFAULT_PREFERENCES: Omit<SubscriptionPreferencesDto, 'writable'> = {
  enabled: true,
  quickQuotaVisible: false,
  fastMode: false,
  dotsEnabled: false,
  imageTools: false,
  videoRead: true,
  maxImageBytes: null,
  // The official client's transport for a ChatGPT sign-in; any failure falls back to HTTP.
  responsesWebSocket: true,
  outputVerbosity: null,
  reasoningSummary: 'auto',
  visibleModelIds: [...DEFAULT_VISIBLE_CODEX_MODEL_IDS],
  searchProvider: 'dsh',
  // An absent key means the catalog default, so restoring a default stores nothing.
  contextWindowOverrides: {},
  proxyMode: 'auto',
  customProxyUrl: null,
  // The host still honours environment/file NO_PROXY independently.
  noProxy: null,
  // An absent entry reads as `auto`, so untouched lines follow the system proxy.
  lineProxies: {},
  // Default keeps compaction on the conversation's own model.
  compactionRoute: null,
  compactionRoutes: {},
  subagentDefaultModels: [],
  subagentModelsByMainModel: {},
  subagentRoleModels: {},
  subagentDefaultAllowParentFork: false,
  subagentAllowParentForkByMainModel: {},
  swarmMaxActiveMembers: 6,
  swarmMaxDepth: 2,
}

export const SEARCH_PROVIDER_DSH: SearchProviderPreference = 'dsh'
export const SEARCH_PROVIDER_CODEX: SearchProviderPreference = 'codex'

export function isSearchProviderPreference(value: unknown): value is SearchProviderPreference {
  return value === SEARCH_PROVIDER_DSH || value === SEARCH_PROVIDER_CODEX
}

export function isCodexOutputVerbosity(value: unknown): value is CodexOutputVerbosity {
  return value === 'low' || value === 'medium' || value === 'high'
}

export function isCodexReasoningSummary(value: unknown): value is CodexReasoningSummary {
  return value === 'auto' || value === 'concise' || value === 'detailed' || value === 'none'
}

export function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'auto' || value === 'custom' || value === 'direct'
}

export const DEFAULT_LINE_PROXY: LineProxyConfigDto = { mode: 'auto', customProxyUrl: null }

/**
 * Bare `host:port` gains `http://`; blank becomes null, which makes a
 * `custom` line connect directly.
 */
export function normalizeLineProxyUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (/^https?:\/\//i.test(trimmed) || /^socks5?:\/\//i.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

export function normalizeLineProxyConfig(value: unknown): LineProxyConfigDto | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const mode = record['mode']
  if (!isProxyMode(mode)) return null
  const customProxyUrl = normalizeLineProxyUrl(record['customProxyUrl'])
  // A `custom` line without an address is a legal direct connection; every
  // other mode drops the address so a stale one cannot resurface.
  return { mode, customProxyUrl: mode === 'custom' ? customProxyUrl : null }
}

/**
 * Merge, not replace: saving one card must not rewrite others, and null resets
 * one line to `auto`. Unknown ids are refused so a typo cannot look saved.
 */
export function mergeLineProxies(current: LineProxiesDto | undefined, patch: unknown): LineProxiesDto | null {
  const record = asRecord(patch)
  if (record === undefined) return null
  const merged: LineProxiesDto = { ...current }
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const key = rawKey.trim()
    if (!isLineProxyProviderId(key)) return null
    if (rawValue === null) {
      delete merged[key]
      continue
    }
    const entry = asRecord(rawValue)
    if (entry === undefined) return null
    // The browser never receives proxy userinfo; a keep sentinel restores the host's stored value before normalization.
    const candidate = entry.customProxyUrl === KEEP_PROXY_CREDENTIALS
      ? { mode: entry.mode, customProxyUrl: current?.[key]?.customProxyUrl ?? null }
      : entry
    const normalized = normalizeLineProxyConfig(candidate)
    if (normalized === null) return null
    merged[key] = normalized
  }
  return merged
}

/** Proxy URL with userinfo removed, for Web DTOs. URLs without credentials stay byte-identical. */
export function maskProxyUrlCredentials(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  try {
    const url = new URL(value)
    if (url.username === '' && url.password === '') return value
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return null
  }
}

export function redactLineProxies(lineProxies: LineProxiesDto | undefined): LineProxiesDto {
  const out: LineProxiesDto = {}
  for (const line of LINE_PROXY_PROVIDER_IDS) {
    const entry = lineProxies?.[line]
    if (entry === undefined) continue
    const masked = maskProxyUrlCredentials(entry.customProxyUrl)
    const hadCredentials = masked !== (entry.customProxyUrl ?? null)
    out[line] = {
      mode: entry.mode,
      customProxyUrl: masked,
      ...(hadCredentials ? { customProxyUrlRedacted: true } : {}),
    }
  }
  return out
}

export function redactPreferencesForDto(prefs: SubscriptionPreferencesDto): SubscriptionPreferencesDto {
  return {
    ...prefs,
    customProxyUrl: maskProxyUrlCredentials(prefs.customProxyUrl),
    lineProxies: redactLineProxies(prefs.lineProxies),
  }
}

export function isLineProxyProviderId(value: unknown): value is LineProxyProviderId {
  return typeof value === 'string' && (LINE_PROXY_PROVIDER_IDS as readonly string[]).includes(value)
}

/**
 * Accepts comma- or whitespace-separated entries, trims and deduplicates
 * case-insensitively while preserving the user's first spelling and order.
 */
export function normalizeNoProxyList(value: string): string {
  const entries: string[] = []
  const seen = new Set<string>()
  for (const raw of value.split(/[,\s]+/)) {
    const entry = raw.trim()
    if (entry.length === 0) continue
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  return entries.join(', ')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** Stored documents are untrusted JSON, so this narrows rather than asserts. */
export function isSubagentModelRoute(value: unknown): value is SubagentModelRouteDto {
  const record = asRecord(value)
  if (record === undefined) return false
  return trimmedString(record['provider']) !== undefined && trimmedString(record['model']) !== undefined
}

/** Preserve order: it is what the settings card and `list_subagent_models` show. */
export function normalizeSubagentModelRoutes(value: unknown): SubagentModelRouteDto[] | null {
  if (!Array.isArray(value)) return null
  const routes: SubagentModelRouteDto[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isSubagentModelRoute(entry)) return null
    const provider = (entry.provider as string).trim()
    const model = (entry.model as string).trim()
    const key = `${provider}/${model}`
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ provider, model })
  }
  return routes
}

/**
 * Split at the FIRST slash so a model id containing one
 * (`deepseek/deepseek-v4.1-flash`) still round-trips.
 */
export function isValidMainModelKey(key: string): boolean {
  if (typeof key !== 'string') return false
  const trimmed = key.trim()
  const separator = trimmed.indexOf('/')
  if (separator <= 0) return false
  return trimmed.slice(separator + 1).length > 0
}

/**
 * Merge so one card can set or clear a main model without resending the rest;
 * null or [] clears an entry.
 */
export function mergeSubagentModelsByMainModel(
  current: SubagentModelsByMainModelDto | undefined,
  patch: unknown,
): SubagentModelsByMainModelDto | null {
  const patchRecord = asRecord(patch)
  if (patchRecord === undefined) return null
  const merged: SubagentModelsByMainModelDto = { ...current }
  for (const [rawKey, rawRoutes] of Object.entries(patchRecord)) {
    const key = rawKey.trim()
    if (!isValidMainModelKey(key)) return null
    if (rawRoutes === null || (Array.isArray(rawRoutes) && rawRoutes.length === 0)) {
      delete merged[key]
      continue
    }
    const routes = normalizeSubagentModelRoutes(rawRoutes)
    if (routes === null) return null
    merged[key] = routes
  }
  return merged
}

/** Merge one role at a time; null clears only that role's configured route. */
export function mergeSubagentRoleModels(
  current: SubagentRoleModelsDto | undefined,
  patch: unknown,
): SubagentRoleModelsDto | null {
  const patchRecord = asRecord(patch)
  if (patchRecord === undefined) return null
  const merged: SubagentRoleModelsDto = {}
  for (const [role, route] of Object.entries(current ?? {})) {
    if (!SUBAGENT_ROLE_IDS.includes(role as SubagentRole)) continue
    const normalized = normalizeSubagentModelRoutes([route])
    if (normalized?.length === 1) merged[role as SubagentRole] = normalized[0]
  }
  for (const [role, rawRoute] of Object.entries(patchRecord)) {
    if (!SUBAGENT_ROLE_IDS.includes(role as SubagentRole)) return null
    const id = role as SubagentRole
    if (rawRoute === null) {
      delete merged[id]
      continue
    }
    const normalized = normalizeSubagentModelRoutes([rawRoute])
    if (normalized?.length !== 1) return null
    merged[id] = normalized[0]
  }
  return merged
}

export function subagentModelsForMainModel(
  byMainModel: SubagentModelsByMainModelDto | undefined,
  provider: string | undefined,
  model: string | undefined,
): SubagentModelRouteDto[] | undefined {
  if (byMainModel === undefined || provider === undefined || model === undefined) return undefined
  if (provider.length === 0 || model.length === 0) return undefined
  const routes = byMainModel[`${provider}/${model}`]
  return routes === undefined || routes.length === 0 ? undefined : routes
}

/** A boolean is an explicit override; null clears back to the global default. */
export function mergeSubagentAllowParentForkByMainModel(
  current: SubagentAllowParentForkByMainModelDto | undefined,
  patch: unknown,
): SubagentAllowParentForkByMainModelDto | null {
  const patchRecord = asRecord(patch)
  if (patchRecord === undefined) return null
  const merged: SubagentAllowParentForkByMainModelDto = {}
  if (current !== undefined) {
    for (const [k, v] of Object.entries(current)) {
      if (typeof v === 'boolean' && isValidMainModelKey(k)) merged[k.trim()] = v
    }
  }
  for (const [rawKey, rawValue] of Object.entries(patchRecord)) {
    const key = rawKey.trim()
    if (!isValidMainModelKey(key)) return null
    if (rawValue === null) {
      delete merged[key]
      continue
    }
    if (typeof rawValue !== 'boolean') return null
    merged[key] = rawValue
  }
  return merged
}

export function subagentAllowParentForkForMainModel(
  byMainModel: Readonly<Record<string, boolean>> | undefined,
  defaultAllow: boolean | undefined,
  provider: string | undefined,
  model: string | undefined,
): boolean {
  if (byMainModel !== undefined && provider !== undefined && model !== undefined
    && provider.length > 0 && model.length > 0) {
    const specific = byMainModel[`${provider}/${model}`]
    if (typeof specific === 'boolean') return specific
  }
  return defaultAllow === true
}

export { isCompactionRouteTarget } from './compaction-route.ts'
