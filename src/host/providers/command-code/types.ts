/**
 * Static facts about the Command Code provider API.
 *
 * Command Code publishes two surfaces this plugin uses:
 *
 * - the **provider API** (`https://api.commandcode.ai/provider/v1`) which is an
 *   OpenAI-compatible `/chat/completions` endpoint, an Anthropic-compatible
 *   `/messages` endpoint, and a public `/models` catalog; and
 * - the **alpha API** (`https://api.commandcode.ai/alpha/*`) the official CLI
 *   uses for account, billing, and usage facts.
 *
 * Model ids are served by exactly one of the two provider endpoints: Anthropic
 * models are rejected on `/chat/completions` and OpenAI-format models are
 * rejected on `/messages`, so the route is decided per model, not per request.
 * See https://commandcode.ai/blog/command-code-provider-api.
 */

import type { CommandCodeApiEnv, CommandCodeWire } from '../../../shared/command-code-contracts.ts'
import { COMMAND_CODE_CATALOG_ONLY_MODELS, commandCodeModelDef, COMMAND_CODE_MODELS } from './model-catalog.ts'

export const PROVIDER_ID = 'command-code'
export const PROVIDER_NAME = 'Command Code'

/** Browser sign-in page the CLI opens; it redirects back to our loopback server. */
export const STUDIO_PATH = '/studio/auth/cli'
/** Query parameter that carries the loopback callback URL to the studio page. */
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
/** Plan / subscription facts for the signed-in account. */
export const BILLING_SUBSCRIPTIONS_PATH = '/alpha/billing/subscriptions'
/** Rolling usage accounting for the signed-in account. */
export const USAGE_SUMMARY_PATH = '/alpha/usage/summary'

