
export const PROVIDER_ID = 'opendesign'
export const PROVIDER_NAME = 'OpenDesign'

/**
 * Default gateway base URL, OpenAI protocol spelling (the `/v1` suffix is part
 * of it; the Anthropic spelling is the bare host and is not what this line
 * speaks). Overridable per deployment and per account.
 */
export const DEFAULT_BASE_URL = 'https://amr-link.open-design.ai/v1'

/** Public, unauthenticated price list; the shipped table's source. */
export const MODEL_PRICES_URL = 'https://amr-api.open-design.ai/api/v1/public/model-prices'

/**
 * The AMR control-plane base: device authorization and the wallet balance live under it.
 */
export const AMR_API_BASE = 'https://amr-api.open-design.ai/api/v1'

/** Device-authorization endpoints under {@link AMR_API_BASE}. */
export const DEVICE_AUTHORIZATIONS_PATH = '/cli/device-authorizations'
export const WALLET_BALANCE_PATH = '/wallet/balance'
/** The account's plan + credits summary. The only endpoint that states the paid tier: `/me`
 * carries a `plan` field, but it answers `free` for a subscribed account (probed 2026-10-21
 * against a Go account whose billing period was active), so it is a rough profile flag and
 * never the tier. This one reports `membershipTier` plus the credit buckets the plan grants,
 * the amounts consumed, and the current billing period. */
export const BILLING_SUMMARY_PATH = '/billing/summary'

/** This is what the console itself reads to pick "the active workspace": its response object
 * carries `activeWorkspaceId` beside `workspaceType` and `role`. It is the first place the
 * coding-plan read looks for an id, because it answers "where is this account right now"
 * rather than "where could it go". */
export const CURRENT_WORKSPACE_PATH = '/workspaces/current'

/** The workspace list: the FALLBACK source of that id. `GET {amr}/workspaces` with the same
 * control key answers every workspace the account can see. It is only consulted when {@link
 * CURRENT_WORKSPACE_PATH} does not state an id — a listing describes what the account could
 * switch to, while the coding-plan read needs the one workspace it is on. The device flow
 * returns neither, so these two reads are the only way to learn an id at all. */
export const WORKSPACES_PATH = '/workspaces'

/** The Design Plan's real allowance, per workspace: the 5-hour and 7-day windows the console
 * draws. Appended to `{WORKSPACES_PATH}/{workspaceId}`. It is the only surface of this line
 * that states a bounded window — `/billing/summary` states credits and the tier but never a
 * rolling allowance — and it authenticates with the control key as a Bearer token plus
 * `x-vela-workspace-id`, exactly like the wallet read. */
export const CODING_PLAN_USAGE_SUFFIX = '/billing/coding-plan-usage'

/** What the create call says about this client. The service stores host / profile / cliVersion
 * per authorization (its console lists devices by them); the profile vocabulary is 'prod' |
 * 'test' | 'feature-test' | 'local' per the open-source daemon, and this line only ever speaks
 * to prod. */
export const DEVICE_CLIENT_PROFILE = 'prod'
export const DEVICE_CLIENT_NAME = 'dsh-chatgpt-subscription'

/** Conservative context capacity for a model no catalog describes. */
export const DEFAULT_CONTEXT_WINDOW = 128_000

/** Per-request output budget when the caller states none. A budget, not a ceiling: the harness
 * reserves it as completion room before it compacts, so this decides how much of the window
 * stays available. 64k keeps the reserve far below the compaction ratio while leaving room for
 * a tool-calling agent's longest turn. */
export const DEFAULT_MAX_TOKENS = 64_000

/**
 * Streams one account may keep open at once; `0` lifts the cap. The cheapest published plan
 * states "10 concurrent tasks" (https://open-design.ai/pricing/, 2026-10-21), so 10 is the one
 * entitlement every paid key definitely has; a deployment that knows its plan may raise it.
 */
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 10

/**
 * Idle budget for one OpenDesign stream — the default a fresh install starts from, overridable
 * per account. Strictly inside the transport's own 300 s stream timeout; see
 * `host/common/idle-watchdog.ts` for the measured basis.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000

/** How long a quota refusal keeps one account out of rotation. */
export const POOL_COOLDOWN_MS = 15 * 60_000

