/**
 * Static facts about the Kimi Code provider API. Kimi Code is the subscription product
 * (https://www.kimi.com/code); it is a different system from the pay-as-you-go Moonshot Open Platform,
 * and its keys and base URLs are not interchangeable. The facts below are transcribed from the
 * official CLI sources and documentation: the managed provider is configured as type "kimi", an
 * OpenAI-compatible client, against https://api.kimi.com/coding/v1.
 */

import type {
  KimiCodeReasoningEffort,
  KimiCodeRegion,
  KimiCodeThinkingType,
  KimiCodeWire,
} from '../../../shared/kimi-code-contracts.ts'
import {
  KIMI_CODE_MODELS,
  LONG_CONTEXT_MESSAGE_BODY_BYTES,
  kimiCodeModelDef,
  type KimiCodeCatalogModel,
} from './model-catalog.ts'
import { MAX_MESSAGE_BODY_BYTES } from '../../common/request-images.ts'

export const PROVIDER_ID = 'kimi-code'
export const PROVIDER_NAME = 'Kimi Code'

/**
 * OAuth client id the official Kimi CLI registers.
 *
 * The device flow has no client secret: the client id alone identifies the
 * public client, exactly as RFC 8628 intends for a device that cannot keep one.
 */
export const KIMI_CODE_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098'

/** OAuth host serving /api/oauth/device_authorization and /api/oauth/token. */
export const DEFAULT_OAUTH_HOST = 'https://auth.kimi.com'

/** Device authorization endpoint (RFC 8628 section 3.1). */
export const DEVICE_AUTHORIZATION_PATH = '/api/oauth/device_authorization'
/** Token endpoint for both the device-code grant and refresh (RFC 8628 section 3.4). */
export const OAUTH_TOKEN_PATH = '/api/oauth/token'
/** Grant type the device-code polling request declares. */
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/** Host set per region; a global account is served by the .ai properties. */
export const REGION_HOSTS: Record<KimiCodeRegion, { oauth: string; coding: string }> = {
  'mainland-cn': {
    oauth: 'https://auth.kimi.com',
    coding: 'https://api.kimi.com/coding',
  },
  global: {
    oauth: 'https://auth.kimi.ai',
    coding: 'https://api.kimi.ai/coding',
  },
}

/** OpenAI-compatible prefix; append /chat/completions or /models. */
export const OPENAI_API_PREFIX = '/v1'

export const USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/**
 * Product markers the managed service recognizes.
 *
 * The official client identifies itself as kimi_cli and reports a stable
 * per-installation device id; sending the same vocabulary keeps the subscription
 * endpoints answering the way they do for the official CLI.
 */
export const MSH_PLATFORM = 'kimi_code_cli'
export const HEADER_MSH_PLATFORM = 'x-msh-platform'
export const HEADER_MSH_VERSION = 'x-msh-version'
export const HEADER_MSH_DEVICE_NAME = 'x-msh-device-name'
export const HEADER_MSH_DEVICE_MODEL = 'x-msh-device-model'
export const HEADER_MSH_OS_VERSION = 'x-msh-os-version'
export const HEADER_MSH_DEVICE_ID = 'x-msh-device-id'

/**
 * Environment variable carrying extra headers for every Kimi Code request. The official client reads
 * newline-separated `Name: Value` lines from `KIMI_CODE_CUSTOM_HEADERS` (it mirrors
 * `ANTHROPIC_CUSTOM_HEADERS`) and applies them to every outbound request, the `/models` listing
 * included.
 */
export const KIMI_CODE_CUSTOM_HEADERS_ENV = 'KIMI_CODE_CUSTOM_HEADERS'

/** Version the plugin reports to the managed service's telemetry headers. */
export const MSH_VERSION = '1.0.0'

/**
 * Refresh timing, copied from the official client.
 *
 * A token is refreshed once it is within max(300s, expires_in * 0.5) of expiry,
 * so a short-lived token is replaced early enough to never be used while stale.
 */
export const MIN_REFRESH_THRESHOLD_SECONDS = 300
export const REFRESH_THRESHOLD_RATIO = 0.5
/** How long a rejected refresh token is remembered before a new attempt. */
export const UNAUTHORIZED_REFRESH_RETRY_COOLDOWN_MS = 300_000
/** Attempts one refresh gets before the stored credential is declared dead. */
export const REFRESH_MAX_RETRIES = 3
/** Exponential backoff base for a retryable refresh failure. */
export const REFRESH_BACKOFF_BASE_MS = 1_000

