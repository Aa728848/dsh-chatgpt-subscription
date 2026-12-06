
import { createHash } from 'node:crypto'
import type { MinimaxCodeReasoningEffort, MinimaxCodeRegion } from '../../../shared/minimax-code-contracts.ts'
import { MINIMAX_CODE_PROVIDER_ID, MINIMAX_CODE_PROVIDER_NAME } from '../../../shared/minimax-code-contracts.ts'

export const PROVIDER_ID = MINIMAX_CODE_PROVIDER_ID
export const PROVIDER_NAME = MINIMAX_CODE_PROVIDER_NAME

/** Message ids of the adapter-captured signed exemplar; shared by its producer and the wire mapper. */
export const MINIMAX_SIGNED_SEED_ID_PREFIX = 'dsh-signed-reasoning-seed-'

/**
 * Public OAuth client id; no secret, as RFC 8628 device flows assume.
 */
export const MINIMAX_CODE_CLIENT_ID = 'mcode-public'

/** Scope the subscription token is issued for. */
export const MINIMAX_CODE_SCOPE = 'agent.default'
/** Audience the subscription token is issued for. */
export const MINIMAX_CODE_AUDIENCE = 'agent-backend'

/**
 * Build-environment segment of the on-disk credential path.
 */
export const MINIMAX_CODE_BUILD_ENV = 'prod'

/** Host set per region. cn is the measured pair; global mirrors it on the .io domain. */
export const REGION_HOSTS: Record<MinimaxCodeRegion, { account: string; agent: string }> = {
  cn: {
    account: 'https://account.minimax.cn',
    agent: 'https://agent.minimax.cn',
  },
  global: {
    account: 'https://account.minimax.io',
    agent: 'https://agent.minimax.io',
  },
}

/**
 * Token Plan usage path used by the official MiniMax Code client; the platform `/v1/token_plan/remains`
 * route rejects `mcode-public` credentials.
 */
export const TOKEN_PLAN_REMAINS_PATH = '/v1/api/openplatform/coding_plan/remains'

/**
 * Measured usage hosts, API hosts first; the winner is remembered.
 * `api.minimaxi.com` is a measured fallback; `api.minimax.io` rejects this path.
 */
export const QUOTA_HOST_CANDIDATES: Record<MinimaxCodeRegion, readonly string[]> = {
  cn: ['https://api.minimax.cn', 'https://api.minimaxi.com'],
  global: ['https://api.minimax.io'],
}

/**
 * First-party attribution headers are off by default because claiming to be the official app risks suspension.
 * Set `DSH_MINIMAX_CODE_QUOTA_ATTRIBUTION=1` to opt in.
 */
export const QUOTA_CLIENT_ATTRIBUTION = false

/** Whether the caller opted in to sending the first-party attribution headers. */
export function quotaAttributionEnabled(): boolean {
  return (process.env.DSH_MINIMAX_CODE_QUOTA_ATTRIBUTION || '').trim() === '1'
}

/**
 * Usage hosts for one region, in order; `DSH_MINIMAX_CODE_QUOTA_HOST` pins one.
 */
export function quotaHostCandidates(region: MinimaxCodeRegion): string[] {
  const override = (process.env.DSH_MINIMAX_CODE_QUOTA_HOST || '').trim()
  if (override !== '') return [override.replace(/\/+$/, '')]
  return [...QUOTA_HOST_CANDIDATES[region]]
}

/** Fully qualified usage URL for one host. */
export function tokenPlanRemainsUrl(host: string): string {
  return host.replace(/\/+$/, '') + TOKEN_PLAN_REMAINS_PATH
}

/** Device authorization endpoint (RFC 8628 section 3.1). */
export const DEVICE_CODE_PATH = '/oauth2/device/code'
/** Token endpoint, shared by the device-code grant and the refresh grant. */
export const OAUTH_TOKEN_PATH = '/oauth2/token'
/** Revocation endpoint. */
export const OAUTH_REVOKE_PATH = '/oauth2/revoke'

/** Grant type the device-code polling request declares. */
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
/** PKCE method the device authorization declares. */
export const PKCE_CHALLENGE_METHOD = 'S256'

/**
 * Managed-agent API prefix; it already includes `/v1`.
 */
export const AGENT_LLM_PREFIX = '/mavis/api/v1/llm/v1'
/** Path suffix of the Anthropic Messages endpoint. */
export const MESSAGES_PATH = '/messages'
/** Anthropic protocol revision the endpoint documents. */
export const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Interleaved-thinking beta required for signed thinking replay and reasoning streaming.
 */
export const ANTHROPIC_INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'

/**
 * Byte ceiling the guard enforces on one request body.
 */
export const DEFAULT_MAX_MESSAGE_BODY_BYTES = 64 * 1024 * 1024

/** Ceiling this process enforces, honouring the deployment override. */
export function maxMessageBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.DSH_MINIMAX_CODE_MAX_BODY_BYTES ?? '').trim()
  if (raw === '') return DEFAULT_MAX_MESSAGE_BODY_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_MESSAGE_BODY_BYTES
  return Math.floor(parsed)
}

/**
 * Inline image budget for this route, derived from the 10 MB raw per-image ceiling,
 * not Kimi 1.5 MB figure; oversized requests are trimmed only when genuinely runaway.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 16 * 1024 * 1024

/**
 * Inline video budget, far below the documented 50 MB because base64 growth would exceed the 64 MB body;
 * larger clips go through the Files API.
 */
