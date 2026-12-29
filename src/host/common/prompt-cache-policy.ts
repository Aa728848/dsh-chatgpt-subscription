import { isRecord } from './json-utils.ts'
/**
 * Explicit prompt-cache facts per provider. A cache-read counter does not prove
 * cache keys, affinity or keepalive support; missing evidence disables that
 * behaviour, and an override must supply its required facts too.
 */

export type PromptCacheMode = 'automatic' | 'explicit' | 'none'
export type PromptCacheScope = 'account' | 'shared' | 'unknown'
export type ColdStartMode = 'off' | 'in-flight' | 'warm'

export interface PromptCachePolicy {
  readonly mode: PromptCacheMode
  readonly scope: PromptCacheScope
  readonly ttlMs?: number
  /** Idle point at which wait keepalive is decided; defaults to ttlMs minus five minutes. */
  readonly warmupMs?: number
  readonly staticPrefix: boolean
  readonly coldStart: ColdStartMode
  readonly stickyImages: boolean
  readonly affinity: boolean
  readonly waitWarmup: boolean
  readonly hint: boolean
  /** Keepalive during background jobs too; meaningful only with waitWarmup. */
  readonly waitJobs?: boolean
}

export type PromptCacheOverride = Partial<Omit<PromptCachePolicy, 'ttlMs'>> & { ttlMs?: number }
export type PromptCacheOverrides = Readonly<Record<string, PromptCacheOverride>>

const MINUTE_MS = 60_000
const MAX_CACHE_TTL_MS = 30 * 24 * 60 * MINUTE_MS

const DISABLED: PromptCachePolicy = Object.freeze({
  mode: 'none',
  scope: 'unknown',
  staticPrefix: false,
  coldStart: 'off',
  stickyImages: false,
  affinity: false,
  waitWarmup: false,
  waitJobs: false,
  hint: false,
})

function policy(input: PromptCachePolicy): PromptCachePolicy {
  return Object.freeze({ ...input, waitJobs: input.waitJobs ?? false })
}

/**
 * Route ids whose facts live under another entry: the harness routes
 * `claude-subscription` while its policy is keyed `claude`.
 */
const POLICY_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'claude-subscription': 'claude',
})