/** Device-flow polling defaults when the service omits them. */
export const DEFAULT_DEVICE_INTERVAL_SECONDS = 5
export const DEFAULT_DEVICE_EXPIRES_SECONDS = 600

/** Local timeouts and cache lifetimes. */
export const DISCOVERY_TIMEOUT_MS = 15_000
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000
export const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000

/** Output cap used when neither the registry nor the live catalog states one. */
export const DEFAULT_MAX_TOKENS = 32_768
export const DEFAULT_CONTEXT_WINDOW = 262_144

/**
 * How long a request may go without a single byte before the watchdog aborts it. Over the 104 requests
 * of the session that prompted this value, the longest wait from a step starting to its first chunk
 * was 65 s (a 210k-token prompt) and the longest silence once chunks were flowing was 6.4 s across
 * 6,539 measured gaps.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * Long-window allowance before Kimi produces its first consumer-visible chunk.
 *
 * Large prompts can spend minutes in upstream prefill before response headers or
 * body bytes arrive. Six minutes is the product choice for that phase; once the
 * first chunk arrives, the ordinary 120 s activity budget above takes over.
 */
export const STREAM_FIRST_OUTPUT_TIMEOUT_MS = 360_000

/**
 * Transport safety net for response headers and post-header body idle time,
 * strictly beyond the app deadline. The watchdog must settle a slow first chunk
 * as TIMEOUT before undici turns the same silence into a retryable TRANSPORT error
 * at its own default 300 s.
 */
export const TRANSPORT_HEADERS_TIMEOUT_MS = 420_000

/**
 * Resolve the managed OAuth host.
 *
 * The official client lets an environment variable pin the host for testing or
 * for a private deployment; the region then supplies the default.
 */
export function oauthHost(region: KimiCodeRegion = 'mainland-cn'): string {
  const override = (process.env.DSH_KIMI_CODE_OAUTH_HOST || process.env.KIMI_CODE_OAUTH_HOST || '').trim()
  if (override !== '') return override.replace(/\/+$/, '')
  return REGION_HOSTS[region].oauth
}

/**
 * Resolve the coding API base URL without a trailing slash or version.
 *
 * The official client reads KIMI_CODE_BASE_URL, which already includes /v1;
 * this plugin keeps the prefix separate so both dialects can be built from one
 * value. An override that carries /v1 has it stripped exactly once.
 */
export function codingBaseUrl(region: KimiCodeRegion = 'mainland-cn'): string {
  const override = (process.env.DSH_KIMI_CODE_BASE_URL || process.env.KIMI_CODE_BASE_URL || '').trim()
  if (override === '') return REGION_HOSTS[region].coding
  return override.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/** OpenAI-compatible request URL for one endpoint suffix. */
export function openAIUrl(suffix: string, region: KimiCodeRegion = 'mainland-cn'): string {
  return codingBaseUrl(region) + OPENAI_API_PREFIX + suffix
}

/** Anthropic-compatible request URL for one endpoint suffix, such as /v1/messages. */
export function anthropicUrl(suffix: string, region: KimiCodeRegion = 'mainland-cn'): string {
  return codingBaseUrl(region) + suffix
}

/**
 * Path the Anthropic-compatible Messages endpoint is posted to.
 *
 * The managed service exposes its Anthropic surface behind the beta gateway,
 * exactly as the official client's `client.beta.messages.create` call does.
 */
export const ANTHROPIC_MESSAGES_PATH = '/v1/messages?beta=true'



/**
 * Body ceiling for one text/image request on this route. The budget belongs to the gateway, not the shared image machinery; the
 * DEFAULT_ prefix marks the value other routes may override. The text/image tier is graded by model: this is the 256K and
 * unknown-model floor, while 1M models declare a larger ceiling and {@link maxRequestBodyBytesFor} resolves it.
 * DSH_KIMI_CODE_MAX_BODY_BYTES pins a measured deployment ceiling and is ignored when not a positive finite number. Video uses
 * MAX_VIDEO_MESSAGE_BODY_BYTES, which has no override because one variable cannot safely span both tiers.
 */
export const DEFAULT_MAX_MESSAGE_BODY_BYTES = MAX_MESSAGE_BODY_BYTES

/**
 * Ceiling this process enforces when the caller has no model to key on. Kept alongside {@link
 * maxRequestBodyBytesFor} rather than folded into it: this is the answer for "what does this
 * deployment allow at all", which the video budget and the settings reporting paths need without
 * naming a model. A request that DOES name one goes through the per-model resolver below, so a 1M-tier
 * session gets its own tier instead of this floor.
 */
export function maxMessageBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.DSH_KIMI_CODE_MAX_BODY_BYTES ?? '').trim()
  if (raw === '') return DEFAULT_MAX_MESSAGE_BODY_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_MESSAGE_BODY_BYTES
  return Math.floor(parsed)
}

