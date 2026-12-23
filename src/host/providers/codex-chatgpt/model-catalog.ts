import { outputReservation } from '../../common/output-reservation.ts'
import { withUniversalImageInput } from '../../common/model-input-modalities.ts'
import { openAiGptContextWindow, openAiGptReservedOutputTokens } from '../../common/openai-gpt-defaults.ts'
import { orderReasoningEfforts } from '../../common/reasoning-efforts.ts'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmResolvedModelInfo, ModelModality } from '@deepseek-ai/dsh-llm'
import { videoReadAvailable } from '../../common/video-read-tool.ts'
import { CODEX_CHATGPT_PROVIDER_ID } from '../../../compat.ts'
import { CODEX_MODEL_CATALOG, GPT_56_REASONING_EFFORTS, codexModelMaxTokens, codexModelUsesResponsesLite, isCodexReasoningEffort, reasoningEffortsForModel, resolveCodexCatalogEntry, codexShippedInputModalities, codexModelSupportsUltra, codexModelSupportsVideoRead, withUltraReasoningEffort, ULTRA_REASONING_EFFORT, type CodexModelModality, type CodexWireCapabilities } from '../../../shared/model-catalog.ts'
import { PERSISTENT_REASONING_EFFORT, reasoningEffortLabel, withPersistentReasoningEffort } from '../../../shared/persistent-mode.ts'
import type { CodexCatalogEntry } from './codex-catalog.ts'
import type { SubscriptionPreferenceStore } from './preferences.ts'

export const PROVIDER_ID = CODEX_CHATGPT_PROVIDER_ID
export const PROVIDER_NAME = 'Codex（ChatGPT 订阅）' as const

export function listCodexModels(
  preferences?: SubscriptionPreferenceStore,
  live?: readonly CodexCatalogEntry[],
): LlmModelInfo[] {
  const status = preferences?.status()
  if (status?.enabled === false) return []
  // A live listing is narrower than the shipped table by design: it names what
  // this account may call. When it is empty the shipped table stands in, so a
  // failed listing widens the picker instead of emptying it.
  const listed = live !== undefined && live.length > 0
    ? live.map(entry => ({ id: entry.id, name: entry.name, inputModalities: entry.inputModalities }))
    : undefined
  const visible = new Set(status?.visibleModelIds ?? (listed ?? shippedModels()).map(entry => entry.id))
  const selected = (listed ?? shippedModels()).filter(entry => visible.has(entry.id))
  // A listing must not be able to empty the picker. On several plans the subscription
  // listing carries only the account's code-review slug (`codex-auto-review`) and no chat
  // model at all, so honouring it literally would delete every model the user's own
  // selection asks for. A listing that cannot satisfy the selection is not a narrower view
  // of what this account may call, and the shipped table answers instead.
  const source = listed === undefined || selected.length > 0
    ? selected
    : shippedModels().filter(entry => visible.has(entry.id))
  return source.map((entry) => ({
    provider: PROVIDER_ID,
    id: entry.id,
    name: entry.name,
    inputModalities: withVideoRead(entry.id, entry.inputModalities, status?.videoRead !== false),
  }))
}

/**
 * Video is not a wire modality here: the subscription backend has no video tool,
 * so the plugin's `video_read` reads it locally. Offer it only where OpenAI
 * documents video understanding and ffmpeg is present.
 */
export function withVideoRead(model: string, modalities: readonly string[], enabled = true): ModelModality[] {
  const declared = withUniversalImageInput(modalities) as ModelModality[]
  return enabled && videoReadAvailable() && codexModelSupportsVideoRead(model) && !declared.includes('video')
    ? [...declared, 'video']
    : declared
}

/** The shipped table as picker rows. */
function shippedModels(): { id: string; name: string; inputModalities: readonly CodexModelModality[] }[] {
  return CODEX_MODEL_CATALOG.map(entry => ({ id: entry.id, name: entry.name, inputModalities: entry.inputModalities }))
}

