/**
 * Static facts from the local pi-ai wire/OAuth implementation and model snapshot.
 * Subscription auth is an OAuth bearer, not an API key; server model entitlement is
 * owned by GET /v1/models and the account plan.
 */

import { setClaudeCodeVersionPin } from '../_claude-shared/claude-code-version.ts'

/** Provider id registered with DSH. */
export const PROVIDER_ID = 'claude-subscription'
/** Display name for the settings surface and the model picker. */
export const PROVIDER_NAME = 'Claude（订阅）'

/** Host serving both the Messages API and the subscription's own OAuth routes. */
export const API_BASE = 'https://api.anthropic.com'

/**
 * `?beta=true` selects the subscription beta route; dropping it changes the
 * endpoint that answers, not just caching.
 */
export const MESSAGES_PATH = '/v1/messages?beta=true'
/** Model listing. The authority on what this account can actually call. */
export const MODELS_PATH = '/v1/models'
/** Subscription usage meters (the 5-hour and 7-day windows). */
export const USAGE_PATH = '/api/oauth/usage'

/**
 * The claude.ai authorization host, which is what makes the token a subscription
 * credential. The Console host mints API-key grants and is deliberately unused.
 * Overridable via {@link oauthAuthorizeUrl}.
 */
export const OAUTH_AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize'
/** Token endpoint for both the authorization-code grant and refresh. */
export const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'

/**
 * Manual-paste redirect for machines that cannot complete loopback (headless,
 * remote shell, another browser profile). The host only accepts registered URIs.
 */
export const OAUTH_MANUAL_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'

/**
 * Public OAuth client id, not a secret; PKCE protects the exchange. The host
 * rejects unknown client ids before the user is asked to authorize.
 */
export const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'

/**
 * `user:inference` makes the token usable on /v1/messages; `user:profile` is
 * required by the usage endpoint. A narrower set authenticates but cannot serve
 * this provider.
 */
export const OAUTH_SCOPES = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'

/**
 * Refresh subset of {@link OAUTH_SCOPES}. Re-asking for `org:create_api_key` yields
 * `invalid_scope`; recorded scopes win when present.
 */
export const OAUTH_REFRESH_FALLBACK_SCOPES = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'

/** Required on every subscription-authenticated request; betas accumulate per request. */
export const OAUTH_BETA = 'oauth-2025-04-20'
/** Identity beta pairing with the Claude Code system prompt and version headers. */
export const CLAUDE_CODE_BETA = 'claude-code-20250219'
/** Lets thinking blocks interleave with tool use across a multi-turn loop. */
export const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'
/** One-hour cache TTL is a licensed capability; without this beta a 1h marker is refused. */
export const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11'
/**
 * The official client uses 1h for the main conversation while it draws included
 * plan usage, then 5m once requests bill as credits. 1h writes cost 1.25x, so a
 * short session pays more; the user may override the tier.
 */
export type ClaudeCacheTtl = '5m' | '1h'
/** TTL the official subscription client uses for its main conversation. */
export const CLAUDE_SUBSCRIPTION_CACHE_TTL: ClaudeCacheTtl = '1h'
/** The plain marker, i.e. the default five-minute tier. */
export const CLAUDE_DEFAULT_CACHE_TTL: ClaudeCacheTtl = '5m'
/** Tier the official client uses outside the main conversation: subagents and auxiliary requests. */
export const CLAUDE_SUBAGENT_CACHE_TTL: ClaudeCacheTtl = '5m'

/** A cache marker for one tier. Absent `ttl` means the five-minute default. */
export function cacheControlFor(ttl: ClaudeCacheTtl): { type: 'ephemeral'; ttl: ClaudeCacheTtl } {
  return { type: 'ephemeral', ttl }
}

/** Whether a stored preference names a tier this line can send. */
export function isClaudeCacheTtl(value: unknown): value is ClaudeCacheTtl {
  return value === '5m' || value === '1h'
}
/**
 * `thinking.block_binding` without this beta is a 400 on every request. The
 * mid-convo thinking form always sends that field, so it must carry the beta.
 */