export const PROMPT_CACHE_POLICIES: Readonly<Record<string, PromptCachePolicy>> = Object.freeze({
  'kimi-code': policy({
    mode: 'automatic', scope: 'account', ttlMs: 25 * MINUTE_MS,
    staticPrefix: true, coldStart: 'warm', stickyImages: true,
    affinity: true, waitWarmup: true, hint: true,
    waitJobs: true,
  }),
  'codex-chatgpt': policy({
    mode: 'automatic', scope: 'unknown', staticPrefix: true, coldStart: 'in-flight',
    stickyImages: false, affinity: false, waitWarmup: false, hint: false,
  }),
  'step-code': policy({
    mode: 'automatic', scope: 'unknown', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: false,
    affinity: false, waitWarmup: false, hint: true,
  }),
  // Keepalive only on the 1h tier, gated by the lifetime the request actually
  // wrote. coldStart stays in-flight; hint/affinity stay false.
  claude: policy({
    mode: 'explicit', scope: 'unknown', staticPrefix: true, coldStart: 'in-flight',
    stickyImages: true, affinity: false, waitWarmup: true, hint: false,
    ttlMs: 60 * MINUTE_MS, waitJobs: true,
  }),
  // MiniMax caches prefixes server-side; M3/M3.1/M4 reject explicit `cache_control`.
  // The M4 route measured about 30 minutes through Qoder; keep that TTL and decide
  // the keepalive at Kimi's 20-minute point instead of five minutes early.
  'minimax-code': policy({
    mode: 'automatic', scope: 'unknown', ttlMs: 30 * MINUTE_MS, warmupMs: 20 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: true,
    affinity: false, waitWarmup: true, hint: false, waitJobs: true,
  }),
  'glm-coding-plan': policy({ ...DISABLED, mode: 'automatic' }),
  'command-code': policy({ ...DISABLED, mode: 'automatic' }),
  'cline-pass': policy({ ...DISABLED, mode: 'automatic' }),
  // Qoder keeps the conversation on one account and session id; its M4 route
  // measured the same 30-minute lifetime, so it uses the same 20-minute point.
  qoder: policy({
    ...DISABLED, mode: 'automatic', ttlMs: 30 * MINUTE_MS, warmupMs: 20 * MINUTE_MS,
    coldStart: 'in-flight', waitWarmup: true, waitJobs: true,
  }),
  opendesign: policy({ ...DISABLED, mode: 'automatic' }),
  'workbuddy-subscription': policy({ ...DISABLED, mode: 'automatic' }),
  ollama: DISABLED,
  'qianwen-token-plan': policy({
    mode: 'explicit', scope: 'account', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'warm', stickyImages: true,
    affinity: false, waitWarmup: false, hint: true,
  }),
  // Gateway routing hints are not a local pool, measured TTL or prewarm reason.
  relayone: policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  // Explicit mapper breakpoints; no pool affinity, prewarm or hints. History is
  // append-only: reordering defeats block replay. Keepalive only on the 1h tier,
  // gated by the written lifetime; the idle clock starts at issuance.
  'claude-api': policy({
    mode: 'explicit', scope: 'unknown', staticPrefix: false, coldStart: 'in-flight',
    stickyImages: false, affinity: false, waitWarmup: true, hint: false,
    ttlMs: 60 * MINUTE_MS, waitJobs: true,
  }),
  // Session-based cache routing documented, but no local TTL or prewarm contract.
  'opencode-go': policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  // Server-side prompt caching; no local TTL, prewarm or hint contract.
  copilot: policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  // Ark caches automatically with no published TTL; 5m only drives the warmup
  // heuristic and composer hint, matching the adapter's assumed TTL.
  'volcengine-ark': policy({
    mode: 'automatic', scope: 'unknown', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: false,
    affinity: false, waitWarmup: false, hint: true,
  }),
  // No published TTL; 5m only drives the warmup heuristic and composer hint.
  'qianfan-token-plan': policy({
    mode: 'automatic', scope: 'unknown', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: false,
    affinity: false, waitWarmup: false, hint: true,
  }),
  // Same shape as Qianfan.
  longcat: policy({
    mode: 'automatic', scope: 'unknown', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: false,
    affinity: false, waitWarmup: false, hint: true,
  }),
  // No local TTL, prewarm or hint contract: only automatic mode and a static
  // prefix are claimed.
  'xiaomi-mimo': policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  'tencent-tokenhub': policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  'alibaba-token-plan': policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  'opencode-zen': policy({ ...DISABLED, mode: 'automatic', staticPrefix: true }),
  // xAI caches identical prefixes automatically and recommends a stable
  // conversation id for affinity; no TTL or write API is documented.
  grok: policy({
    mode: 'automatic', scope: 'account', ttlMs: 5 * MINUTE_MS,
    staticPrefix: true, coldStart: 'in-flight', stickyImages: false,
    affinity: true, waitWarmup: false, hint: true,
  }),
  // Stable prompt_cache_key and session-affinity header, but no client TTL or
  // warmup contract; keep affinity and leave TTL/warmup/hint off.
  sub2api: policy({
    ...DISABLED, mode: 'automatic', scope: 'account', staticPrefix: true, affinity: true,
  }),
  // OpenAI caches prefixes automatically; newer models expose TTL options, and the
  // adapter pins a session to its last account so failover keeps that cache.
  'chatgpt-api': policy({
    ...DISABLED, mode: 'automatic', scope: 'account', staticPrefix: true, affinity: true,
  }),
  // Stable prompt_cache_key plus Chat-Id/Session-Id affinity; no documented
  // client-side TTL, warmup or hit-rate contract.
  codearts: policy({
    ...DISABLED, mode: 'automatic', scope: 'account', staticPrefix: true, affinity: true,
  }),
  // Gateway-managed markers plus a hashed session-affinity header; actual cache TTL is not published.
  'vercel-token-pass': policy({
    ...DISABLED, mode: 'automatic', scope: 'account', staticPrefix: true, affinity: true,
  }),
  // Experimental raw remote-sandbox bridge exposes no cache contract; declare none honestly.
  composio: policy({ ...DISABLED, mode: 'none', scope: 'unknown' }),
  // The Cookie line exposes no cache fields, TTL, hit accounting, or affinity evidence.
  'doubao-work': DISABLED,
})

const OVERRIDE_KEYS = new Set([
  'mode', 'scope', 'ttlMs', 'warmupMs', 'staticPrefix', 'coldStart', 'stickyImages',
  'affinity', 'waitWarmup', 'hint',
  'waitJobs',
])
const BOOLEAN_KEYS = ['staticPrefix', 'stickyImages', 'affinity', 'waitWarmup', 'hint', 'waitJobs'] as const

