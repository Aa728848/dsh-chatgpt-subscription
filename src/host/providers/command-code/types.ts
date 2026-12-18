
import type { CommandCodeApiEnv, CommandCodeWire } from '../../../shared/command-code-contracts.ts'
import { COMMAND_CODE_CATALOG_ONLY_MODELS, commandCodeModelDef, COMMAND_CODE_MODELS } from './model-catalog.ts'
import { PERSISTENT_REASONING_EFFORT } from '../../../shared/persistent-mode.ts'
import { codexModelSupportsVideoRead } from '../../../shared/model-catalog.ts'
import { videoReadAvailable } from '../../common/video-read-tool.ts'

export const PROVIDER_ID = 'command-code'
export const PROVIDER_NAME = 'Command Code'

/** Browser sign-in page the CLI opens; it redirects back to our loopback server. */
export const STUDIO_PATH = '/studio/auth/cli'
export const STUDIO_CALLBACK_PARAM = 'callback'
/** Studio client marker; mirrors the value the official CLI sends. */
export const STUDIO_CLIENT = 'cli'

export const API_ENDPOINTS: Record<CommandCodeApiEnv, string> = {
  prod: 'https://api.commandcode.ai',
  staging: 'https://staging-api.commandcode.ai',
  local: 'http://localhost:9090',
}

export const STUDIO_ENDPOINTS: Record<CommandCodeApiEnv, string> = {
  prod: 'https://commandcode.ai',
  staging: 'https://staging.commandcode.ai',
  local: 'http://localhost:9090',
}

/** Provider API prefix; add `/chat/completions`, `/messages`, or `/models`. */
export const PROVIDER_API_PREFIX = '/provider/v1'

/** Account identity the CLI reads before doing anything authenticated. */
export const WHOAMI_PATH = '/alpha/whoami'
/** Credit balance for the signed-in account. */
export const BILLING_CREDITS_PATH = '/alpha/billing/credits'
export const BILLING_SUBSCRIPTIONS_PATH = '/alpha/billing/subscriptions'
export const USAGE_SUMMARY_PATH = '/alpha/usage/summary'

/** First loopback port tried for the browser callback; matches the official CLI. */
export const DEFAULT_CALLBACK_PORT = 5959
/** Consecutive loopback ports probed from the CLI's 5959 default. The width is recovery budget:
 * Windows reserves variable ranges that can be hundreds of ports wide, and exhausting this
 * window fails sign-in outright. 1024 ports stay below the OS dynamic range and cost only a
 * fraction of a second to probe. */
export const CALLBACK_PORT_ATTEMPTS = 1024
export const CALLBACK_PATH = '/callback'
/** Page the studio's browser tab lands on after a successful POST; CLI-compatible. */
export const CALLBACK_COMPLETE_PATH = '/callback/complete'
/** How long a landed credential waits for the browser tab before login resolves. */
export const CALLBACK_LANDING_GRACE_MS = 10_000
/** Body cap the official callback server enforces. */
export const CALLBACK_MAX_BYTES = 10_000
/** Origins the studio signs in from; echoed back for the browser's CORS check. */
export const CALLBACK_ALLOWED_ORIGINS = [
  'https://commandcode.ai',
  'https://staging.commandcode.ai',
  'http://localhost:3000',
] as const
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
export const DISCOVERY_TIMEOUT_MS = 15_000
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000
export const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000

export const DEFAULT_MAX_TOKENS = 32_768
export const DEFAULT_CONTEXT_WINDOW = 128_000

/**
 * Idle ceiling for one streaming response before it is declared stalled. Strictly inside the
 * transport's own 300 s stream timeout; see `host/common/idle-watchdog.ts` for the measured
 * basis.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * Product identity for the provider API's `User-Agent`. The alpha routes are identified as the
 * CLI (they are the CLI's own API); the provider routes are ordinary model calls, so they
 * carry this plugin's attribution instead of impersonating a client it is not.
 */