/**
 * Request-body ceiling for one model, in precedence order. The middleware gateway that rejects a body
 * is shared and the sessions are not: a 1M-tier session produces several megabytes of conversation the
 * 256K tier cannot, so one number for both either starves the long tier or leaves the short one
 * unguarded. Hence three sources, highest priority first: the model's {@link
 * KimiCodeCatalogModel.maxRequestBodyBytes}.
 */
export function maxRequestBodyBytesFor(
  model: KimiCodeCatalogModel | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = (env.DSH_KIMI_CODE_MAX_BODY_BYTES ?? '').trim()
  if (raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return model?.maxRequestBodyBytes ?? DEFAULT_MAX_MESSAGE_BODY_BYTES
}

export { LONG_CONTEXT_MESSAGE_BODY_BYTES }

/**
 * Bytes one METERED token is assumed to occupy when a deployment asks this route
 * to fold its published window against the byte ceiling.
 */
export function wireBytesPerToken(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = (env.DSH_KIMI_CODE_BYTES_PER_TOKEN ?? '').trim()
  if (raw === '') return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  // Never 0: a fractional value floors to zero, and dividing the ceiling by zero
  // would turn a preference into an unbounded (or meaningless) window.
  return Math.max(1, Math.floor(parsed))
}

/**
 * Token ceiling the body limit implies at the configured density, or undefined when folding is off.
 * Expressing the byte ceiling in the unit the host acts on is the same budget-first rule the official
 * kimi-cli applies in `soul/compaction.py::should_auto_compact` — it compacts at 85% of the window or
 * with 50K tokens left and never special-cases 2097152.
 */
export function byteDerivedTokenCap(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const bytesPerToken = wireBytesPerToken(env)
  if (bytesPerToken === undefined) return undefined
  // Never 0: an override small enough to floor to zero must still leave a usable
  // window rather than dividing the budget away.
  return Math.max(1, Math.floor(maxMessageBodyBytes(env) / bytesPerToken))
}

/**
 * Context window this route will actually honour for one model. Both what `resolveModel` reports to DSH — which is where the compaction threshold is computed — and what the request builder budgets against, so the
 * promise and the budget cannot drift apart. With folding OFF, which is the default, this is the declared window itself, including a window the user overrode by hand: the vendor's figure and the user's explicit
 * choice are both respected, and a session that outgrows them is recovered at the byte wall rather than pre-emptively summarized. With folding ON it is the smaller of the declared window and {@link
 * byteDerivedTokenCap}: one number for both readers, so what the host believes the model can hold is what the guard lets it send. A window that is missing, zero, negative or not finite is not trusted. It falls
 * back to {@link DEFAULT_CONTEXT_WINDOW} (or to the byte-derived cap when that is smaller), and the result never drops below 1 so no caller ends up with an empty window.
 */
export function effectiveContextWindow(
  tokenWindow: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const declared = Number.isFinite(tokenWindow) && tokenWindow > 0
    ? Math.floor(tokenWindow)
    : DEFAULT_CONTEXT_WINDOW
  const cap = byteDerivedTokenCap(env)
  return Math.max(1, cap === undefined ? declared : Math.min(declared, cap))
}

/**
 * Base64 image payload one request on this route may carry. The previous 1.5 MB figure was Kimi's
 * TEXT-and-image body ceiling applied to the images alone, which threw away pictures the service was
 * perfectly willing to accept: a conversation that carried three screenshots lost two of them to a
 * limit that never existed upstream.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * The mark the request is brought back under once it has passed the high one.
 *
 * Half the high mark, exactly as the official client does
 * (REQUEST_MEDIA_BUDGET_LOW_BYTES). The gap between the two is the slack that
 * keeps the number of retained images stable from turn to turn, and a stable
 * image count is what keeps the cached prefix valid.
 */
export const DEFAULT_LOW_REQUEST_IMAGE_BYTES = 10 * 1024 * 1024

/** Image budget this process enforces, honouring the deployment override. */
export function maxRequestImageBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.DSH_KIMI_CODE_MAX_IMAGE_BYTES ?? '').trim()
  if (raw === '') return DEFAULT_MAX_REQUEST_IMAGE_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_REQUEST_IMAGE_BYTES
  return Math.floor(parsed)
}