/** Reject unknown keys instead of silently dropping an override. */
export function parsePromptCacheOverride(provider: string, value: unknown): PromptCacheOverride {
  if (!isRecord(value)) throw new Error(`prompt cache policy for "${provider}" must be an object`)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!OVERRIDE_KEYS.has(key)) throw new Error(`prompt cache policy for "${provider}" has unknown field "${key}"`)
    if (entry === undefined) continue
    if (key === 'mode') {
      if (entry !== 'automatic' && entry !== 'explicit' && entry !== 'none') throw new Error(`invalid prompt cache mode for "${provider}"`)
    } else if (key === 'scope') {
      if (entry !== 'account' && entry !== 'shared' && entry !== 'unknown') throw new Error(`invalid prompt cache scope for "${provider}"`)
    } else if (key === 'coldStart') {
      if (entry !== 'off' && entry !== 'in-flight' && entry !== 'warm') throw new Error(`invalid cold-start mode for "${provider}"`)
    } else if (key === 'ttlMs' || key === 'warmupMs') {
      if (!Number.isSafeInteger(entry) || (entry as number) <= 0 || (entry as number) > MAX_CACHE_TTL_MS) {
        throw new Error(`prompt cache ${key} for "${provider}" must be a positive safe integer no greater than ${MAX_CACHE_TTL_MS}`)
      }
    } else if ((BOOLEAN_KEYS as readonly string[]).includes(key) && typeof entry !== 'boolean') {
      throw new Error(`prompt cache ${key} for "${provider}" must be boolean`)
    }
    out[key] = entry
  }
  return out as PromptCacheOverride
}

/** Undefined means no overrides. */
export function parsePromptCacheOverrides(value: unknown): PromptCacheOverrides {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error('promptCacheOverrides must be an object keyed by provider id')
  const out: Record<string, PromptCacheOverride> = {}
  for (const [provider, override] of Object.entries(value)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) throw new Error(`invalid prompt cache provider id "${provider}"`)
    out[provider] = parsePromptCacheOverride(provider, override)
  }
  return Object.freeze(out)
}

function validateResolved(provider: string, value: PromptCachePolicy): PromptCachePolicy {
  if (value.mode === 'none') return policy({ ...DISABLED })
  const requiresTtl = value.coldStart === 'warm' || value.waitWarmup || value.hint
  if (requiresTtl && value.ttlMs === undefined) {
    throw new Error(`prompt cache policy for "${provider}" needs a measured ttlMs for warm/waitWarmup/hint`)
  }
  if (value.warmupMs !== undefined) {
    if (value.ttlMs === undefined) throw new Error(`prompt cache warmupMs for "${provider}" needs a ttlMs`)
    if (value.warmupMs >= value.ttlMs) throw new Error(`prompt cache warmupMs for "${provider}" must be less than ttlMs`)
  }
  if (value.affinity && value.scope !== 'account') {
    throw new Error(`prompt cache affinity for "${provider}" needs scope:"account"`)
  }
  return policy(value)
}

function ownPolicy(key: string): PromptCachePolicy | undefined {
  return Object.prototype.hasOwnProperty.call(PROMPT_CACHE_POLICIES, key) ? PROMPT_CACHE_POLICIES[key] : undefined
}

function ownAlias(key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(POLICY_ID_ALIASES, key) ? POLICY_ID_ALIASES[key] : undefined
}

export function promptCachePolicyKey(provider: string): string {
  return ownPolicy(provider) === undefined ? ownAlias(provider) ?? provider : provider
}

export function promptCachePolicyOf(provider: string, override?: PromptCacheOverride): PromptCachePolicy {
  const alias = ownAlias(provider)
  const base = ownPolicy(provider) ?? (alias !== undefined ? ownPolicy(alias) : undefined) ?? DISABLED
  const parsed = override === undefined ? undefined : parsePromptCacheOverride(provider, override)
  const merged = { ...base, ...parsed }
  // A deployment that moves the TTL must not inherit a warmup point measured
  // for the built-in lifetime; only an explicit warmupMs survives the move.
  const warmupMs = parsed?.ttlMs !== undefined && parsed.warmupMs === undefined
    ? undefined
    : merged.warmupMs
  return validateResolved(provider, { ...merged, warmupMs })
}

export function resolvePromptCachePolicies(overrides?: unknown): Readonly<Record<string, PromptCachePolicy>> {
  const parsed = parsePromptCacheOverrides(overrides)
  const providers = new Set([...Object.keys(PROMPT_CACHE_POLICIES), ...Object.keys(parsed)])
  const out: Record<string, PromptCachePolicy> = {}
  for (const provider of providers) {
    const ownOverride = Object.prototype.hasOwnProperty.call(parsed, provider) ? parsed[provider] : undefined
    out[provider] = promptCachePolicyOf(provider, ownOverride)
  }
  return Object.freeze(out)
}

export type PromptCacheConfigField<T> = T | { get(): T | undefined } | undefined

export function readPromptCacheConfigField<T>(field: PromptCacheConfigField<T>): T | undefined {
  if (field !== null && typeof field === 'object' && typeof (field as { get?: unknown }).get === 'function') {
    return (field as { get(): T | undefined }).get()
  }
  return field as T | undefined
}
