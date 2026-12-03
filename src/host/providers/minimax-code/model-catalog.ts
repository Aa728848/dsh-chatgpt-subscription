/**
 * Hardcoded catalog of the models the MiniMax Code subscription serves.
 *
 * This catalog is hardcoded on purpose. The endpoint documents a
 * `GET /v1/models` route, but it is not configured for subscription traffic and
 * answers 503 `{"errorCode":50115,"errorReason":"direct_route_not_configured"}`
 * (and 401 when queried with `x-api-key`). Nothing in this package may probe it,
 * at startup or otherwise.
 *
 * The M2.7 pair and M3 entries are transcribed verbatim from the model table in
 * `~/.minimax/config.yaml` (brief section 2.3). M3.1 Flash and M4 are
 * transcribed from MiniMax's published Model Invocation / coding-tool
 * configuration instead: the GA M3.1 name dropped the `-Preview` suffix, and M4
 * is the current 3T flagship. No value here is inferred from another provider's
 * catalog.
 */

import type {
  MinimaxCodeModelOption,
  MinimaxCodeReasoningEffort,
  MinimaxCodeThinkingModeDto,
} from '../../../shared/minimax-code-contracts.ts'
import { DEFAULT_CONTEXT_WINDOW } from './types.ts'
import { maxOutputTokensFor } from './mapper.ts'

/**
 * How one model's thinking behaves.
 *
 * - `always-on`    — thinking cannot be turned off and has no selectable level;
 * - `toggle`       — thinking is on by default and can be disabled;
 * - `forced-effort` — thinking is forced on and a level can be selected.
 */
export type MinimaxCodeThinkingMode = 'always-on' | 'toggle' | 'forced-effort'

/** One model the MiniMax Code subscription serves. */
export interface MinimaxCodeCatalogModel {
  /** Exact model id to put on the wire. */
  id: string
  /** Display name shown in the picker. */
  name: string
  /** Context window the account is entitled to by default. */
  contextWindow: number
  /** Larger window the model can reach, when one is offered as an option. */
  optionalContextWindow: number | null
  /** Output cap the model accepts. */
  maxTokens: number
  /** Recommended request default when the caller states none; defaults to maxTokens. */
  defaultMaxTokens?: number
  /**
   * Input the model accepts.
   *
   * Declared as the wire accepts it, which is also what this line can put on that
   * wire — a capability listed here is a claim DSH's capability pipeline acts on
   * (prompt admission, the model picker, subagent delegation), so listing
   * something the mapper cannot encode would be a promise the route breaks.
   *
   * Video is now listed for the models that take it. It was not, because the
   * route had no video byte reader; the reader arrived with the shared video
   * request layer (see `../common/video-request.ts` and the Kimi Code line's
   * `video-store.ts`), and a live probe confirmed this endpoint decodes a
   * `{ type: 'video', source: { type: 'base64', ... } }` block.
   *
   * The inline path still tops out well below the documented 50 MB per clip,
   * because base64 grows bytes by 4/3 against a 64 MB request body; the budget is
   * `MAX_REQUEST_VIDEO_BYTES` in ./types.ts. Media above that inline ceiling is
   * not refused — it is uploaded: this line implements the Files API
   * (./files-api.ts), and the adapter posts the bytes to
   * `{messagesBase}/files/upload` and rewrites the block as an
   * `mm_file://<file_id>` reference before the request goes out.
   */
  inputModalities: readonly ('text' | 'image' | 'video')[]
  /** How thinking behaves on this model. */
  thinking: MinimaxCodeThinkingMode
  /**
   * Whether explicit `cache_control` breakpoints are documented for this model.
   * False means the service caches automatically and the mapper must not mark.
   */
  supportsExplicitCache?: boolean
  /**
   * Levels the model accepts, in escalating order.
   *
   * A single `default` entry means the model has no selectable level: the picker
   * shows one always-on option rather than inventing a gradient the model does
   * not document.
   */
  reasoningEfforts: readonly MinimaxCodeReasoningEffort[]
  /**
   * Level used when the conversation does not pick one.
   *
   * Null for a model with no selectable level (an always-on one): there is
   * nothing to put on the wire, and a value here would be a promise the route
   * cannot keep.
   */
  defaultReasoningEffort: MinimaxCodeReasoningEffort | null
  /**
   * Attachments the model's FILES API accepts, when it states a bound.
   *
   * This is the max_attachments_count that ships with the model's file-API
   * capability block, and it describes the UPLOAD path's attachment ceiling,
   * NOT a limit on the inline images this line sends: a live probe of the
   * subscription endpoint served 4, 5, 8, 9, 10, 12, 20 and 48 inline images on
   * M3 with HTTP 200, so enforcing this number inline would drop images the
   * service accepts. The inline bound is the request-body budget instead.
   *
   * The value is also not settled. The model's current file-API capability
   * block states `max_attachments_count: 4` for BOTH M3 and M3.1-Flash, while
   * the M3 entry below still carries 9, inherited from the earlier snapshot it
   * was transcribed from. One of the two is a stale number and which one needs a
   * probe against the upload path, not another reading of the docs — so the
   * figure is left as is, on purpose, rather than quietly rounded to the
   * documented one. See the M3 entry's own note.
   */
  maxAttachments: number | null
  /** Largest single image the model accepts, in bytes. */
  maxImageBytes: number | null
  /** Largest single video the model accepts, in bytes. */
  maxVideoBytes: number | null
  /**
   * Whether this line actually serves a files API for this model.
   *
   * Not documentation only. ./files-api.ts implements the upload (the adapter
   * posts to `{messagesBase}/files/upload` and sends an `mm_file://<file_id>`
   * reference back), a 12-hour assumed TTL on every stored id, isolation of
   * those ids per uploading account, and a cache that reuses an id for bytes
   * already uploaded. The adapter calls it wherever media outgrows the inline
   * ceiling.
   *
   * The one capability it lacks is deletion, and the service gives it no way to
   * have one: there is no list or delete route on this surface (`GET /files`
   * answers 503 `direct_route_not_configured`), so an expired id is inferred
   * locally from the TTL and can never be confirmed or reclaimed server-side.
   */
  filesApiDocumented: boolean
  /** One-line description, from the model table. */
  description: string
}