export function resolveCodexModel(
  model: string,
  preferences?: SubscriptionPreferenceStore,
  live?: readonly CodexCatalogEntry[],
): LlmResolvedModelInfo {
  const entry = resolveCodexCatalogEntry(model)
  const liveEntry = live?.find(candidate => candidate.id === model)
  const status = preferences?.status()
  // The listing's levels are filtered through the shared vocabulary: an effort
  // this line cannot express is not an effort the picker should offer.
  const listedEfforts = liveEntry?.reasoningEfforts?.filter(isCodexReasoningEffort)
  // The shipped table adds Ultra only where the official catalog lists it.
  const baseEfforts = listedEfforts !== undefined && listedEfforts.length > 0
    ? listedEfforts
    : codexModelSupportsUltra(model) ? withUltraReasoningEffort(reasoningEffortsForModel(model)) : reasoningEffortsForModel(model)
  // A live listing describes the levels the account may use but does not know
  // about the app-level Persistent mode, so the line adds that final mode here.
  const efforts = withPersistentReasoningEffort(model, baseEfforts)
  // A listing default only applies when the shipped table did not name one this
  // line can express; otherwise the shipped default is the known-good choice.
  const statedDefault = liveEntry?.defaultReasoningEffort ?? entry.defaultReasoningEffort
  const defaultEffort = isCodexReasoningEffort(statedDefault) && efforts.includes(statedDefault)
    ? statedDefault
    : efforts[0]
  const contextWindow = codexContextWindow(model, status?.contextWindowOverrides, live)
  return {
    provider: PROVIDER_ID,
    id: model,
    // A live entry carries the backend's own display name, which is authoritative
    // for a model this shipped table has never heard of.
    name: liveEntry?.name ?? (entry.id === model ? entry.name : model),
    inputModalities: withVideoRead(model, liveEntry?.inputModalities ?? codexShippedInputModalities(model), status?.videoRead !== false),
    context: { contextWindow },
    // DSH charges this much of the window to the completion when it plans compaction; the
    // request builder never transmits it.
    ...outputReservation(
      contextWindow,
      openAiGptReservedOutputTokens(model, codexModelMaxTokens(model)) ?? codexModelMaxTokens(model),
    ),
    // No `systemPromptUpdate: 'in-history'`: the Responses wire carries the system prompt as a
    // developer message at the head of `input`, and the mapper still rebuilds that message
    // from the NEWEST system node on every request, so a later system message must not be
    // treated as an addition to the prompt.
    ...(codexToolUpdateMode() === undefined ? {} : { toolUpdate: codexToolUpdateMode() }),
    reasoning: {
      efforts: orderReasoningEfforts(efforts, [...GPT_56_REASONING_EFFORTS, ULTRA_REASONING_EFFORT, PERSISTENT_REASONING_EFFORT]).map((effort) => ({
        id: ReasoningEffortId(effort),
        name: reasoningEffortLabel(effort),
      })),
      ...(defaultEffort ? { defaultEffort: ReasoningEffortId(defaultEffort) } : {}),
    },
  }
}

/** Whether this line may state a tool change in the history instead of rewriting the head.
 * `in-history` rather than `addition-only`: this wire has an `additional_tools` item to add a
 * tool but nothing to withdraw one, so a removal has to keep its declaration and travel as a
 * note. Deleting the declaration would shorten the head and throw the cached prefix away,
 * which is the cost this mode exists to avoid. */
export function codexToolUpdateMode(): 'in-history' | undefined {
  // A backend that has already refused the shape once keeps refusing it: the
  // latch is what turns one rejected request into a permanent fallback instead
  // of a failure on every turn.
  if (toolUpdateRejected) return undefined
  const raw = (process.env.DSH_CODEX_TOOL_UPDATE ?? '').trim().toLowerCase()
  if (raw !== '' && ['0', 'false', 'no', 'off', 'none'].includes(raw)) return undefined
  return 'in-history'
}

/**
 * Set when a request that carried a tool change was refused with a 400. Process-wide and
 * one-way: the failure mode of a stale probe is a lost cache optimisation, and the failure
 * mode of NOT latching is the same 400 on every later turn. The asymmetry decides it.
 */
let toolUpdateRejected = false

/** Record a refusal, so every later request restates the complete tool list. */
export function disableCodexToolUpdate(): void {
  toolUpdateRejected = true
}

/** Clear the latch. Only tests and a process restart call this. */
export function resetCodexToolUpdateLatch(): void {
  toolUpdateRejected = false
}

/**
 * The one window this line states for a model. DSH meters and plans against it, and native
 * compaction must schedule against the same number: otherwise an enlarged window reads as a
 * nearly empty meter while the request is compacted at 90% of the default. A user override
 * wins; GPT-5/6 routes then use the shared Codex-scale default even when a live listing states
 * a different advertised total.
 */
export function codexContextWindow(
  model: string,
  overrides?: Readonly<Record<string, number>>,
  live?: readonly CodexCatalogEntry[],
): number {
  return overrides?.[model]
    ?? openAiGptContextWindow(model)
    ?? live?.find(candidate => candidate.id === model)?.contextWindow
    ?? resolveCodexCatalogEntry(model).contextWindow
}

/**
 * Resolve the wire capabilities of one model. A live entry that states no Lite flag has said
 * nothing about it, so the shipped table answers then - and a model neither table knows is not
 * Lite.
 */
export function resolveCodexWireCapabilities(
  model: string,
  live?: readonly CodexCatalogEntry[],
  overrides?: Readonly<Record<string, number>>,
): CodexWireCapabilities {
  const liveEntry = live?.find(candidate => candidate.id === model)
  return {
    useResponsesLite: liveEntry?.useResponsesLite ?? codexModelUsesResponsesLite(model),
    contextWindow: codexContextWindow(model, overrides, live),
    autoCompactTokenLimit: liveEntry?.autoCompactTokenLimit ?? null,
    compHash: liveEntry?.compHash ?? null,
  }
}