/** First loopback port tried for the browser callback; matches the official CLI. */
export const DEFAULT_CALLBACK_PORT = 5959
/**
 * Consecutive ports probed when the default is taken.
 *
 * The CLI opens its own search at 5959, which {@link DEFAULT_CALLBACK_PORT}
 * keeps, so on an ordinary machine this line still lands on the port the CLI
 * would. The WIDTH is recovery budget, not compatibility: the studio is handed
 * whatever port this returns in the callback URL, so ports past the CLI's own
 * range were already reachable here before the window was widened, and starting
 * at the CLI default is what preserves the "behaves like the CLI" property if the
 * studio ever does pin an allowlist.
 *
 * The failure shape makes the width matter more than it does for a line that has
 * a manual flow to fall back to: exhausting this window is a thrown error and a
 * dead sign-in, not a downgrade. Windows (Hyper-V/WinNAT) reserves TCP port
 * ranges of no fixed width that change on every reboot — one host was measured
 * holding 277 consecutive ports — so a ten-port window is one reboot away from
 * failing outright and a wider one is not. 1024 matches the other two sign-in
 * lines here and still ends at 6983: clear of the privileged ports, clear of the
 * OS dynamic range, and walked one failed bind at a time (~0.35ms each), so the
 * worst case costs a fraction of a second once per sign-in.
 */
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
 * Idle ceiling for one streaming response before it is declared stalled.
 *
 * Strictly inside the transport's own 300 s stream timeout; see
 * `host/common/idle-watchdog.ts` for the measured basis.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * Product identity for the provider API's `User-Agent`.
 *
 * The alpha routes are identified as the CLI (they are the CLI's own API); the
 * provider routes are ordinary model calls, so they carry this plugin's
 * attribution instead of impersonating a client it is not.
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
 * Which provider endpoint serves a model id.
 *
 * The split the API enforces is Anthropic-format vs OpenAI-format, and the
 * Anthropic-served catalog is exactly the `claude-*` family. Everything else —
 * the open-weight models and the GPT models — is OpenAI Chat Completions.
 *
 * @param modelId - exact model id from the live catalog or a caller.
 * @returns the wire dialect to build the request for.
 */
export function wireForModel(modelId: string): CommandCodeWire {
  return /^claude[-/]/i.test(modelId.trim()) ? 'anthropic' : 'openai'
}

/**
 * Wire one catalog entry says it is served on, when the catalog said so.
 *
 * The provider publishes `supported_endpoints` per model, and that is the
 * authority on which route answers for it. A model the catalog does not describe
 * returns undefined so the caller falls back to {@link wireForModel} instead of
 * being sent to a route nobody vouched for.
 */
export function wireForCatalogEntry(entry: { supportedEndpoints?: readonly string[] }): CommandCodeWire | undefined {
  for (const endpoint of entry.supportedEndpoints ?? []) {
    if (/\/v1\/messages\b|\bmessages\b/i.test(endpoint)) return 'anthropic'
    if (/\/v1\/responses\b|\bresponses\b/i.test(endpoint)) return 'responses'
    if (/chat\/completions|\bcompletions\b/i.test(endpoint)) return 'openai'
  }
  return undefined
}

/**
 * Reasoning levels one model advertises, in DSH's vocabulary.
 *
 * The registry is the authority: a model it describes but gives no
 * `reasoningEfforts` is a non-reasoning model, which is why that answers with an
 * empty list rather than a default level. A model the registry does not
 * describe declares nothing either — guessing from the family name is exactly
 * how `deepseek-v4-flash` got treated as a reasoner with image input when it is
 * text-only with a different effort set.
 *
 * One level is translated rather than copied. Command Code names the
 * "do not think" level `off`; DSH names the same level `none` (as the Kimi and
 * Anthropic lines here already do). Both spellings are accepted on the way in —
 * a stored selection or a session started elsewhere may carry either — but the
 * adapter only ever advertises `none`, so the picker shows the level DSH
 * understands.
 *
 * `off` is also what the CLI's `thinkingHook` keys on to send no reasoning
 * field at all, and the OpenAI-family wire has no such level, so
 * {@link wireReasoningEffort} drops it before the request is built rather than
 * transmitting a value the endpoint would reject.
 */
export function reasoningEffortsFor(modelId: string): string[] {
  const declared = commandCodeModelDef(modelId)?.reasoningEfforts ?? []
  return declared.map((effort) => (effort === 'off' ? DISABLED_THINKING_EFFORT : effort))
}

/**
 * The level that means "think as little as possible" on this route.
 *
 * DSH's spelling, matching the Kimi and Claude lines. Kept as a constant
 * because three separate places compare against it — the catalog translation,
 * the wire filter below, and the Anthropic thinking budget.
 */
export const DISABLED_THINKING_EFFORT = 'none'

/**
 * Whether one effort survives onto the provider wire.
 *
 * `none` is a real DSH level but not a Command Code one: it is expressed by
 * OMITTING the field, which is exactly what the official CLI does when its
 * effort is `off`. Every other level this route advertises passes through.
 */
export function wireReasoningEffort(effort: string | undefined | null): string | undefined {
  if (effort === undefined || effort === null) return undefined
  const value = String(effort).trim()
  if (value === '' || value === DISABLED_THINKING_EFFORT || value === 'off') return undefined
  return value
}

/**
 * Accepted request modalities for one model.
 *
 * An unknown model falls back to text-only: DSH turns a false "no images" into
 * a visible placeholder the user can correct by switching models, while a false
 * "images accepted" sends bytes to an endpoint that rejects the whole request.
 */
export function inputModalitiesFor(modelId: string): Array<'text' | 'image'> {
  const declared = commandCodeModelDef(modelId)?.inputModalities ?? ['text']
  // The registry declares a `file` modality for one model, and DSH's own
  // modality vocabulary has no counterpart for it. This route sends no file
  // parts, so advertising it would promise something the request builder does
  // not do; the declared list keeps it and the harness boundary narrows it away.
  return declared.filter((modality): modality is 'text' | 'image' => modality !== 'file')
}

/**
 * Thinking-token budget one Anthropic-route reasoning level asks for.
 *
 * The registry's two extra levels are covered too: `xhigh` sits between `high`
 * and `max` (it is the level Claude Opus 5 / Fable 5 and Muse Spark 1.3 expose
 * above `high`), and `minimal` is the cheapest supported budget.
 */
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

/**
 * Output cap the official registry DECLARES for one model, or undefined when it
 * declares none.
 *
 * A registry that declares no cap is not a model with a small cap: it is a model
 * whose cap the provider decides. The table this plugin shipped before carried
 * a hand-written cross-provider guess for those models, and a guess is wrong in
 * both directions - too small truncates the answer, too large is refused by the
 * provider. The official registry is the only authority, so a model that
 * declares nothing there declares nothing on the wire either.
 */
export function declaredMaxOutputTokens(modelId: string): number | undefined {
  return commandCodeModelDef(modelId)?.maxTokens ?? undefined
}

/**
 * Output cap the host reserves against when the caller asks for none.
 *
 * This is HOST metadata: the number the settings card shows and the number a
 * compaction reserves against. It is NOT a wire cap, and a request that carries
 * no cap of its own sends none - see `requestMaxTokens` in `./mapper.ts`.
 */
export function maxOutputTokensFor(modelId: string): number {
  return declaredMaxOutputTokens(modelId) ?? DEFAULT_MAX_TOKENS
}

/**
 * Context windows used before the live catalog has ever been fetched.
 *
 * The public `/provider/v1/models` endpoint reports `context_length` for every
 * model and is the authority once reachable; these values only keep the model
 * picker usable on a machine that cannot reach the catalog yet. They are drawn
 * from the registry rather than hand-listed, so a model cannot drift between the
 * offline fallback and its real capability entry.
 */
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