/**
 * The five ids the subscription serves today.
 *
 * `MiniMax-M3` remains the measured baseline, and `MiniMax-M4` is the current
 * 3T flagship published for the API, M Plan and MiniMax Code.
 *
 * The M3.1 id used to be `MiniMax-M3.1-Flash-Preview`. MiniMax published
 * `MiniMax-M3.1-Flash` (no suffix) and the preview id was measured answering
 * 200 on the same day, so the catalog carries the GA name only. Anything still
 * naming the preview id in a stored selection, a `provider/model` route string
 * or a doc must be rewritten, or it resolves to a model this build has no entry
 * for.
 */
export const MINIMAX_CODE_MODELS: readonly MinimaxCodeCatalogModel[] = [
  {
    id: 'MiniMax-M2.7',
    name: 'MiniMax M2.7',
    contextWindow: 200_000,
    optionalContextWindow: null,
    maxTokens: 128_000,
    inputModalities: ['text'],
    thinking: 'always-on',
    // No level at all: the upstream catalog lists `reasoning_options: []` for the
    // M2.7 family, and the endpoint has no field to set. An always-on model
    // publishes no levels rather than a fake one.
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: 'Thinking is always on and has no selectable level. Text input only.',
  },
  {
    id: 'MiniMax-M2.7-highspeed',
    name: 'MiniMax M2.7 HighSpeed',
    contextWindow: 200_000,
    optionalContextWindow: null,
    maxTokens: 128_000,
    inputModalities: ['text'],
    thinking: 'always-on',
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: 'The high-speed M2.7. Thinking is always on with no selectable level. Text input only.',
  },
  {
    id: 'MiniMax-M3',
    name: 'MiniMax M3',
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    // MEASURED ceiling: 524288, and 128_000 here is the CONSERVATIVE value, not the
    // limit. The endpoint states its own threshold in the rejection message — the
    // 2026-10-20 probe (scripts/probe-minimax-capabilities.probe.ts, evidence in
    // docs/minimax-code-probe-capabilities.md) sent max_tokens 128000 (200), 512000
    // (200) and 999999999 (400 "invalid params, model[MiniMax-M3] does not support
    // max tokens > 524288 (2013)"), which brackets the boundary at 524288 = 512*1024.
    // max_tokens 0 is accepted too (200) — it is NOT an illegal argument, so a zero
    // is not evidence of anything.
    //
    // The number stays at 128_000 on purpose. It matches the upstream fallback table
    // (models.dev says 512000, which is merely a value that passes, not the ceiling);
    // raising it is a product decision, not a correction — this catalog is not the
    // place for it.
    //
    // ACCEPTED != CAPABLE: the probe proved these are legal REQUESTS and aborted after
    // the first bytes. Nobody has generated 524288 output tokens on this line, and
    // deliberately so — that would burn the quota the probe exists to protect.
    maxTokens: 128_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: 'toggle',
    // The upstream catalog (the models.dev snapshot) lists M3 as a pure toggle
    // with no depth levels - but this endpoint MEASURED honours
    // `output_config.effort` on M3: low and max differ by about 3x thinking
    // and 4x latency (2026-10-05, re-measured 2026-10-20). The measurement
    // outranks the catalog, so the levels are exposed.
    //
    // The default is stated out loud rather than left implicit: "omitted" means
    // max on the server, so an unstated level was silently the most expensive
    // one - and with the invented `default` tier in place, a caller asking for
    // `low` was quietly clamped back to it.
    //
    // It is stated as NULL now. The official catalog names no default effort
    // for this model, and the official agent sends no `output_config.effort`
    // unless the caller picked a level - so the honest wire state of "the
    // conversation picked nothing" is NO output_config at all, not a body that
    // spells out `max` and burns the most expensive setting on every turn.
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    supportsExplicitCache: false,
    // PENDING: this 9 is inherited from the snapshot this entry was transcribed
    // from, and the model's current file-API capability block says
    // `max_attachments_count: 4` — the same 4 M3.1-Flash carries. The value is
    // left alone deliberately: it describes the UPLOAD path (the inline path has
    // no attachment-count bound at all, see the field's doc), and deciding
    // between 9 and 4 needs a probe of that path rather than a re-reading of the
    // docs. Do not "fix" it to 4 on the strength of the doc alone.
    //
    // Measured alongside that question (2026-10-20 probe, same evidence file): this
    // route does NOT report a model it cannot serve. An unrecognised id is silently
    // replaced by M3 and answers HTTP 200 with a normal stream — so "the model was
    // retired" produces no error payload at all, and no error-based delisting check
    // can ever fire here. The only signal is the stream header: a
    // message_start.message.model that differs from the requested id.
    maxAttachments: 9,
    maxImageBytes: 10 * 1024 * 1024,
    maxVideoBytes: 50 * 1024 * 1024,
    filesApiDocumented: true,
    description: 'Flagship subscription model. Thinking is on by default and can be disabled. Accepts text, image and video; up to 9 attachments, 10MB per image and 50MB per video.',
  },
  {
    id: 'MiniMax-M3.1-Flash',
    name: 'MiniMax M3.1 Flash',
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    maxTokens: 128_000,
    inputModalities: ['text', 'image', 'video'],
    thinking: 'forced-effort',
    // The documented depth levels, and the default is one of them.
    //
    // `default` is gone from the vocabulary entirely: it was never a wire
    // value (the docs say omitting `effort` means max), and it was never a
    // LEVEL either - listing it here put it at the top of the ladder, where
    // `orderReasoningEfforts` ranked it above `max` and DSH's picker showed
    // it as the strongest thinking level. The upstream models.dev snapshot
    // names no such level for any MiniMax model, and neither does the
    // harness's own ladder (the kimi-code line agrees).
    //
    // So the default is stated out loud instead: "omitted" means max on the
    // server, so an unstated level was silently the most expensive one, and a
    // caller asking for `low` was quietly clamped back to the fake tier.
    //
    // And it is stated as NULL now, for the same reason M3 states it: the
    // official catalog names no default effort here, and the official agent
    // sends no `output_config.effort` unless a level was picked. A forced-on
    // model that thinks at every level therefore needs no level at all to say
    // "thinking is on".
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    supportsExplicitCache: false,
    maxAttachments: 4,
    maxImageBytes: 10 * 1024 * 1024,
    maxVideoBytes: 50 * 1024 * 1024,
    filesApiDocumented: true,
    // 2026-10-19, on this subscription endpoint and the GA id: thinking is on
    // with no `output_config` at all (so it is forced, not defaulted into the
    // request), `effort` moves the thinking token count (low 289, max 412 on
    // the same prompt), and an inline image block is accepted and answered.
    // The output cap and the 4-attachment figure are carried over from the
    // preview entry: the docs state a 1M context window, not an output cap or a
    // per-model attachment count, and neither is cheap to re-measure.
    description: 'Flash model with a 1M context window. Thinking is forced on with a selectable effort level. Accepts up to 4 attachments.',
  },
  {
    id: 'MiniMax-M4',
    name: 'MiniMax M4',
    // The M4 report publishes 2.74T total / 66B active parameters, MSA2 on all
    // attention layers and 1M context. The API publishes a 262144 output ceiling and a
    // recommended 131072 request default. Keep the default separate from the
    // ceiling so an ordinary turn does not reserve the full 262144.
    contextWindow: 512_000,
    optionalContextWindow: 1_000_000,
    maxTokens: 262_144,
    defaultMaxTokens: 131_072,
    // Official M4 coding-tool configs declare text, image and video input.
    inputModalities: ['text', 'image', 'video'],
    thinking: 'forced-effort',
    // MiniMax publishes these five levels. Omitting output_config.effort means
    // max server-side, so the null default keeps an untouched turn field-free
    // while the service still applies its documented max default.
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: null,
    // M4 uses automatic prompt caching. No cache_control breakpoint is
    // documented for this model, so the mapper leaves them off.
    supportsExplicitCache: false,
    // M4's current docs state neither a per-model attachment count nor a Files
    // API bound. Leave the fields unknown rather than inherit M3.1's numbers.
    maxAttachments: null,
    maxImageBytes: null,
    maxVideoBytes: null,
    filesApiDocumented: false,
    description: '2.74T-parameter MoE flagship with 66B active parameters, MSA2 and a 1M-token context window. Thinking is always on with a selectable effort level. Accepts text, image and video input.',
  },
]