export const PLUGIN_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/** User-Agent the official CLI sends; the alpha API is friendlier to a known client. */
export const CLI_USER_AGENT = 'command-code-cli'

/** Headers the alpha API accepts, mirroring the official CLI's vocabulary. */
export const HEADER_API_KEY = 'authorization'
export const HEADER_CLI_VERSION = 'x-command-code-cli-version'
export const HEADER_CLI_ENVIRONMENT = 'x-command-code-cli-environment'
export const HEADER_PROJECT_SLUG = 'x-command-code-project-slug'
export const HEADER_TASTE_LEARNING = 'x-command-code-taste-learning'
export const HEADER_SESSION_ID = 'x-command-code-session-id'
export const HEADER_OSS_PRIMARY_PROVIDER = 'x-command-code-oss-primary-provider'
/** Official header that enforces Zero Data Retention (ZDR) routing. */
export const HEADER_ZDR = 'x-cmd-zdr'
export const ENV_COMMAND_CODE_ZDR = 'DSH_COMMAND_CODE_ZDR'
export const ENV_CMD_ZDR = 'CMD_ZDR'

export function resolveApiEnv(raw = process.env.DSH_COMMAND_CODE_ENV): CommandCodeApiEnv {
  const value = (raw || '').trim().toLowerCase()
  return value === 'staging' || value === 'local' ? value : 'prod'
}

export function apiBaseUrl(env: CommandCodeApiEnv = resolveApiEnv()): string {
  return process.env.DSH_COMMAND_CODE_ENDPOINT?.trim().replace(/\/+$/, '') || API_ENDPOINTS[env]
}

export function studioBaseUrl(env: CommandCodeApiEnv = resolveApiEnv()): string {
  return STUDIO_ENDPOINTS[env]
}

export function providerUrl(env: CommandCodeApiEnv = resolveApiEnv()): string {
  return `${apiBaseUrl(env)}${PROVIDER_API_PREFIX}`
}

/**
 * Which provider endpoint serves a model id. The split the API enforces is Anthropic-format vs
 * OpenAI-format, and the Anthropic-served catalog is exactly the `claude-*` family. Everything
 * else — the open-weight models and the GPT models — is OpenAI Chat Completions.
 */
export function wireForModel(modelId: string): CommandCodeWire {
  return /^claude[-/]/i.test(modelId.trim()) ? 'anthropic' : 'openai'
}

/** Wire one catalog entry says it is served on, when the catalog said so. The provider
 * publishes `supported_endpoints` per model, and that is the authority on which route answers
 * for it. A model the catalog does not describe returns undefined so the caller falls back to
 * {@link wireForModel} instead of being sent to a route nobody vouched for. */
export function wireForCatalogEntry(entry: { supportedEndpoints?: readonly string[] }): CommandCodeWire | undefined {
  for (const endpoint of entry.supportedEndpoints ?? []) {
    if (/\/v1\/messages\b|\bmessages\b/i.test(endpoint)) return 'anthropic'
    if (/\/v1\/responses\b|\bresponses\b/i.test(endpoint)) return 'responses'
    if (/chat\/completions|\bcompletions\b/i.test(endpoint)) return 'openai'
  }
  return undefined
}

/**
 * Reasoning levels one model advertises, in DSH's vocabulary. The registry is the authority: a
 * model it describes but gives no `reasoningEfforts` is a non-reasoning model, which is why
 * that answers with an empty list rather than a default level.
 */
export function reasoningEffortsFor(modelId: string): string[] {
  const declared = commandCodeModelDef(modelId)?.reasoningEfforts ?? []
  return declared.map((effort) => (effort === 'off' ? DISABLED_THINKING_EFFORT : effort))
}

/**
 * The level that means "think as little as possible" on this route. DSH's spelling, matching
 * the Kimi and Claude lines. Kept as a constant because three separate places compare against
 * it — the catalog translation, the wire filter below, and the Anthropic thinking budget.
 */