export const MAX_REQUEST_VIDEO_BYTES = 16 * 1024 * 1024

/** Image budget this process enforces, honouring the deployment override. */
export function maxRequestImageBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.DSH_MINIMAX_CODE_MAX_IMAGE_BYTES ?? '').trim()
  if (raw === '') return DEFAULT_MAX_REQUEST_IMAGE_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_REQUEST_IMAGE_BYTES
  return Math.floor(parsed)
}

/**
 * Honest plugin product token for first-party surfaces; never forge MiniMax telemetry identity.
 */
export const USER_AGENT =
  'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/**
 * Client identifier the managed agent expects on model requests; separate from the plugin product token.
 */
export const MINIMAX_AGENT_USER_AGENT = 'MiniMaxAgent'

/**
 * Use a stored token while comfortably valid; this margin only prevents expiry mid-request.
 */
export const REFRESH_MARGIN_MS = 60_000

/**
 * Renew five minutes before expiry so rotation happens before the service refuses the token
 * and concurrent callers do not race for the same refresh token.
 */
export const PRE_EXPIRY_REFRESH_MS = 5 * 60_000

/** Failures cheap enough to retry under {@link PRE_EXPIRY_REFRESH_MS}. */
export const PRE_EXPIRY_REFRESH_MAX_ATTEMPTS = 2

/**
 * How long readers wait for an in-flight credential rotation, local patience without touching the app lock.
 */
export const CREDENTIAL_ROTATION_WAIT_MS = 15_000

/** Attempts one refresh gets before the stored credential is called dead. */
export const REFRESH_MAX_RETRIES = 3
/** Exponential backoff base for a retryable refresh failure. */
export const REFRESH_BACKOFF_BASE_MS = 1_000
/**
 * Refresh statuses worth retrying: 429/5xx; 400/401/403 means the grant is dead.
 */
export const RETRYABLE_REFRESH_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504])

/** Device-flow polling defaults when the service omits them. */
export const DEFAULT_DEVICE_INTERVAL_SECONDS = 5
export const DEFAULT_DEVICE_EXPIRES_SECONDS = 600
/** Local timeout for every OAuth call. */
export const OAUTH_TIMEOUT_MS = 30_000
/** Lifetime of one in-process login session before the card must start over. */
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Idle limit for one streaming response, inside the transport's 300 s timeout.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/** Headroom kept below a model's context window when sizing a request. */
export const CONTEXT_HEADROOM_TOKENS = 4_096
/** Output cap used when a model declares none. */
export const DEFAULT_MAX_TOKENS = 32_768
/** Context window used when a model declares none. */
export const DEFAULT_CONTEXT_WINDOW = 512_000

/** The account (OAuth) host for one region. */
export function accountHost(region: MinimaxCodeRegion): string {
  const override = (process.env.DSH_MINIMAX_CODE_ACCOUNT_HOST || '').trim()
  if (override !== '') return override.replace(/\/+$/, '')
  return REGION_HOSTS[region].account
}

/**
 * Agent API base URL for a region; an override carrying the prefix is accepted as written.
 */
export function agentBaseUrl(region: MinimaxCodeRegion): string {
  const override = (process.env.DSH_MINIMAX_CODE_BASE_URL || '').trim()
  const base = override !== '' ? override : REGION_HOSTS[region].agent
  return base.replace(/\/+$/, '')
}

/** Fully qualified Anthropic Messages URL for one region. */
export function messagesUrl(region: MinimaxCodeRegion): string {
  return agentBaseUrl(region) + AGENT_LLM_PREFIX + MESSAGES_PATH
}

/** Fully qualified OAuth endpoint URL for one region. */
export function oauthUrl(region: MinimaxCodeRegion, path: string): string {
  return accountHost(region) + path
}

/** Whether one value is a region this route understands. */
export function isRegion(value: unknown): value is MinimaxCodeRegion {
  return value === 'cn' || value === 'global'
}

/** Reasoning levels the whole route understands, for route-level validation. */
export function isMinimaxCodeReasoningEffort(value: unknown): value is MinimaxCodeReasoningEffort {
  return value === 'low'
    || value === 'medium'
    || value === 'high'
    || value === 'xhigh'
    || value === 'max'
}

/**
 * Render a token as a truncated SHA-256 fingerprint and never any token characters;
 * the digest distinguishes credentials without disclosing a usable prefix.
 */
export function redactToken(token: string | undefined | null): string {
  if (token === undefined || token === null || token === '') return '<none>'
  const fingerprint = createHash('sha256').update(token).digest('hex').slice(0, 12)
  return 'sha256:' + fingerprint + '/len:' + token.length
}

/**
 * Nonsecret hash of the adapter-selected auth owner, scoping thinking replay to one account and credential.
 */
export function computeMinimaxAuthOwner(
  credentials?: { accessToken?: string; apiKey?: string; region?: string } | null,
  accountId?: string | null,
): string {
  const token = (credentials?.apiKey || credentials?.accessToken || '').trim()
  if (!token) return ''
  const hash = createHash('sha256')
  if (accountId && accountId.trim() !== '') hash.update(`acc:${accountId}\0`)
  if (credentials?.region && credentials.region.trim() !== '') hash.update(`reg:${credentials.region}\0`)
  hash.update(`tok:${token}`)
  return hash.digest('hex').slice(0, 32)
}