const BY_ID = new Map(MINIMAX_CODE_MODELS.map((model) => [model.id, model]))

/**
 * Ids this line used to serve, mapped to the id that replaced them.
 *
 * MiniMax published `MiniMax-M3.1-Flash` on 2026-10-19 and dropped the
 * `-Preview` suffix; the preview id was measured answering 200 the same day.
 * A stored selection, a saved conversation or a hand-edited route may still
 * name the old id, and dropping it on sight would empty a selection the user
 * made on purpose: the picker would show no model at all. The map is one-way,
 * because the old id and the new one are the same model and only the spelling
 * changed.
 */
const RENAMED_MODEL_IDS: Readonly<Record<string, string>> = {
  'MiniMax-M3.1-Flash-Preview': 'MiniMax-M3.1-Flash',
}

/**
 * The id a model name resolves to now.
 *
 * The WIRE still carries whatever id the caller asked for, so a session
 * recorded under the old id keeps talking to the id it was recorded with - and
 * keeps its replayed thinking blocks, whose signatures belong to that model.
 * Only the LOOKUP is renamed: a retired id now finds the same catalog entry
 * the new id finds, so its capabilities, its context window and its thinking
 * shape stay exactly what they were.
 */
export function resolveMinimaxCodeModelId(modelId: string): string {
  const trimmed = modelId.trim()
  return RENAMED_MODEL_IDS[trimmed] ?? trimmed
}