/** One published model entry. `contextWindow` and `maxTokens` are vendor figures, not this
 * gateway's clamp; they inherit from the closest sibling tables, with user overrides and live
 * catalog data taking precedence. `efforts` is the DSH ladder, with `off` translated to
 * `none`; no ladder means the default trio. */
export interface OpenDesignModelMeta {
  name: string
  /**
   * USD per 1M tokens from the public price list. Shown, never fabricated: a
   * model the price list does not carry simply has no figure.
   */
  pricing?: { input: number; output: number }
  /** The vendor's published context window; absent when no source documents one. */
  contextWindow?: number
  /** The vendor's published output ceiling; absent when no source documents one. */
  maxTokens?: number
  /**
   * Selectable reasoning levels, least to greatest, in DSH spelling. Absent
   * means "use the line default"; an empty array means the model exposes none.
   */
  efforts?: readonly string[]
  /** Default reasoning level; omitted leaves the host's own default in place. */
  defaultEffort?: string
  /**
   * Whether the model takes an effort knob at all. Absent means yes; `false`
   * marks the rows whose source publishes no ladder.
   */
  reasoning?: boolean
  /** Accepted input modalities, as the source table declares them. */
  input: readonly string[]
  /**
   * Whether a live listing may extend this list but must not remove entries from it. Use this
   * for variants whose image input is verified even when gateway metadata under-reports it.
   */
  inputAuthoritative?: boolean
}

/**
 * The subscription's models at release time, keyed by wire id. Id spellings and prices are
 * transcribed from MODEL_PRICES_URL (fetched 2026-12-22, 61 entries, all chat models — the
 * plan's image models are priced per call and are not in it). A variant whose own source
 * publishes no separate window, cap, modality or ladder inherits its sibling row; the live
 * AMR catalog and per-model overrides still take precedence.
 */