/**
 * The low-water mark this process enforces, honouring the deployment override. Half of whatever the
 * deployment pinned, so an override moves both marks together: a deployment that lowers the ceiling to
 * 4 MB gets a 2 MB low mark rather than the built-in 10 MB, which would let every request sit above
 * the mark it is supposed to recover to. A deployment that pins nothing gets Kimi's own 10 MiB.
 */
export function lowRequestImageBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.DSH_KIMI_CODE_MAX_IMAGE_BYTES ?? '').trim()
  if (raw === '') return DEFAULT_LOW_REQUEST_IMAGE_BYTES
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LOW_REQUEST_IMAGE_BYTES
  return Math.max(1, Math.floor(Math.floor(parsed) / 2))
}

/** Anthropic protocol revision the managed service documents. */
export const ANTHROPIC_VERSION = '2023-06-01'

/**
 * Which wire dialect a model id is served over. Always the OpenAI-compatible chat completions dialect:
 * this line uses that one protocol for every model, K3.1 Pro included, which is what the official
 * agent configures for the managed provider (`type = "kimi"`).
 */
export function wireForModel(_modelId: string): KimiCodeWire {
  return 'openai'
}

/**
 * Thinking levels one model advertises, from the static registry.
 *
 * A registry row that declares `thinkingType: 'only'` cannot be asked to stop
 * reasoning — the service answers HTTP 400 for a disabled-thinking request — so
 * `none` is filtered out of the list it publishes.
 */
export function reasoningEffortsFor(modelId: string): string[] {
  const declared = kimiCodeModelDef(modelId)?.reasoningEfforts ?? []
  if (kimiCodeModelDef(modelId)?.thinkingType === 'only') {
    return declared.filter((effort) => effort !== 'none')
  }
  return [...declared]
}

/**
 * Thinking level one model uses when the conversation does not pick one. dropped rather than carried
 * through: with `only` in force the list can lose would fail on the first turn that relied on it.
 */
export function defaultReasoningEffortFor(modelId: string): KimiCodeReasoningEffort | undefined {
  const declared = kimiCodeModelDef(modelId)?.defaultReasoningEffort ?? undefined
  if (declared === null || declared === undefined) return undefined
  return reasoningEffortsFor(modelId).includes(declared) ? declared : undefined
}

/**
 * How a model handles thinking, from the static registry.
 *
 * Exposed so the request builder and the settings card read the same row rather
 * than each re-deriving the rule; `undefined` means the registry says nothing
 * about this id, which is not the same as "thinking can be switched off".
 */
export function thinkingTypeFor(modelId: string): KimiCodeThinkingType | undefined {
  return kimiCodeModelDef(modelId)?.thinkingType
}

/** Live catalog fields consulted when coercing a disallowed thinking level. */
export interface KimiCodeThinkingGateEntry {
  readonly id: string
  readonly thinkingType?: KimiCodeThinkingType
  readonly reasoningEfforts?: readonly string[]
  readonly defaultReasoningEffort?: string
}

/** Lowest-cost thinking order used when lifting a disallowed 'none' request. */
const LOWEST_THINKING_EFFORT_ORDER: readonly KimiCodeReasoningEffort[] = ['low', 'high', 'max']

function lowestAllowedThinkingEffort(
  modelId: string,
  entry?: KimiCodeThinkingGateEntry,
): KimiCodeReasoningEffort | undefined {
  const rawEfforts = entry?.reasoningEfforts !== undefined
    ? entry.reasoningEfforts
    : reasoningEffortsFor(modelId)
  const allowed = rawEfforts.filter((level) => level !== 'none')
  for (const candidate of LOWEST_THINKING_EFFORT_ORDER) {
    if (allowed.includes(candidate)) return candidate
  }
  const entryDefault = entry?.defaultReasoningEffort
  if (
    entryDefault !== undefined
    && entryDefault !== 'none'
    && isKimiCodeReasoningEffort(entryDefault)
    && (entry?.reasoningEfforts === undefined || allowed.includes(entryDefault))
  ) {
    return entryDefault
  }
  const staticDefault = defaultReasoningEffortFor(modelId)
  if (
    staticDefault !== undefined
    && staticDefault !== 'none'
    && (entry?.reasoningEfforts === undefined || allowed.includes(staticDefault))
  ) {
    return staticDefault
  }
  return undefined
}