export const DISABLED_THINKING_EFFORT = 'none'

/**
 * Whether one effort survives onto the provider wire. `none` is a real DSH level but not a
 * Command Code one: it is expressed by OMITTING the field, which is exactly what the official
 * CLI does when its effort is `off`. Every other level this route advertises passes through.
 */
export function wireReasoningEffort(effort: string | undefined | null): string | undefined {
  if (effort === undefined || effort === null) return undefined
  const value = String(effort).trim()
  if (value === '' || value === DISABLED_THINKING_EFFORT || value === 'off' || value === PERSISTENT_REASONING_EFFORT) return undefined
  return value
}

/** Accepted request modalities for one model. An unknown model falls back to text-only: DSH
 * turns a false "no images" into a visible placeholder the user can correct by switching
 * models, while a false "images accepted" sends bytes to an endpoint that rejects the whole
 * request. */
export function inputModalitiesFor(modelId: string, videoRead = false): Array<'text' | 'image' | 'video'> {
  const declared = commandCodeModelDef(modelId)?.inputModalities ?? ['text']
  // The registry declares a `file` modality for one model, and DSH's own
  // modality vocabulary has no counterpart for it. This route sends no file
  // parts, so advertising it would promise something the request builder does
  // not do; the declared list keeps it and the harness boundary narrows it away.
  const modalities: Array<'text' | 'image' | 'video'> = declared.filter((modality): modality is 'text' | 'image' => modality !== 'file')
  if (videoRead && videoReadAvailable() && codexModelSupportsVideoRead(modelId)) modalities.push('video')
  return modalities
}

/** Thinking-token budget one Anthropic-route reasoning level asks for. The registry's two extra
 * levels are covered too: `xhigh` sits between `high` and `max` (it is the level Claude Opus 5
 * / Fable 5 and Muse Spark 1.3 expose above `high`), and `minimal` is the cheapest supported
 * budget. */
export function anthropicThinkingBudget(effort: string): number | null {
  switch (effort) {
    case 'minimal': return 1_024
    case 'low': return 2_048
    case 'medium': return 8_192
    case 'high': return 16_384
    case 'xhigh': return 24_576
    case 'max': return 32_768
    default: return null
  }
}

/** Output cap the official registry declares for one model, or undefined when it declares none.
 * A missing cap means the provider decides; never substitute a cross-provider guess. */
export function declaredMaxOutputTokens(modelId: string): number | undefined {
  return commandCodeModelDef(modelId)?.maxTokens ?? undefined
}

/** Output cap the host reserves against when the caller asks for none. This is HOST metadata:
 * the number the settings card shows and the number a compaction reserves against. It is NOT a
 * wire cap, and a request that carries no cap of its own sends none - see `requestMaxTokens`
 * in `./mapper.ts`. */
export function maxOutputTokensFor(modelId: string): number {
  return declaredMaxOutputTokens(modelId) ?? DEFAULT_MAX_TOKENS
}

/** Context windows used before the live catalog has ever been fetched. The public
 * `/provider/v1/models` endpoint reports `context_length` for every model and is the authority
 * once reachable; these values only keep the model picker usable on a machine that cannot
 * reach the catalog yet. They are drawn from the registry rather than hand-listed, so a model
 * cannot drift between the offline fallback and its real capability entry. */
export const FALLBACK_MODELS: ReadonlyArray<{ id: string; name: string; contextWindow: number }> =
  [
    ...COMMAND_CODE_MODELS,
    // The official table wins if a later CLI snapshot adopts the live-only id.
    ...COMMAND_CODE_CATALOG_ONLY_MODELS.filter(
      (model) => !COMMAND_CODE_MODELS.some((official) => official.id === model.id),
    ),
  ]
    // A model the official catalog hides is not in the live listing either, so
    // the offline fallback does not offer it either.
    .filter((model) => model.contextWindow !== null && !model.hidden)
    .map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow as number }))