/** The retired ids that now name one model. */
function retiredIdsFor(modelId: string): string[] {
  return Object.keys(RENAMED_MODEL_IDS).filter((retired) => RENAMED_MODEL_IDS[retired] === modelId)
}

/** Registry entry for one model id, or undefined when the id is unknown. */
export function minimaxCodeModelDef(modelId: string): MinimaxCodeCatalogModel | undefined {
  return BY_ID.get(resolveMinimaxCodeModelId(modelId))
}

/**
 * Membership test for one known model id.
 *
 * A retired id counts: it still names a model this line serves, so a caller
 * asking whether an id is known gets the honest answer instead of a denial
 * that would only be true of the spelling.
 */
export function isMinimaxCodeModelId(value: unknown): boolean {
  return typeof value === 'string' && BY_ID.has(resolveMinimaxCodeModelId(value))
}

/** Display name for one model id, falling back to the raw id so nothing is hidden. */
export function minimaxCodeModelName(modelId: string): string {
  return BY_ID.get(resolveMinimaxCodeModelId(modelId))?.name ?? modelId
}

/** Every model id the picker offers, in catalog order. */
export function minimaxCodeModelIds(): string[] {
  return MINIMAX_CODE_MODELS.map((model) => model.id)
}

/**
 * Whether one effort id means "thinking off".
 *
 * The subscription table spells the disabled state "none-thinking" while the
 * shared contract's effort vocabulary has no such member, so a caller that
 * nevertheless asks for an off state (an older preference file, a hand-built
 * request) is recognized here rather than silently treated as "on".
 */