export const THINKING_BINDING_CONTROLS_BETA = 'thinking-binding-controls-2026-08-01'

/**
 * Tool changes inside a role:system message are a beta shape; without this marker
 * the blocks are an unknown content type. The dated name versions the shape.
 */
export const INLINE_TOOLS_BETA = 'inline-tools-2026-09-15'

/** Anthropic protocol revision sent as `anthropic-version`. */
export const ANTHROPIC_VERSION = '2023-06-01'

/** Client version this route claims on the subscription gateway. */
export const CLAUDE_CLI_VERSION = '2.1.330'

/**
 * Default loopback callback port. It is part of the redirect URI and must be one
 * the client is registered for; {@link CALLBACK_PORT_ATTEMPTS} exists because it
 * may be unusable on a given boot.
 */
export const DEFAULT_CALLBACK_PORT = 53692

/**
 * Probe 1024 ports from the default: Windows can reserve long runs, and ending inside
 * one silently forces manual login. Binds are cheap and stop at the first free port.
 */
export const CALLBACK_PORT_ATTEMPTS = 1024

/** Path of the loopback callback the browser is redirected to. */
export const CALLBACK_PATH = '/callback'

/**
 * Idle ceiling for a stream, strictly below the transport's 300s timeout. See
 * host/common/idle-watchdog.ts for the measured basis.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
/**
 * Separate ceiling before the first value. A large prefill may take longer than
 * the inter-chunk idle budget; this is not a whole-response deadline.
 */
export const STREAM_FIRST_OUTPUT_TIMEOUT_MS = 360_000
/** Failure code the adapter reports for that stall. */
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'
/** Ceiling for a model-listing or usage fetch. */
export const DISCOVERY_TIMEOUT_MS = 20_000
/**
 * Model-listing ceiling, tighter than the usage read. The official client allows
 * 3s and a slow gateway fails discovery silently; a timeout degrades to the
 * shipped table rather than blocking the model picker.
 */
export const MODELS_DISCOVERY_TIMEOUT_MS = 3_000
/**
 * Whole-request ceiling for a NON-streaming chat call only. An absolute timeout
 * on a stream kills long thinking mid-answer; stream liveness belongs to
 * STREAM_IDLE_TIMEOUT_MS, which resets on every chunk.
 */
export const CHAT_TIMEOUT_MS = 300_000
/** How long a usage reading is served from cache before it is refetched. */
export const QUOTA_CACHE_TTL_MS = 120_000
/** How long a usage reading keeps answering while refreshes fail behind it. */
export const QUOTA_FULL_REFRESH_MS = 300_000
/** How long a model listing is served from cache. */
export const CATALOG_CACHE_TTL_MS = 1_800_000
/** How long a sign-in may stay open before it is abandoned. */
export const LOGIN_TIMEOUT_MS = 600_000

/** Output cap requested when the caller states none. */
export const DEFAULT_MAX_TOKENS = 32_768
/**
 * Fallback context window. Too large is rejected outright; too small only compacts
 * earlier, so 200K is the conservative choice for unknown Claude ids.
 */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/**
 * Honest product identity in User-Agent. The wire vocabulary is Anthropic's, but
 * this route does not impersonate a client it is not.
 */
export const PLUGIN_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/**
 * Anthropic reports the real condition in `error.type` while HTTP status stays
 * coarse, so classification reads the body and falls back to status only when the
 * body is unreadable. Values are exact wire strings, never fuzzy-matched.
 */
export const ERROR_TYPE = {
  /** 401 — the credential is absent, malformed, or expired. Re-signing in fixes it. */
  AUTHENTICATION: 'authentication_error',
  /** 403 — the credential is valid but the account may not use this resource. */
  PERMISSION: 'permission_error',
  /** 400 — the request itself is malformed or carries an unsupported parameter. */
  INVALID_REQUEST: 'invalid_request_error',
  /** 429 — request-rate or usage-window limit. The body may name a reset instant. */
  RATE_LIMIT: 'rate_limit_error',
  /** 529 — transient capacity shortage; retrying is the whole remedy. */
  OVERLOADED: 'overloaded_error',
  /** 404 — unknown model id or unknown resource. */
  NOT_FOUND: 'not_found_error',
  /** 500 — an unexpected server-side failure. */
  API: 'api_error',
  /** 413 — the request body exceeds the maximum size, independent of token count. */
  REQUEST_TOO_LARGE: 'request_too_large',
} as const