export const MODEL_CATALOG: Readonly<Record<string, OpenDesignModelMeta>> = Object.freeze({
  'claude-fable-5': { name: 'Claude Fable 5', pricing: { input: 10, output: 50 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-fable-5.1': { name: 'Claude Fable 5.1', pricing: { input: 10, output: 50 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-fable-5.2': { name: 'Claude Fable 5.2', pricing: { input: 8, output: 40 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-haiku-5.5': { name: 'Claude Haiku 5.5', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-4.8': { name: 'Claude Opus 4.8', pricing: { input: 5, output: 25 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-5': { name: 'Claude Opus 5', pricing: { input: 5, output: 25 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-5.5': { name: 'Claude Opus 5.5', pricing: { input: 4, output: 20 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-opus-5.6': { name: 'Claude Opus 5.6', pricing: { input: 4, output: 20 }, contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-sonnet-5': { name: 'Claude Sonnet 5', pricing: { input: 2, output: 10 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-sonnet-5.5': { name: 'Claude Sonnet 5.5', pricing: { input: 2, output: 10 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'claude-sonnet-5.6': { name: 'Claude Sonnet 5.6', pricing: { input: 2, output: 10 }, contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  // The public price list exposes this dated snapshot as its own row; its unlisted runtime facts inherit the sibling above.
  'deepseek-v4.1-flash-1214': { name: 'DeepSeek V4.1 Flash 1214', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  // Price from the public list; the rest of the row is its sibling's (above).
  'deepseek-v4.1-flash-eco': { name: 'DeepSeek V4.1 Flash Eco', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  // The dated Eco variant is a separate public-price-list row; its runtime facts inherit the
  // dated sibling above. Images work even though the gateway listing labels it text-only.
  'deepseek-v4.1-flash-eco-1214': { name: 'DeepSeek V4.1 Flash Eco 1214', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], inputAuthoritative: true, efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4-flash': { name: 'DeepSeek V4 Flash', pricing: { input: 0.44, output: 1.32 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], efforts: ['none', 'low', 'medium', 'high'], defaultEffort: 'high' },
  'deepseek-v4-flash-vision-exp': { name: 'DeepSeek V4 Flash Vision Exp', pricing: { input: 0.44, output: 1.32 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['none', 'high', 'max'], defaultEffort: 'high' },
  'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', pricing: { input: 1.32, output: 3.96 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], efforts: ['none', 'low', 'high', 'max'], defaultEffort: 'high' },
  'gemini-3.7-flash': { name: 'Gemini 3.7 Flash', pricing: { input: 1.5, output: 7.5 }, contextWindow: 1_048_576, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'gemini-3.8-flash': { name: 'Gemini 3.8 Flash', pricing: { input: 1.5, output: 7.5 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'gemini-4-argon': { name: 'Gemini 4 Argon', pricing: { input: 4, output: 20 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'gemini-4-carbon': { name: 'Gemini 4 Carbon', pricing: { input: 4, output: 20 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'gemini-4-hydrogen': { name: 'Gemini 4 Hydrogen', pricing: { input: 1.5, output: 7.5 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'gemini-4-neon': { name: 'Gemini 4 Neon', pricing: { input: 3, output: 15 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'glm-5.2': { name: 'GLM-5.2', pricing: { input: 1.4, output: 4.4 }, contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'], efforts: ['none', 'high', 'max'] },
  'glm-5.3-flash': { name: 'GLM-5.3 Flash', pricing: { input: 0.075, output: 0.25 }, contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], efforts: ['low', 'high', 'max'] },
  'glm-5.4': { name: 'GLM-5.4', pricing: { input: 1.4, output: 4.4 }, contextWindow: 1_048_576, maxTokens: 128_000, input: ['text'], efforts: ['low', 'high', 'max'] },
  'gpt-5.6-luna': { name: 'GPT-5.6 Luna', pricing: { input: 0.2, output: 1.2 }, contextWindow: 1_050_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-5.6-sol': { name: 'GPT-5.6 Sol', pricing: { input: 5, output: 30 }, contextWindow: 1_050_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-5.6-terra': { name: 'GPT-5.6 Terra', pricing: { input: 2, output: 12 }, contextWindow: 1_050_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6.1-sol': { name: 'GPT-6.1 Sol', pricing: { input: 2, output: 10 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // Price from the public list; window, cap, modalities and ladder inherited
  // from `gpt-6.1-sol`, the sibling this one is the cheaper member of.
  'gpt-6.1-terra': { name: 'GPT-6.1 Terra', pricing: { input: 1, output: 5 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // The API-tier window is 1.05M; RelayOne keeps a smaller local GPT budget.
  'gpt-6.2-astra': { name: 'GPT-6.2 Astra', pricing: { input: 8, output: 40 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6.2-sol': { name: 'GPT-6.2 Sol', pricing: { input: 2, output: 10 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-astra': { name: 'GPT-6 Astra', pricing: { input: 10, output: 50 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-luna': { name: 'GPT-6 Luna', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'gpt-6-sol': { name: 'GPT-6 Sol', pricing: { input: 2, output: 10 }, contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'grok-4.5': { name: 'Grok 4.5', pricing: { input: 2, output: 6 }, contextWindow: 500_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  'grok-4.6': { name: 'Grok 4.6', pricing: { input: 2, output: 6 }, contextWindow: 500_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh'] },
  'grok-4.7': { name: 'Grok 4.7', pricing: { input: 2, output: 6 }, contextWindow: 500_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh'] },
  // `hy4` and `hy4-preview` now share the same public price and capability row.
  'hy4': { name: 'Hunyuan H4', pricing: { input: 0.834, output: 2.501 }, contextWindow: 1_048_576, input: ['text'], efforts: ['low', 'medium', 'high'] },
  // The model card publishes a 1M window and text/image input, but this gateway has no
  // documented image bridge for the family; the table stays text-only like `hy4`.
  'hy4-flash': { name: 'Hunyuan H4 Flash', pricing: { input: 0.07, output: 0.281 }, contextWindow: 1_048_576, input: ['text'], efforts: ['low', 'medium', 'high'] },
  'hy4-preview': { name: 'Hunyuan H4 Preview', pricing: { input: 0.834, output: 2.501 }, contextWindow: 1_048_576, input: ['text'], efforts: ['low', 'medium', 'high'] },
  'kimi-k2.7-code': { name: 'Kimi K2.7 Code', pricing: { input: 0.95, output: 4 }, contextWindow: 262_144, maxTokens: 262_144, input: ['text', 'image'], efforts: ['none', 'low', 'medium', 'high'] },
  'kimi-k3': { name: 'Kimi K3', pricing: { input: 3, output: 15 }, contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], efforts: ['low', 'high', 'max'] },
  // Price from the public list; window, cap, modalities and ladder inherited
  // from `kimi-k3`.
  'kimi-k3.1-pro': { name: 'Kimi K3.1 Pro', pricing: { input: 2, output: 10 }, contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], efforts: ['low', 'high', 'max'] },
  // The public price row confirms availability; Kimi publishes no maximum-output figure for K3.2.
  'kimi-k3.2-flash': { name: 'Kimi K3.2 Flash', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_048_576, input: ['text', 'image'], efforts: ['low', 'high', 'max'] },
  'mimo-v2.6-flash': { name: 'MiMo V2.6 Flash', pricing: { input: 0.14, output: 0.28 }, contextWindow: 1_048_576, input: ['text', 'image'] },
  'mimo-v2.6-pro': { name: 'MiMo V2.6 Pro', pricing: { input: 0.435, output: 0.87 }, contextWindow: 1_048_576, input: ['text', 'image'] },
  // No sibling table documents this model: its window, output cap and ladder
  // stay unset and the line's defaults apply (the editor can override).
  'minimax-m3.1-flash': { name: 'MiniMax M3.1 Flash', pricing: { input: 0.15, output: 0.6 }, reasoning: true, input: ['text'] },
  // Price from the public list (2026-12-03); window, cap and ladder are the M4
  // model card's figures. The gateway publishes no image bridge for this row, so
  // the static entry stays text-only instead of importing the model's vision.
  'minimax-m4': { name: 'MiniMax M4', pricing: { input: 0.8, output: 3.1 }, contextWindow: 1_000_000, maxTokens: 262_144, input: ['text'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'muse-ember-1.0': { name: 'Muse Ember 1.0', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_048_576, maxTokens: 524_288, input: ['text', 'image'] },
  'muse-ember-1.1': { name: 'Muse Ember 1.1', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_048_576, maxTokens: 524_288, input: ['text', 'image'] },
  'muse-spark-1.3': { name: 'Muse Spark 1.3', pricing: { input: 1.25, output: 4.25 }, contextWindow: 1_048_576, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // No sibling table documents this model: its window, output cap and ladder
  // stay unset and the line's defaults apply (the editor can override).
  'muse-wonder': { name: 'Muse Wonder', pricing: { input: 4, output: 20 }, reasoning: true, input: ['text'] },
  // 同 mimo 两行的依据：cline-pass 的同族行写作 `reasoning: true`，空档位不是
  // 非推理的声明，所以这里同样不写 `reasoning` 字段（默认三档）。
  'qwen3.7-max': { name: 'Qwen3.7 Max', pricing: { input: 2.5, output: 7.5 }, contextWindow: 1_000_000, maxTokens: 65_536, input: ['text'] },
  'qwen4-max': { name: 'Qwen4 Max', pricing: { input: 1.5, output: 4.5 }, contextWindow: 1_000_000, maxTokens: 262_144, input: ['text', 'image'], efforts: ['low', 'high', 'xhigh'] },
})

/** Subscription models current at release time; the live catalog extends this. */
export const DEFAULT_MODELS: readonly string[] = Object.freeze(Object.keys(MODEL_CATALOG))

/**
 * The effort ladder a model with no published ladder is advertised with. The OpenAI trio every
 * compatible gateway accepts; an input outside it is a 400 on some gateways, so the default
 * stays deliberately small. A model whose own row publishes a ladder uses that instead.
 */
export const DEFAULT_EFFORTS: readonly string[] = Object.freeze(['low', 'medium', 'high'])

/** Published entry for one model id, if the shipped table knows it. */
export function catalogEntry(model: string): OpenDesignModelMeta | undefined {
  return MODEL_CATALOG[model]
}

/**
 * One model as the live catalog describes it, after merging the shipped table,
 * the last gateway listing and any per-model override.
 */
export interface OpenDesignModelInfo {
  id: string
  displayName: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  /** Selectable effort ladder; empty when the model exposes none. */
  efforts: readonly string[]
  /** Default level, present only when it belongs to the effective ladder. */
  defaultEffort?: string
  input: readonly string[]
  pricing?: { input: number; output: number }
}

/** One model's metadata as the last gateway listing published it. */
export interface OpenDesignDiscoveredModel {
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: string[]
  reasoning?: boolean
  /** Selectable effort levels, when the listing publishes them. */
  efforts?: string[]
}