/**
 * Raise a disabled-thinking request to the lowest level the model can actually run. Asking a
 * thinking-only model for `none` is refused by the service with HTTP 400 ("K3.1 Pro does not support
 * disabled thinking mode"), and the user's real intent there is "don't spend my quota on thinking",
 * not "fail the turn". A model that does not declare `only`, and any effort other than `none`, is
 * returned untouched.
 */
export function coerceThinkingEffort(
  modelId: string,
  effort: KimiCodeReasoningEffort | undefined,
  catalog?: readonly KimiCodeThinkingGateEntry[],
): { effort: KimiCodeReasoningEffort | undefined; coercedFrom: 'none' | null } {
  if (effort !== 'none') return { effort, coercedFrom: null }
  const entry = catalog?.find((model) => model.id === modelId)
  const effectiveThinkingType = entry?.thinkingType ?? thinkingTypeFor(modelId)
  if (effectiveThinkingType !== 'only') return { effort, coercedFrom: null }
  return { effort: lowestAllowedThinkingEffort(modelId, entry), coercedFrom: 'none' }
}

/**
 * Accepted request modalities for one model.
 *
 * An unknown model falls back to text-only, matching the sibling routes: DSH
 * turns a false "no images" into a visible placeholder the user can correct,
 * while a false "images accepted" sends bytes to an endpoint that rejects the
 * whole request.
 */
export function inputModalitiesFor(modelId: string): Array<'text' | 'image' | 'video'> {
  // Video is a real modality on this route: this plugin widens DSH's
  // ModelModalityMap (see modalities.ts), so a video-capable model declares it
  // and DSH's own capability gates act on it rather than on a guess.
  return [...(kimiCodeModelDef(modelId)?.inputModalities ?? ['text'])]
}

/**
 * Room a request must leave below its context window. The service rejects a request whose prompt plus
 * requested output exceeds the model's window ("Your request exceeded model token limit: 262144"), so
 * the output cap is derived from the window rather than fixed. 4,096 tokens is the headroom reserved
 * for the prompt on a request that declares no size — the same shape the official client's completion
 * budgeting uses.
 */
export const CONTEXT_HEADROOM_TOKENS = 4_096

/**
 * Output cap one request asks for when the caller omits one. The K3 family reasons by default and
 * `reasoning_content` is billed as output, so a fixed 32K cap silently truncates a long `max`-effort
 * turn mid-thought and returns a `length` finish — the official client instead caps output at the
 * model's context window (clamped to window − prompt). The declared floor is kept as a minimum so a
 * small window cannot starve the answer.
 */
export function maxOutputTokensFor(modelId: string, contextWindow?: number): number {
  const declared = kimiCodeModelDef(modelId)?.maxTokens ?? DEFAULT_MAX_TOKENS
  const window = contextWindow ?? kimiCodeModelDef(modelId)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const capped = window - CONTEXT_HEADROOM_TOKENS
  return Math.max(declared, capped)
}

/**
 * Reduce the requested output cap so prompt + output fit the window.
 *
 * `estimatedInputTokens` is the caller's own size estimate; when it is absent
 * the cap is left alone rather than guessed at, because under-asking truncates
 * reasoning while over-asking is rejected outright — the service is the final
 * authority and only it knows the real prompt size.
 */
export function clampOutputToContext(
  requested: number,
  contextWindow: number,
  estimatedInputTokens?: number,
): number {
  if (estimatedInputTokens === undefined || !Number.isFinite(estimatedInputTokens)) return requested
  const available = contextWindow - Math.max(0, estimatedInputTokens) - CONTEXT_HEADROOM_TOKENS
  if (available <= 0) return Math.min(requested, CONTEXT_HEADROOM_TOKENS)
  return Math.min(requested, available)
}

/** Reasoning levels the whole route understands, for route-level validation. */
export function isKimiCodeReasoningEffort(value: unknown): value is KimiCodeReasoningEffort {
  return value === 'low' || value === 'high' || value === 'max' || value === 'none'
}

/** Context window used before the live catalog has answered. */
export const FALLBACK_MODELS: ReadonlyArray<{ id: string; name: string; contextWindow: number }> =
  KIMI_CODE_MODELS.map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow }))