export function isThinkingDisabledEffort(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'none' || normalized === 'off' || normalized === 'disabled' || normalized === 'no-thinking'
}

/**
 * The effort level to put on the wire for one model.
 *
 * NULL means "this request carries no `output_config.effort`", which is what
 * the official agent sends when the conversation picked no level. Every model in
 * this catalog states null as its default, so a request that names no effort
 * states no effort.
 *
 * An unknown value falls back to the model's documented default, so a caller
 * cannot talk this route into a level the model does not list - and with that
 * default being null, an unknown level now means no level rather than the most
 * expensive one.
 */
export function effortForModel(
  modelId: string,
  requested: string | undefined | null,
): MinimaxCodeReasoningEffort | null {
  const model = minimaxCodeModelDef(modelId)
  if (model === undefined) return null
  // A model with no selectable level has nothing to put on the wire; saying
  // otherwise would send a level the model does not accept.
  if (model.reasoningEfforts.length === 0) return null
  // Thinking turned off is not a level: the off state is the `thinking`
  // object's job, and a level next to it would contradict it.
  if (isThinkingDisabledEffort(requested)) return null
  // Nothing picked is nothing sent. An empty string is nothing picked too.
  if (requested === undefined || requested === null || requested.trim() === '') {
    return model.defaultReasoningEffort
  }
  const normalized = requested.trim().toLowerCase()
  const match = model.reasoningEfforts.find((effort) => effort === normalized)
  return match ?? model.defaultReasoningEffort
}

// ---------------------------------------------------------------------------
// Settings view of the catalog
// ---------------------------------------------------------------------------

/**
 * Smallest context window an override may name.
 *
 * Exported because the settings route validates POSTed overrides against the
 * same number this reader uses: if they drifted, the route would accept a value
 * the reader then treats as absent, and the card would show a saved override
 * that silently does nothing.
 */
export const MIN_CONTEXT_WINDOW = 1_000

/**
 * The effective context window for one model.
 *
 * One reader for both the status card and the request path, because the two
 * disagreeing is the exact failure this override can cause: the card would show
 * a window the request builder then ignored, and the user would see a request
 * clamped to the catalog's number with nothing on screen explaining why.
 *
 * A non-positive or sub-minimum override is treated as absent rather than
 * clamped: the route never stores one (it validates them), so seeing one means
 * the document was hand-edited, and inventing a window from it would size every
 * request on that model against a number the user never chose.
 */