export type ClaudeErrorType = (typeof ERROR_TYPE)[keyof typeof ERROR_TYPE]

/**
 * Detail code for an outdated client version. It arrives inside an ordinary
 * invalid_request_error, not as its own `error.type`.
 */
export const ERROR_CODE_CLIENT_VERSION_TOO_OLD = 'claude_code_version_too_old'

/** Every error type this line recognizes, for validation and tests. */
export const CLAUDE_ERROR_TYPES: readonly ClaudeErrorType[] = Object.values(ERROR_TYPE)

/** Whether a wire string is one of the error types this line classifies. */
export function isClaudeErrorType(value: unknown): value is ClaudeErrorType {
  return typeof value === 'string' && (CLAUDE_ERROR_TYPES as readonly string[]).includes(value)
}

/** In-process override set by {@link setClaudeCliVersion}. */
let cliVersionOverride: string | null = null

/**
 * Resolution order: in-process pin, then DSH_CLAUDE_CLI_VERSION, then the shipped
 * baseline. The pin reacts to claude_code_version_too_old without a restart.
 */
export function claudeCliVersion(): string {
  const configured = (cliVersionOverride ?? process.env.DSH_CLAUDE_CLI_VERSION ?? '').trim()
  return configured === '' ? CLAUDE_CLI_VERSION : configured
}

/** Pin the reported client version; null or blank clears it. */
export function setClaudeCliVersion(value: string | null): void {
  const normalized = (value ?? '').trim()
  cliVersionOverride = normalized === '' ? null : normalized
  setClaudeCodeVersionPin(normalized)
}

/**
 * Compare dotted numeric versions for a pre-flight floor check. The comparison is
 * total and never throws: missing or non-numeric segments compare as 0, leading
 * zeros are decimal, and an optional leading `v` is ignored. Only the sign matters.
 */
export function compareDottedVersions(left: string, right: string): number {
  const a = versionSegments(left)
  const b = versionSegments(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * An absent floor means "no known floor" and never blocks. A malformed version on
 * either side is refused, the conservative direction for a server-enforced floor.
 */
export function meetsDottedVersionFloor(version: string, floor?: string): boolean {
  if (floor === undefined || floor.trim() === '') return true
  if (!isDottedVersion(version)) return false
  return compareDottedVersions(version, floor) >= 0
}

/** Whether a string is a run of dot-separated decimal segments (an optional leading `v`). */
function isDottedVersion(value: string): boolean {
  const trimmed = value.trim().replace(/^v/i, '')
  return /^\d+(\.\d+)*$/.test(trimmed)
}

/** Numeric segments of a dotted version; a non-numeric or absent segment is 0. */
function versionSegments(value: string): number[] {
  const trimmed = value.trim().replace(/^v/i, '')
  if (trimmed === '') return [0]
  return trimmed.split('.').map((segment) => {
    const digits = /^\d+$/.test(segment.trim()) ? segment.trim() : ''
    if (digits === '') return 0
    const parsed = Number.parseInt(digits, 10)
    return Number.isFinite(parsed) ? parsed : 0
  })
}

/**
 * Authorization endpoint. The flow has moved hosts before, so an env override
 * allows recovery without a republish, mirroring the Kimi line.
 */
export function oauthAuthorizeUrl(): string {
  const override = (process.env.DSH_CLAUDE_OAUTH_AUTHORIZE_URL ?? '').trim()
  return override === '' ? OAUTH_AUTHORIZE_URL : override
}

/** Loopback redirect URI the authorization host is told to return to. */
export function loopbackRedirectUri(port: number = DEFAULT_CALLBACK_PORT): string {
  return 'http://localhost:' + port + CALLBACK_PATH
}