export function contextWindowForModel(
  modelId: string,
  contextWindowOverrides: Record<string, number> | undefined,
): number {
  const trimmed = modelId.trim()
  const resolved = resolveMinimaxCodeModelId(trimmed)
  const fallback = BY_ID.get(resolved)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  // The override is looked up under the id the caller named, under the id that
  // name resolves to, and under the retired ids that resolve to it, so a window
  // the user set before the rename keeps applying to the same model instead of
  // silently reverting to the catalog's number.
  for (const candidate of [trimmed, resolved, ...retiredIdsFor(resolved)]) {
    const override = contextWindowOverrides?.[candidate]
    if (typeof override === 'number' && Number.isFinite(override) && override >= MIN_CONTEXT_WINDOW) {
      return Math.floor(override)
    }
  }
  return fallback
}

/**
 * The "everything enabled" selections shipped before M4.
 *
 * A stored list equal to one of these is still an untouched default, not an
 * explicit choice to keep the new model out. The current default is handled
 * separately from the live catalog size.
 */
const PREVIOUS_DEFAULT_MODEL_IDS: readonly (readonly string[])[] = [
  ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3'],
  ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash'],
]

/**
 * The catalog ids the user's stored selection actually resolves to.
 *
 * A stored list that still equals the shipped default has never been edited, so
 * it cannot know about models a later release added; treating it as "everything
 * the catalog currently offers" is what keeps a first run from hiding a new
 * model behind an unedited default. Any explicit edit is honoured exactly, and
 * an id the catalog no longer serves is dropped so the picker cannot offer a
 * model this build has no entry for.
 */
export function resolveMinimaxCodeEnabledModelIds(
  stored: readonly string[],
  enabled = true,
): string[] {
  if (!enabled) return []
  const catalogIds = minimaxCodeModelIds()
  const shipped = new Set(catalogIds)
  // A stored id that has been renamed resolves to its successor FIRST, so a
  // selection made before the rename keeps the model it named instead of being
  // filtered away - which would leave the picker showing nothing at all.
  const resolved = stored.map((id) => resolveMinimaxCodeModelId(id))
  // The "everything" list shipped by an earlier build was never edited, even
  // though it is now one model shorter than the catalog. Remember those exact
  // sets so adding a model does not hide it from every existing install - the
  // failure the untouched-default rule exists to prevent.
  const isPreviousDefault = PREVIOUS_DEFAULT_MODEL_IDS.some((previous) =>
    previous.length === resolved.length && previous.every((id) => resolved.includes(id)),
  )
  const isUntouchedDefault =
    isPreviousDefault ||
    (resolved.length === shipped.size && resolved.every((id) => shipped.has(id)))
  if (isUntouchedDefault) return catalogIds
  // De-duplicated: a stored list naming both the old and the new spelling of
  // one model resolves to one entry, and the picker must not list it twice.
  return [...new Set(resolved)].filter((id) => shipped.has(id))
}

/**
 * The settings-card rows for the whole shipped catalog.
 *
 * Every model is present, enabled or not: the card toggles rows, so a disabled
 * model has to be rendered to be re-enabled. `contextWindow` is the effective
 * window and `defaultContextWindow` the catalog's own number, which is what lets
 * the card show a modified row as modified.
 */
export function buildMinimaxCodeModelOptions(
  storedEnabledModelIds: readonly string[],
  contextWindowOverrides: Record<string, number>,
  enabled = true,
): MinimaxCodeModelOption[] {
  const enabledIds = new Set(resolveMinimaxCodeEnabledModelIds(storedEnabledModelIds, enabled))
  return MINIMAX_CODE_MODELS.map((model) => {
    const contextWindow = contextWindowForModel(model.id, contextWindowOverrides)
    return {
      id: model.id,
      name: model.name,
      enabled: enabledIds.has(model.id),
      defaultContextWindow: model.contextWindow,
      contextWindow,
      // Sized against the effective window, not the catalog's: an override that
      // shrank the window has to shrink the cap with it, or the request asks for
      // more output than the window it was measured against can hold.
      defaultMaxTokens: maxOutputTokensFor(model.id, contextWindow),
      reasoningEfforts: [...model.reasoningEfforts],
      // A model with no level publishes no level: the field is absent rather
      // than null, because the client renders it as "this model has no ladder".
      defaultReasoningEffort: model.defaultReasoningEffort ?? undefined,
      thinking: model.thinking as MinimaxCodeThinkingModeDto,
      description: model.description,
    }
  })
}
